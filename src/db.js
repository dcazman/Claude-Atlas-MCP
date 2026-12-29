const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const tz = require('./tz');
const cfg = require('./config');

const DB_PATH = process.env.ATLAS_DB_PATH || path.join(__dirname, '..', 'data', 'atlas.db');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
// The nightly groom runs as a second process against the same file; wait for
// its short write transactions instead of failing with "database is locked".
db.exec('PRAGMA busy_timeout = 5000;');

// ---------------------------------------------------------------------------
// v2 MIGRATION (idempotent, guarded by PRAGMA user_version)
// v1 schema = user_version 0. v2 = user_version 2.
// Changes: section CHECK gains 'shared' (table rebuild, IDs preserved),
// observations gains protected flag (additive ALTER), audit_log table added.
// Runs BEFORE the CREATE IF NOT EXISTS block so old tables get rebuilt.
// ---------------------------------------------------------------------------
const userVersion = db.prepare('PRAGMA user_version').get().user_version;
const hasEntities = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='entities'").get();

if (userVersion < 2 && hasEntities) {
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN;');

  db.exec(`
    CREATE TABLE entities_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
      name TEXT NOT NULL,
      summary TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(section, name)
    );
    INSERT INTO entities_new (id, section, name, summary, updated_at)
      SELECT id, section, name, summary, updated_at FROM entities;
    DROP TABLE entities;
    ALTER TABLE entities_new RENAME TO entities;

    CREATE TABLE events_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
      entity_id INTEGER REFERENCES entities(id) ON DELETE SET NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO events_new (id, section, entity_id, content, created_at)
      SELECT id, section, entity_id, content, created_at FROM events;
    DROP TABLE events;
    ALTER TABLE events_new RENAME TO events;

    CREATE TABLE reminders_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
      entity_id INTEGER REFERENCES entities(id) ON DELETE SET NULL,
      content TEXT NOT NULL,
      trigger_date TEXT NOT NULL,
      dismissed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO reminders_new (id, section, entity_id, content, trigger_date, dismissed_at, created_at)
      SELECT id, section, entity_id, content, trigger_date, dismissed_at, created_at FROM reminders;
    DROP TABLE reminders;
    ALTER TABLE reminders_new RENAME TO reminders;

    ALTER TABLE observations ADD COLUMN protected INTEGER NOT NULL DEFAULT 0;

    PRAGMA user_version = 2;
  `);

  db.exec('COMMIT;');
  db.exec('PRAGMA foreign_keys = ON;');

  const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
  if (fkErrors.length > 0) {
    console.error('FATAL: foreign_key_check failed after migration:', JSON.stringify(fkErrors));
    process.exit(1);
  }
  console.log('atlas v2 migration complete (user_version 2)');
}

// ---------------------------------------------------------------------------
// v3 MIGRATION (additive, idempotent, guarded by PRAGMA user_version)
// Adds timed reminders (reminders.trigger_time + reminders.fired_at) and the
// two capture surfaces: the tray (pending_items) and the shelf (research_items).
//
// Additive only - no table is rebuilt and no row moves, so a v2 database
// upgrades in place on the next boot. On a fresh database the ALTERs fail
// harmlessly (no table yet) and the CREATE block below defines the columns
// directly; either path lands on the same schema.
// ---------------------------------------------------------------------------
if (db.prepare('PRAGMA user_version').get().user_version < 3) {
  try { db.exec('ALTER TABLE reminders ADD COLUMN trigger_time TEXT'); } catch (e) { /* fresh DB or already present */ }
  try { db.exec('ALTER TABLE reminders ADD COLUMN fired_at TEXT'); } catch (e) { /* fresh DB or already present */ }
  db.exec('PRAGMA user_version = 3;');
  console.log('atlas v3 migration complete (timed reminders, tray, shelf)');
}

// ---------------------------------------------------------------------------
// v4 MIGRATION (additive, idempotent, guarded by PRAGMA user_version)
// Adds entities.core: a bounded "working memory" tier, same shape as MemGPT's
// core-vs-archival split. get_landscape defaults to core=1 entities (plus due
// reminders, the tray, and the shelf count) instead of dumping the whole
// section; promote_entity/evict_entity toggle the flag explicitly. Nothing
// auto-promotes - a brand-new entity starts core=0 like every other entity,
// and eviction never deletes anything, it just leaves the default view
// (still reachable via search or get_entity by name).
// ---------------------------------------------------------------------------
if (db.prepare('PRAGMA user_version').get().user_version < 4) {
  try { db.exec('ALTER TABLE entities ADD COLUMN core INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* fresh DB or already present */ }
  db.exec('PRAGMA user_version = 4;');
  console.log('atlas v4 migration complete (core memory tier)');
}

// ---------------------------------------------------------------------------
// v5 MIGRATION (additive, idempotent, guarded by PRAGMA user_version)
// Adds entity_aliases: a settled "this name was merged away" redirect table,
// written by merge_entity and consulted by upsert_entity/add_observation so
// recreating a merged-away name lands back on the surviving entity instead of
// silently forking a duplicate. This is deliberately separate from the
// same-section similarity check (see findSimilarEntityNames below) - an alias
// is a resolved prior decision and redirects silently; a similarity hit is NOT
// settled and is only ever surfaced back to the caller, never auto-merged.
// ---------------------------------------------------------------------------
if (db.prepare('PRAGMA user_version').get().user_version < 5) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_aliases (
      section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
      dead_name TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (section, dead_name)
    );
  `);
  db.exec('PRAGMA user_version = 5;');
  console.log('atlas v5 migration complete (entity aliases)');
}

// ---------------------------------------------------------------------------
// v6 MIGRATION (additive, idempotent, guarded by PRAGMA user_version)
// THE 30-DAY RULE. entities.last_used is the touch clock (NULL = fall back to
// updated_at) and entities.asleep_at marks a sleeping entity. A sleeping
// entity keeps its row, id and name; its summary is swapped for a one-line
// stub and its observations move to obs_archive (kind 'sleep') under their own
// ids. Nothing is deleted, and opening it or a search landing on it wakes it
// whole. obs_archive also keeps the original of any observation that was
// condensed (kind 'condensed') so a rewrite can always be undone.
// ---------------------------------------------------------------------------
if (db.prepare('PRAGMA user_version').get().user_version < 6) {
  try { db.exec('ALTER TABLE entities ADD COLUMN last_used TEXT'); } catch (e) { /* fresh DB or already present */ }
  try { db.exec('ALTER TABLE entities ADD COLUMN asleep_at TEXT'); } catch (e) { /* fresh DB or already present */ }
  db.exec('PRAGMA user_version = 6;');
  console.log('atlas v6 migration complete (30-day rule, condense/restore)');
}

db.exec(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS entities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
    name TEXT NOT NULL,
    summary TEXT,
    core INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used TEXT,
    asleep_at TEXT,
    UNIQUE(section, name)
  );

  CREATE TABLE IF NOT EXISTS observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_id INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    protected INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
    entity_id INTEGER REFERENCES entities(id) ON DELETE SET NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- A reminder with a trigger_time is TIMED: something outside Atlas (see
  -- list_due_reminders) is expected to deliver it once, then stamp fired_at so
  -- it never fires twice. Without a trigger_time it is passive - it surfaces in
  -- get_landscape from trigger_date onward and stays until dismissed.
  CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
    entity_id INTEGER REFERENCES entities(id) ON DELETE SET NULL,
    content TEXT NOT NULL,
    trigger_date TEXT NOT NULL,
    trigger_time TEXT,
    fired_at TEXT,
    dismissed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- THE TRAY: raw captures waiting to be triaged. Anything that arrives while
  -- you are busy lands here instead of interrupting - then it is promoted into
  -- memory, merged into another capture, or dismissed. The source column is free text so
  -- you can name your own inputs: email, meeting, standup, whatever fits.
  CREATE TABLE IF NOT EXISTS pending_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
    source TEXT NOT NULL DEFAULT 'manual',
    source_ref TEXT,
    source_date TEXT,
    summary TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','merged','promoted','dismissed')),
    merged_into INTEGER REFERENCES pending_items(id) ON DELETE SET NULL,
    promoted_observation INTEGER REFERENCES observations(id) ON DELETE SET NULL,
    resolution_note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
  );

  -- THE SHELF: your own ideas and loose threads. Undated and unpressured - an
  -- item sitting here for a year is not a failure. It leaves by graduating to
  -- the tray, or by being killed on purpose.
  CREATE TABLE IF NOT EXISTS research_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    section TEXT NOT NULL CHECK (section IN ('work','personal','shared')),
    content TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','promoted','dead')),
    promoted_to INTEGER REFERENCES pending_items(id) ON DELETE SET NULL,
    resolution_note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
  );

  -- resolved_at is stamped by the DB, not by callers: a deterministic fence
  -- beats remembering to set it on every path out of 'pending' / 'open'.
  CREATE TRIGGER IF NOT EXISTS pending_items_resolve
    AFTER UPDATE OF state ON pending_items FOR EACH ROW
    WHEN NEW.state <> 'pending' AND OLD.state = 'pending'
    BEGIN UPDATE pending_items SET resolved_at = datetime('now') WHERE id = NEW.id; END;

  CREATE TRIGGER IF NOT EXISTS research_items_resolve
    AFTER UPDATE OF state ON research_items FOR EACH ROW
    WHEN NEW.state <> 'open' AND OLD.state = 'open'
    BEGIN UPDATE research_items SET resolved_at = datetime('now') WHERE id = NEW.id; END;

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    caller TEXT NOT NULL,
    tool TEXT NOT NULL,
    section TEXT,
    allowed INTEGER NOT NULL DEFAULT 1,
    detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- THE ARCHIVE (v6). A sleeping entity's real summary waits in
  -- entity_archive; its observations wait in obs_archive (kind 'sleep') with
  -- their original ids. kind 'condensed' rows are the originals kept when an
  -- observation was rewritten shorter with condense_observation.
  CREATE TABLE IF NOT EXISTS entity_archive (
    entity_id INTEGER PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
    summary TEXT,
    archived_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS obs_archive (
    archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('sleep','condensed')),
    id INTEGER NOT NULL,
    entity_id INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    protected INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    archived_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_obs_archive_entity ON obs_archive(entity_id, kind);
  CREATE INDEX IF NOT EXISTS idx_obs_archive_id ON obs_archive(id);
  CREATE INDEX IF NOT EXISTS idx_entities_section ON entities(section);
  CREATE INDEX IF NOT EXISTS idx_entities_section_core ON entities(section, core);
  CREATE INDEX IF NOT EXISTS idx_observations_entity ON observations(entity_id);
  CREATE INDEX IF NOT EXISTS idx_events_section ON events(section);
  CREATE INDEX IF NOT EXISTS idx_events_entity ON events(entity_id);
  CREATE INDEX IF NOT EXISTS idx_reminders_section ON reminders(section);
  CREATE INDEX IF NOT EXISTS idx_reminders_trigger ON reminders(trigger_date);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_pending_section_state ON pending_items(section, state);
  CREATE INDEX IF NOT EXISTS idx_research_section_state ON research_items(section, state);
`);

// ---------------------------------------------------------------------------
// v7 MIGRATION. FTS5 keyword indexes over live observations and the archive:
// BM25 ranking plus the porter stemmer ("deploying" finds "deployed"). They are
// external-content indexes kept in step by triggers, so every write path
// (including sleep, wake, condense, restore and cascaded deletes) updates them.
// Runs after the tables above exist. A Node build without FTS5 skips this,
// stays at v6 and searches with LIKE; the migration is retried at each start.
// ---------------------------------------------------------------------------
if (db.prepare('PRAGMA user_version').get().user_version < 7) {
  const index = (table, key) => `
    CREATE VIRTUAL TABLE ${table}_fts USING fts5(content, content='${table}', content_rowid='${key}', tokenize='porter unicode61');
    CREATE TRIGGER ${table}_fts_ai AFTER INSERT ON ${table} BEGIN
      INSERT INTO ${table}_fts(rowid, content) VALUES (new.${key}, new.content); END;
    CREATE TRIGGER ${table}_fts_ad AFTER DELETE ON ${table} BEGIN
      INSERT INTO ${table}_fts(${table}_fts, rowid, content) VALUES ('delete', old.${key}, old.content); END;
    CREATE TRIGGER ${table}_fts_au AFTER UPDATE OF content ON ${table} BEGIN
      INSERT INTO ${table}_fts(${table}_fts, rowid, content) VALUES ('delete', old.${key}, old.content);
      INSERT INTO ${table}_fts(rowid, content) VALUES (new.${key}, new.content); END;
    INSERT INTO ${table}_fts(${table}_fts) VALUES ('rebuild');`;
  try {
    db.exec(`BEGIN IMMEDIATE;${index('observations', 'id')}${index('obs_archive', 'archive_id')}
      PRAGMA user_version = 7;
      COMMIT;`);
    console.log('atlas v7 migration complete (full-text search)');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* nothing open */ }
    if (!/no such module: fts5/i.test(e.message)) throw e;
    console.warn('atlas: this Node build has no FTS5 - search falls back to plain matching');
  }
}
const HAS_FTS = db.prepare('PRAGMA user_version').get().user_version >= 7;

// ---------------------------------------------------------------------------
// Entity name matching helpers: token-overlap (Jaccard) similarity, used only
// to WARN about a possible duplicate on creation - never to block or merge
// automatically. See findSimilarEntityNames / ensureEntityChecked below.
// ---------------------------------------------------------------------------
function nameTokens(s) {
  return new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2));
}
function nameJaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
const NAME_SIMILARITY_THRESHOLD = 0.5;

// Same-section + shared, same merge rule get_landscape already uses.
function findSimilarEntityNames(section, name) {
  const toks = nameTokens(name);
  if (!toks.size) return [];
  const candidates = section === 'shared'
    ? db.prepare("SELECT name, section FROM entities WHERE section = 'shared'").all()
    : db.prepare("SELECT name, section FROM entities WHERE section IN (?, 'shared')").all(section);
  const out = [];
  for (const c of candidates) {
    if (c.name === name) continue;
    const sim = nameJaccard(toks, nameTokens(c.name));
    if (sim >= NAME_SIMILARITY_THRESHOLD) out.push({ name: c.name, section: c.section, similarity: Math.round(sim * 100) / 100 });
  }
  return out.sort((a, b) => b.similarity - a.similarity).slice(0, 3);
}

// A dead_name -> canonical_name redirect recorded by merge_entity. Resolved
// silently wherever a brand-new entity is about to be created - a settled
// prior decision, not a judgment call.
function resolveAlias(section, name) {
  const row = db.prepare('SELECT canonical_name FROM entity_aliases WHERE section = ? AND dead_name = ?').get(section, name);
  return row ? row.canonical_name : null;
}

function recordAlias(section, deadName, canonicalName) {
  db.prepare(
    `INSERT INTO entity_aliases (section, dead_name, canonical_name) VALUES (?, ?, ?)
     ON CONFLICT(section, dead_name) DO UPDATE SET canonical_name = excluded.canonical_name`
  ).run(section, deadName, canonicalName);
}

// The gate: called wherever a brand-new entity is about to be created by name
// (add_observation, upsert_entity). Never blocks - a write always succeeds -
// but tells the caller what it found: a known alias redirects silently
// (settled), a merely-similar name still creates but comes back flagged
// (not settled, needs a human/Claude judgment call).
function ensureEntityChecked(section, name) {
  const alias = resolveAlias(section, name);
  if (alias && alias !== name) {
    return { entity: ensureEntity(section, alias), redirectedFrom: name, similar: [] };
  }
  const existing = findEntity(section, name);
  if (existing) return { entity: existing, redirectedFrom: null, similar: [] };
  const similar = findSimilarEntityNames(section, name);
  return { entity: ensureEntity(section, name), redirectedFrom: null, similar };
}

// Merge "from" into "into": every observation moves or copies over (protected
// ones move as-is, keeping their id and protection; unprotected ones copy in
// with a "MERGED IN from X" prefix so the provenance isn't lost), "from" is
// recorded as a permanent alias of "into", then the now-empty "from" entity is
// deleted. Use only after confirming with get_entity on both that this really
// is the same topic - merging two related-but-distinct entities is worse than
// leaving them separate.
function mergeEntity(section, fromName, intoName) {
  const from = findEntity(section, fromName);
  const into = findEntity(section, intoName);
  if (!from) return { ok: false, reason: 'from_not_found' };
  if (!into) return { ok: false, reason: 'into_not_found' };
  if (from.id === into.id) return { ok: false, reason: 'same_entity' };
  // A sleeping side is woken first so every observation is live for the move.
  wakeEntity(from.id);
  wakeEntity(into.id);
  const fromObs = db.prepare('SELECT id, content, protected FROM observations WHERE entity_id = ?').all(from.id);
  for (const o of fromObs) {
    if (o.protected) {
      db.prepare('UPDATE observations SET entity_id = ? WHERE id = ?').run(into.id, o.id);
    } else {
      db.prepare('INSERT INTO observations (entity_id, content) VALUES (?, ?)')
        .run(into.id, `MERGED IN from "${fromName}" (obs ${o.id}): ${o.content}`);
    }
  }
  recordAlias(section, fromName, intoName);
  db.prepare('DELETE FROM entities WHERE id = ?').run(from.id);
  touchEntity(into.id);
  return { ok: true, moved: fromObs.length, into: intoName };
}

function findEntity(section, name) {
  return db.prepare('SELECT id, name, summary, core, updated_at FROM entities WHERE section = ? AND name = ?').get(section, name);
}

// An edit: wakes a sleeping entity first (so nothing is ever written next to an
// archived half), then resets both clocks.
function touchEntity(id) {
  wakeEntity(id);
  db.prepare("UPDATE entities SET updated_at = datetime('now'), last_used = datetime('now') WHERE id = ?").run(id);
}

// ---------------------------------------------------------------------------
// THE 30-DAY RULE - sleep / wake / touch.
// A touch = any edit, opening it (get_entity / get_observation), or being in
// the top SEARCH_TOUCH_TOP results of a search. Machine reads (touch: false)
// neither touch nor wake.
// ---------------------------------------------------------------------------
function markUsed(id) {
  db.prepare("UPDATE entities SET last_used = datetime('now') WHERE id = ?").run(id);
}

// Wake-and-touch, for writes that do not bump updated_at (log_event, reminders).
function useEntity(id) {
  wakeEntity(id);
  markUsed(id);
}

// Run fn inside one write transaction. Calls nest: an inner call joins the
// outer transaction, and any throw rolls the whole thing back.
let txDepth = 0;
function atomically(fn) {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth = 1;
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* already closed */ }
    throw e;
  } finally {
    txDepth = 0;
  }
}

const STUB_RE = /^\[ASLEEP since /;
function sleepStub(e, firstObs) {
  const day = new Date().toISOString().slice(0, 10);
  const src = (e.summary || '').trim() || (firstObs || '').trim() || e.name;
  const line = src.replace(/\s+/g, ' ');
  return `[ASLEEP since ${day}] ${line.length > 140 ? line.slice(0, 137) + '...' : line} (open it to wake it)`;
}

// Why an entity can never sleep, or null: the Groom Report, anything in the
// core tier, anything holding a protected observation, anything with an open
// reminder attached.
function sleepBlocker(e) {
  if (e.name === 'Groom Report') return 'groom_report';
  if (e.core) return 'core';
  if (db.prepare('SELECT 1 FROM observations WHERE entity_id = ? AND protected = 1 LIMIT 1').get(e.id)) return 'protected';
  if (db.prepare('SELECT 1 FROM reminders WHERE entity_id = ? AND dismissed_at IS NULL LIMIT 1').get(e.id)) return 'open_reminder';
  return null;
}

// Entities in a section past the window, oldest clock first, blockers removed.
function sleepCandidates(section, days = cfg.SLEEP_DAYS) {
  if (!days || days <= 0) return [];
  return db.prepare(
    `SELECT id, section, name, summary, core, COALESCE(last_used, updated_at) AS last_used FROM entities
     WHERE section = ? AND asleep_at IS NULL AND COALESCE(last_used, updated_at) < datetime('now', ?)
     ORDER BY COALESCE(last_used, updated_at) ASC, id ASC`
  ).all(section, `-${days} days`).filter((e) => !sleepBlocker(e));
}

function sleepEntity(id) {
  return atomically(() => {
    const e = db.prepare('SELECT id, section, name, summary, core, asleep_at FROM entities WHERE id = ?').get(id);
    if (!e) return { ok: false, reason: 'not_found' };
    if (e.asleep_at) return { ok: false, reason: 'already_asleep' };
    const blocker = sleepBlocker(e);
    if (blocker) return { ok: false, reason: blocker };
    const first = db.prepare('SELECT content FROM observations WHERE entity_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1').get(id);
    db.prepare('INSERT OR REPLACE INTO entity_archive (entity_id, summary) VALUES (?, ?)').run(id, e.summary);
    db.prepare(
      `INSERT INTO obs_archive (kind, id, entity_id, content, protected, updated_at)
       SELECT 'sleep', id, entity_id, content, protected, updated_at FROM observations WHERE entity_id = ?`
    ).run(id);
    const moved = Number(db.prepare('DELETE FROM observations WHERE entity_id = ?').run(id).changes);
    db.prepare("UPDATE entities SET asleep_at = datetime('now'), summary = ? WHERE id = ?").run(sleepStub(e, first && first.content), id);
    return { ok: true, name: e.name, archived: moved };
  });
}

// Whole wake: every observation back under its own id. touch=false (a machine
// read or the groom) wakes without resetting the clock.
function wakeEntity(id, { touch = true } = {}) {
  const row = db.prepare('SELECT asleep_at FROM entities WHERE id = ?').get(id);
  if (!row || !row.asleep_at) return false;
  return atomically(() => {
    const e = db.prepare('SELECT id, summary, asleep_at FROM entities WHERE id = ?').get(id);
    if (!e || !e.asleep_at) return false;
    const arch = db.prepare('SELECT summary FROM entity_archive WHERE entity_id = ?').get(id);
    const ins = db.prepare('INSERT INTO observations (id, entity_id, content, protected, updated_at) VALUES (?, ?, ?, ?, ?)');
    for (const o of db.prepare("SELECT * FROM obs_archive WHERE entity_id = ? AND kind = 'sleep' ORDER BY id").all(id)) {
      ins.run(o.id, id, o.content, o.protected, o.updated_at);
    }
    db.prepare("DELETE FROM obs_archive WHERE entity_id = ? AND kind = 'sleep'").run(id);
    db.prepare('DELETE FROM entity_archive WHERE entity_id = ?').run(id);
    // A summary someone set while it slept wins over the archived one.
    const summary = STUB_RE.test(e.summary || '') ? (arch ? arch.summary : null) : e.summary;
    db.prepare(`UPDATE entities SET asleep_at = NULL, summary = ?${touch ? ", last_used = datetime('now')" : ''} WHERE id = ?`).run(summary, id);
    return true;
  });
}

// If this observation id belongs to a sleeping entity in the section, wake it,
// so an edit by id never has to care whether its target was asleep.
function wakeForObservation(section, observationId) {
  const row = db.prepare(
    `SELECT a.entity_id FROM obs_archive a JOIN entities ent ON ent.id = a.entity_id
     WHERE a.id = ? AND a.kind = 'sleep' AND ent.section = ?`
  ).get(observationId, section);
  return row ? wakeEntity(row.entity_id) : false;
}

// A tombstone's observations, shaped like live ones (machine reads only).
function archivedObservations(entityId) {
  return db.prepare(
    "SELECT id, content, protected, updated_at FROM obs_archive WHERE entity_id = ? AND kind = 'sleep' ORDER BY updated_at DESC"
  ).all(entityId);
}

function ensureEntity(section, name) {
  let entity = findEntity(section, name);
  if (!entity) {
    db.prepare('INSERT INTO entities (section, name) VALUES (?, ?)').run(section, name);
    entity = findEntity(section, name);
  }
  return entity;
}

// Move an entity into (true) or out of (false) the core working-memory tier.
// Explicit only - nothing here auto-promotes or auto-evicts. Eviction never
// deletes anything; the entity stays fully reachable via get_entity/search.
function setEntityCore(section, name, value) {
  const entity = findEntity(section, name);
  if (!entity) return { ok: false, reason: 'not_found' };
  if (value) wakeEntity(entity.id); // core entities never sleep
  db.prepare('UPDATE entities SET core = ? WHERE id = ?').run(value ? 1 : 0, entity.id);
  return { ok: true, name, core: value ? 1 : 0 };
}

function sectionEntities(section, { coreOnly = false } = {}) {
  const sql = coreOnly
    ? 'SELECT id, name, summary, core, updated_at, asleep_at FROM entities WHERE section = ? AND core = 1 ORDER BY updated_at DESC'
    : 'SELECT id, name, summary, core, updated_at, asleep_at FROM entities WHERE section = ? ORDER BY updated_at DESC';
  const entities = db.prepare(sql).all(section);

  for (const e of entities) {
    e.section = section;
    // A sleeping entity shows as its one-line stub; its text is in the archive.
    if (e.asleep_at) e.asleep = true;
    delete e.asleep_at;
    e.observations = db.prepare(
      'SELECT id, content, protected, updated_at FROM observations WHERE entity_id = ? ORDER BY updated_at DESC'
    ).all(e.id);
  }

  return entities;
}

// Lightweight full-coverage enumeration: every entity in a section (own +
// shared), core or not, with just name/summary/core/observation_count - never
// observation bodies. This is the complement to get_landscape's bounded core
// view and get_entity's one-topic-in-full: use this for a browse/audit pass
// over everything, then get_entity on whichever ones need a closer look.
function listEntities(section) {
  const withCounts = (rows, sec) => rows.map(({ asleep_at, ...r }) => ({
    ...r,
    section: sec,
    observation_count: db.prepare('SELECT COUNT(*) n FROM observations WHERE entity_id = ?').get(r.id).n,
    ...(asleep_at ? { asleep: true, archived_count: db.prepare("SELECT COUNT(*) n FROM obs_archive WHERE entity_id = ? AND kind = 'sleep'").get(r.id).n } : {}),
  }));
  const own = withCounts(
    db.prepare('SELECT id, name, summary, core, updated_at, asleep_at FROM entities WHERE section = ? ORDER BY updated_at DESC').all(section),
    section
  );
  if (section === 'shared') return own;
  const shared = withCounts(
    db.prepare("SELECT id, name, summary, core, updated_at, asleep_at FROM entities WHERE section = 'shared' ORDER BY updated_at DESC").all(),
    'shared'
  );
  return own.concat(shared);
}

function getLandscape(section, { all = false } = {}) {
  // Own section + shared merged: any landscape pull automatically sees shared.
  // Entities, reminders and tray items are tagged with their origin section.
  const opts = { coreOnly: !all };
  let entities = sectionEntities(section, opts);
  let reminders = getActiveReminders(section).map((r) => ({ ...r, section }));
  let tray = listPending(section).map((p) => ({ ...p, section }));
  let shelfOpen = listResearch(section).length;

  if (section !== 'shared') {
    entities = entities.concat(sectionEntities('shared', opts));
    reminders = reminders.concat(
      getActiveReminders('shared').map((r) => ({ ...r, section: 'shared' }))
    );
    tray = tray.concat(listPending('shared').map((p) => ({ ...p, section: 'shared' })));
    shelfOpen += listResearch('shared').length;
  }

  // The bounded default is core=1 entities only - see the v4 migration note
  // above for why. Pass { all: true } for the old full-dump behavior; that is
  // the worst case, not the normal path. The tray still ships in full (an
  // untriaged capture is waiting on a decision, and that has to be visible
  // without being asked for) and the shelf still ships as a count only (see
  // the funnel comment above listResearch) - neither is affected by core/all,
  // since neither one was ever the source of an oversized response.
  return { reminders, tray, shelf: { open: shelfOpen }, entities, view: all ? 'all' : 'core' };
}

// Opening an entity is a touch: it resets the 30-day clock and, if the entity
// was asleep, wakes it whole first. touch=false (sync jobs) reads a sleeper's
// archived text in place and changes nothing.
function getEntity(section, name, { touch = true } = {}) {
  const entity = findEntity(section, name);
  if (!entity) return null;

  const state = db.prepare('SELECT asleep_at FROM entities WHERE id = ?').get(entity.id);
  if (state.asleep_at) {
    if (touch) {
      wakeEntity(entity.id);
      entity.summary = db.prepare('SELECT summary FROM entities WHERE id = ?').get(entity.id).summary;
      entity.woke = `Woken from sleep (asleep since ${state.asleep_at}); every observation restored.`;
    } else {
      entity.asleep = true;
      entity.asleep_since = state.asleep_at;
    }
  }
  if (touch) markUsed(entity.id);

  entity.observations = entity.asleep
    ? archivedObservations(entity.id)
    : db.prepare(
      'SELECT id, content, protected, updated_at FROM observations WHERE entity_id = ? ORDER BY updated_at DESC'
    ).all(entity.id);

  entity.recent_events = db.prepare(
    'SELECT id, content, created_at FROM events WHERE entity_id = ? ORDER BY created_at DESC LIMIT 10'
  ).all(entity.id);

  return entity;
}

// Search-gated on creation: a brand-new name that is a known alias (merged
// away by merge_entity) redirects silently to the surviving entity (result
// carries "redirected"); a brand-new name that is merely similar to an
// existing one still creates it, but the result carries "similar_entities" so
// the caller can check before assuming this is really new.
function upsertEntity(section, name, summary) {
  const alias = resolveAlias(section, name);
  const targetName = alias && alias !== name ? alias : name;
  const existing = findEntity(section, targetName);
  let similar = [];
  if (existing) {
    if (summary !== undefined && summary !== null) {
      wakeEntity(existing.id);
      db.prepare("UPDATE entities SET summary = ?, updated_at = datetime('now'), last_used = datetime('now') WHERE id = ?").run(summary, existing.id);
    } else {
      touchEntity(existing.id);
    }
  } else {
    similar = findSimilarEntityNames(section, targetName);
    db.prepare('INSERT INTO entities (section, name, summary) VALUES (?, ?, ?)').run(section, targetName, summary ?? null);
  }
  const result = getEntity(section, targetName);
  if (alias && alias !== name) result.redirected = `"${name}" is a known alias for "${targetName}" - wrote there instead.`;
  if (similar.length) result.similar_entities = similar;
  return result;
}

function removeEntity(section, name) {
  const entity = findEntity(section, name);
  if (!entity) return { ok: false, reason: 'not_found' };
  const prot = db.prepare('SELECT COUNT(*) n FROM observations WHERE entity_id = ? AND protected = 1').get(entity.id);
  if (prot.n > 0) return { ok: false, reason: 'protected', count: prot.n };
  db.prepare('DELETE FROM entities WHERE id = ?').run(entity.id);
  return { ok: true };
}

// Search-gated the same way as upsertEntity: creating a brand-new entity by
// name here goes through the alias/similarity gate too, since this is the
// other place a fresh entity name gets typed in from scratch.
function addObservation(section, entityName, content) {
  const { entity, redirectedFrom, similar } = ensureEntityChecked(section, entityName);
  touchEntity(entity.id);
  const info = db.prepare('INSERT INTO observations (entity_id, content) VALUES (?, ?)').run(entity.id, content);
  const result = { observation_id: info.lastInsertRowid, entity: entity.name };
  if (redirectedFrom) result.redirected = `"${redirectedFrom}" is a known alias for "${entity.name}" - wrote there instead.`;
  if (similar.length) result.similar_entities = similar;
  return result;
}

function getObservation(section, observationId) {
  return db.prepare(
    `SELECT o.id, o.content, o.protected, o.updated_at, o.entity_id, ent.name AS entity
     FROM observations o JOIN entities ent ON ent.id = o.entity_id
     WHERE o.id = ? AND ent.section = ?`
  ).get(observationId, section);
}

// Fetch observations directly by ID - the "obs-number addressing" path. Scope
// comes from the ROW, not from what the caller claims: each observation
// resolves through its entity to its ACTUAL section, which must be one the
// token may reach. Out-of-scope and nonexistent IDs come back identically in
// `missing`, so a token cannot probe whether an ID exists outside its scope.
// (IDs are AUTOINCREMENT and never recycled, so a missing ID was deleted or
// never issued - it is never someone else's row wearing that number.)
function getObservationsByIds(allowedSections, ids, { touch = true } = {}) {
  const live = db.prepare(
    `SELECT o.id, o.content, o.protected, o.updated_at, o.entity_id, ent.name AS entity, ent.section AS section
     FROM observations o JOIN entities ent ON ent.id = o.entity_id
     WHERE o.id = ?`
  );
  const archived = db.prepare(
    `SELECT a.kind, a.id, a.content, a.protected, a.updated_at, a.entity_id, ent.name AS entity, ent.section AS section
     FROM obs_archive a JOIN entities ent ON ent.id = a.entity_id
     WHERE a.id = ? ORDER BY (a.kind = 'sleep') DESC, a.archive_id DESC LIMIT 1`
  );
  const observations = [];
  const missing = [];
  for (const id of ids) {
    let row = live.get(id);
    if (!row) {
      // Not live: it may belong to a sleeping entity (wake it, or show it in
      // place for a machine read), or be an original dropped by condensing.
      const a = archived.get(id);
      if (a && allowedSections.includes(a.section)) {
        if (a.kind === 'sleep' && touch) {
          wakeEntity(a.entity_id);
          row = live.get(id);
          if (row) row.woke = true;
        } else if (a.kind === 'sleep') {
          const { kind, ...rest } = a;
          row = { ...rest, asleep: true };
        } else {
          const { kind, ...rest } = a;
          row = { ...rest, archived: 'condensed (dropped; restore_observation brings it back)' };
        }
      }
    }
    if (row && allowedSections.includes(row.section)) {
      if (touch && !row.archived) markUsed(row.entity_id);
      delete row.entity_id;
      observations.push(row);
    } else missing.push(id);
  }
  return { observations, missing };
}

function updateObservation(section, observationId, content) {
  wakeForObservation(section, observationId);
  const obs = getObservation(section, observationId);
  if (!obs) return { ok: false, reason: 'not_found' };
  db.prepare("UPDATE observations SET content = ?, updated_at = datetime('now') WHERE id = ?").run(content, observationId);
  touchEntity(obs.entity_id);
  return { ok: true, observation_id: observationId, entity: obs.entity, protected: obs.protected };
}

function setObservationProtected(section, observationId, value) {
  wakeForObservation(section, observationId);
  const obs = getObservation(section, observationId);
  if (!obs) return { ok: false, reason: 'not_found' };
  db.prepare('UPDATE observations SET protected = ? WHERE id = ?').run(value ? 1 : 0, observationId);
  touchEntity(obs.entity_id); // an edit resets the 30-day clock
  return { ok: true, observation_id: observationId, entity: obs.entity, protected: value ? 1 : 0 };
}

function removeObservation(section, observationId) {
  wakeForObservation(section, observationId);
  const obs = getObservation(section, observationId);
  if (!obs) return { ok: false, reason: 'not_found' };
  if (obs.protected) return { ok: false, reason: 'protected' };
  db.prepare('DELETE FROM observations WHERE id = ?').run(observationId);
  touchEntity(obs.entity_id); // an edit resets the 30-day clock
  return { ok: true };
}

// ---------------------------------------------------------------------------
// CONDENSE / RESTORE. A long, diary-style observation can be rewritten shorter
// without losing anything: the original goes to obs_archive (kind 'condensed'),
// stays searchable, and restore_observation puts it back. Passing an empty
// string drops the observation from the live entity (the original is kept the
// same way). Protected observations are never condensed.
// ---------------------------------------------------------------------------
function condenseObservation(section, observationId, newContent) {
  wakeForObservation(section, observationId);
  const obs = getObservation(section, observationId);
  if (!obs) return { ok: false, reason: 'not_found' };
  if (obs.protected) return { ok: false, reason: 'protected' };
  const text = (newContent ?? '').trim();
  return atomically(() => {
    db.prepare(
      "INSERT INTO obs_archive (kind, id, entity_id, content, protected, updated_at) VALUES ('condensed', ?, ?, ?, ?, ?)"
    ).run(obs.id, obs.entity_id, obs.content, obs.protected, obs.updated_at);
    if (text === '') {
      db.prepare('DELETE FROM observations WHERE id = ?').run(obs.id);
    } else {
      db.prepare("UPDATE observations SET content = ?, updated_at = datetime('now') WHERE id = ?").run(text, obs.id);
    }
    touchEntity(obs.entity_id);
    return { ok: true, observation_id: Number(obs.id), entity: obs.entity, dropped: text === '', saved_chars: obs.content.length - text.length };
  });
}

function restoreObservation(section, observationId) {
  const arch = db.prepare(
    `SELECT a.* FROM obs_archive a JOIN entities ent ON ent.id = a.entity_id
     WHERE a.id = ? AND a.kind = 'condensed' AND ent.section = ? ORDER BY a.archive_id DESC LIMIT 1`
  ).get(observationId, section);
  if (!arch) return { ok: false, reason: 'no_original' };
  return atomically(() => {
    wakeEntity(arch.entity_id);
    const live = db.prepare('SELECT id, content, protected, updated_at FROM observations WHERE id = ?').get(observationId);
    if (live) {
      // Swap: the condensed text takes the original's place in the archive, so
      // the condense can be redone (or compared) later.
      db.prepare('UPDATE obs_archive SET content = ?, updated_at = ?, archived_at = datetime(\'now\') WHERE archive_id = ?')
        .run(live.content, live.updated_at, arch.archive_id);
      db.prepare('UPDATE observations SET content = ?, updated_at = ? WHERE id = ?').run(arch.content, arch.updated_at, observationId);
    } else {
      db.prepare('INSERT INTO observations (id, entity_id, content, protected, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(arch.id, arch.entity_id, arch.content, arch.protected, arch.updated_at);
      db.prepare('DELETE FROM obs_archive WHERE archive_id = ?').run(arch.archive_id);
    }
    touchEntity(arch.entity_id);
    return { ok: true, observation_id: observationId, restored_chars: arch.content.length };
  });
}

// What the groom calls FAT: an awake entity whose unprotected text (summary +
// observations) is over the limit, and any unprotected observation over its own.
function fatEntities(section, limit = cfg.FAT_ENTITY_CHARS) {
  return db.prepare(
    `SELECT e.name, COUNT(o.id) AS observations,
            LENGTH(COALESCE(e.summary, '')) + COALESCE(SUM(LENGTH(o.content)), 0) AS chars
     FROM entities e LEFT JOIN observations o ON o.entity_id = e.id AND o.protected = 0
     WHERE e.section = ? AND e.asleep_at IS NULL AND e.name != 'Groom Report'
     GROUP BY e.id HAVING chars > ? ORDER BY chars DESC`
  ).all(section, limit);
}

function fatObservations(section, limit = cfg.FAT_OBS_CHARS) {
  return db.prepare(
    `SELECT o.id, LENGTH(o.content) AS chars, e.name AS entity
     FROM observations o JOIN entities e ON e.id = o.entity_id
     WHERE e.section = ? AND o.protected = 0 AND e.name != 'Groom Report' AND LENGTH(o.content) > ?
     ORDER BY chars DESC`
  ).all(section, limit);
}

function sectionSize(section) {
  const one = (sql, ...a) => db.prepare(sql).get(...a).n;
  return {
    entities: one('SELECT COUNT(*) n FROM entities WHERE section = ?', section),
    observations: one('SELECT COUNT(*) n FROM observations o JOIN entities e ON e.id = o.entity_id WHERE e.section = ?', section),
    chars: one("SELECT COALESCE(SUM(LENGTH(o.content)), 0) n FROM observations o JOIN entities e ON e.id = o.entity_id WHERE e.section = ?", section)
      + one("SELECT COALESCE(SUM(LENGTH(COALESCE(summary, ''))), 0) n FROM entities WHERE section = ?", section),
    asleep: one('SELECT COUNT(*) n FROM entities WHERE section = ? AND asleep_at IS NOT NULL', section),
    archived_rows: one('SELECT COUNT(*) n FROM obs_archive a JOIN entities e ON e.id = a.entity_id WHERE e.section = ?', section),
    fat_entities: fatEntities(section).length,
    fat_observations: fatObservations(section).length,
  };
}

function logEvent(section, content, entityName) {
  let entityId = null;
  if (entityName) {
    entityId = ensureEntity(section, entityName).id;
    useEntity(entityId);
  }
  const info = db.prepare('INSERT INTO events (section, entity_id, content) VALUES (?, ?, ?)').run(section, entityId, content);
  return { event_id: info.lastInsertRowid };
}

function createReminder(section, content, triggerDate, entityName, triggerTime) {
  let entityId = null;
  if (entityName) {
    entityId = ensureEntity(section, entityName).id;
    useEntity(entityId); // an open reminder keeps its entity awake
  }
  // trigger_time is optional and must be HH:MM (24h), read in the display
  // timezone (ATLAS_TZ). Setting it makes the reminder TIMED: it becomes due at
  // that moment and is expected to be delivered once by whatever polls
  // list_due_reminders. Leaving it null keeps the reminder passive.
  let time = null;
  if (triggerTime != null && String(triggerTime).trim() !== '') {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(triggerTime).trim());
    if (!m) throw new Error(`trigger_time must be HH:MM (24h); got "${triggerTime}"`);
    time = `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  const info = db.prepare(
    'INSERT INTO reminders (section, entity_id, content, trigger_date, trigger_time) VALUES (?, ?, ?, ?, ?)'
  ).run(section, entityId, content, triggerDate, time);
  return { reminder_id: info.lastInsertRowid, trigger_date: triggerDate, trigger_time: time };
}

function getActiveReminders(section) {
  return db.prepare(
    `SELECT r.id, r.content, r.trigger_date, r.trigger_time, r.created_at, ent.name AS entity
     FROM reminders r LEFT JOIN entities ent ON ent.id = r.entity_id
     WHERE r.section = ? AND r.dismissed_at IS NULL AND r.trigger_date <= ?
     ORDER BY r.trigger_date ASC`
  ).all(section, tz.today());
}

// Everything currently due and not dismissed, in two flavors:
//   - passive (trigger_time NULL): due once trigger_date arrives, and it STAYS
//     due until dismissed. fired_at does not apply - nothing pushes these.
//   - timed: due once its date+time arrives AND it has not been fired yet.
//     A poller delivers these and calls mark_reminder_fired so they land once.
// Date comparisons happen in JS against the display timezone, because SQLite's
// date('now') is UTC and would fire a 21:00 reminder on the wrong local day.
function getDueReminders(section) {
  const rows = db.prepare(
    `SELECT r.id, r.content, r.trigger_date, r.trigger_time, r.created_at, ent.name AS entity
     FROM reminders r LEFT JOIN entities ent ON ent.id = r.entity_id
     WHERE r.section = ? AND r.dismissed_at IS NULL
       AND (r.trigger_time IS NULL OR r.fired_at IS NULL)
     ORDER BY r.trigger_date ASC, r.trigger_time ASC`
  ).all(section);
  const nowKey = tz.nowKey();
  const todayLocal = nowKey.slice(0, 10);
  return rows.filter((r) => (r.trigger_time == null
    ? r.trigger_date <= todayLocal
    : `${r.trigger_date}T${r.trigger_time}` <= nowKey));
}

// Stamp a timed reminder as delivered so it never fires twice. The
// `fired_at IS NULL` guard makes overlapping poll ticks idempotent - only the
// first UPDATE wins, and a second poller gets `false` instead of a duplicate.
function markReminderFired(section, reminderId) {
  const info = db.prepare(
    "UPDATE reminders SET fired_at = datetime('now') WHERE id = ? AND section = ? AND fired_at IS NULL"
  ).run(reminderId, section);
  return info.changes > 0;
}

function listReminders(section, includeDismissed) {
  if (includeDismissed) {
    return db.prepare(
      `SELECT r.id, r.content, r.trigger_date, r.trigger_time, r.fired_at, r.dismissed_at, r.created_at, ent.name AS entity
       FROM reminders r LEFT JOIN entities ent ON ent.id = r.entity_id
       WHERE r.section = ? ORDER BY r.trigger_date ASC`
    ).all(section);
  }
  return db.prepare(
    `SELECT r.id, r.content, r.trigger_date, r.trigger_time, r.fired_at, r.created_at, ent.name AS entity
     FROM reminders r LEFT JOIN entities ent ON ent.id = r.entity_id
     WHERE r.section = ? AND r.dismissed_at IS NULL ORDER BY r.trigger_date ASC`
  ).all(section);
}

function dismissReminder(section, reminderId) {
  const info = db.prepare(
    "UPDATE reminders SET dismissed_at = datetime('now') WHERE id = ? AND section = ? AND dismissed_at IS NULL"
  ).run(reminderId, section);
  return info.changes > 0;
}

function removeReminder(section, reminderId) {
  const info = db.prepare('DELETE FROM reminders WHERE id = ? AND section = ?').run(reminderId, section);
  return info.changes > 0;
}

function getHistory(section, limit, entityName) {
  const cappedLimit = Math.min(Math.max(limit || 20, 1), 200);

  if (entityName) {
    const entity = findEntity(section, entityName);
    if (!entity) return [];
    return db.prepare(
      'SELECT id, content, created_at FROM events WHERE section = ? AND entity_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(section, entity.id, cappedLimit);
  }

  return db.prepare(
    `SELECT e.id, e.content, e.created_at, ent.name AS entity
     FROM events e LEFT JOIN entities ent ON ent.id = e.entity_id
     WHERE e.section = ? ORDER BY e.created_at DESC LIMIT ?`
  ).all(section, cappedLimit);
}

// ---------------------------------------------------------------------------
// SEARCH. Two ways to match: the exact phrase anywhere in the text (partial
// words included), or every word of the query in any order, stemmed when FTS5
// is available. Each observation gets one score - a phrase hit beats a
// words-only hit, BM25 separates rows within a tier, and a sleeping row loses a
// little - so a strong match in a sleeper can outrank a weak live one.
//
// A work or personal search also covers shared, as get_landscape does; every
// row carries its section. A sleeping entity gives its one best row (up to
// archiveLimit) and the originals of condensed observations come last with a
// small cap of their own, so neither can crowd out the rest. The top
// SEARCH_TOUCH_TOP entities are touched, and at most that many sleepers are
// woken. touch=false changes nothing.
// ---------------------------------------------------------------------------
const PHRASE_SCORE = 0.5;
const WORDS_SCORE = 0.3;
const BM25_BONUS = 0.1;      // the best BM25 row gets all of it, the rest a share
const ASLEEP_PENALTY = 0.1;

function queryWords(query, minLength) {
  return [...new Set(String(query).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])].filter((w) => w.length >= minLength);
}

// "phrase, or every word" as a LIKE condition over one column.
function likeMatch(col, query) {
  const words = queryWords(query, 3);
  const all = words.length > 1 ? ` OR (${words.map(() => `${col} LIKE ?`).join(' AND ')})` : '';
  return { sql: `(${col} LIKE ?${all})`, args: [`%${query}%`, ...(all ? words.map((w) => `%${w}%`) : [])] };
}

// Matching rows of observations / obs_archive, scored.
function matchRows(table, key, columns, sections, query) {
  const phrase = `%${query}%`;
  const inSections = `ent.section IN (${sections.map(() => '?').join(',')})`;
  const rows = new Map();
  const add = (r, bm) => rows.set(r.row_key, { ...r, bm });
  const select = `SELECT t.${key} AS row_key, ${columns}, t.content, t.protected, t.updated_at, t.entity_id,
                         ent.name AS entity, ent.section AS section, (t.content LIKE ?) AS phrase`;

  const plain = likeMatch('t.content', query);
  for (const r of db.prepare(
    `${select} FROM ${table} t JOIN entities ent ON ent.id = t.entity_id WHERE ${inSections} AND ${plain.sql}`
  ).all(phrase, ...sections, ...plain.args)) add(r, 0);

  const terms = queryWords(query, 2);
  if (HAS_FTS && terms.length) {
    for (const r of db.prepare(
      `${select}, bm25(${table}_fts) AS bm
       FROM ${table}_fts JOIN ${table} t ON t.${key} = ${table}_fts.rowid JOIN entities ent ON ent.id = t.entity_id
       WHERE ${table}_fts MATCH ? AND ${inSections}`
    ).all(phrase, terms.map((w) => `"${w}"`).join(' '), ...sections)) add(r, r.bm);
  }

  const best = Math.min(0, ...[...rows.values()].map((r) => r.bm)); // BM25: more negative is better
  return [...rows.values()].map(({ row_key, bm, phrase: exact, ...r }) => ({
    ...r, score: (exact ? PHRASE_SCORE : WORDS_SCORE) + (best ? BM25_BONUS * (bm / best) : 0),
  }));
}

function search(section, query, { touch = true, archiveLimit = 10, condensedLimit = 3 } = {}) {
  const sections = section === 'shared' ? ['shared'] : [section, 'shared'];
  const marks = sections.map(() => '?').join(',');
  const byScore = (a, b) => b.score - a.score || String(b.updated_at).localeCompare(String(a.updated_at)) || b.id - a.id;

  // Entities, by name or summary. A sleeper is matched on its real (archived)
  // summary, not on its stub.
  const name = likeMatch('ent.name', query);
  const summary = likeMatch('CASE WHEN ent.asleep_at IS NULL THEN ent.summary ELSE x.summary END', query);
  const entityHits = db.prepare(
    `SELECT ent.id, ent.name, ent.summary, ent.section, ent.asleep_at
     FROM entities ent LEFT JOIN entity_archive x ON x.entity_id = ent.id
     WHERE ent.section IN (${marks}) AND (${name.sql} OR ${summary.sql})
     ORDER BY (ent.asleep_at IS NOT NULL), (ent.section = 'shared'), ent.id`
  ).all(...sections, ...name.args, ...summary.args);

  const eventMatch = likeMatch('e.content', query);
  const events = db.prepare(
    `SELECT e.id, e.content, e.created_at, ent.name AS entity, e.section
     FROM events e LEFT JOIN entities ent ON ent.id = e.entity_id
     WHERE e.section IN (${marks}) AND ${eventMatch.sql} ORDER BY e.created_at DESC LIMIT 50`
  ).all(...sections, ...eventMatch.args);

  const live = matchRows('observations', 'id', 't.id', sections, query);
  const archive = matchRows('obs_archive', 'archive_id', 't.id, t.kind', sections, query).sort(byScore);

  const bestSleeper = new Map(); // one row per sleeping entity
  for (const r of archive) if (r.kind === 'sleep' && !bestSleeper.has(r.entity_id)) bestSleeper.set(r.entity_id, r);
  const sleepers = [...bestSleeper.values()].slice(0, archiveLimit)
    .map((r) => ({ ...r, asleep: true, score: r.score - ASLEEP_PENALTY }));
  const condensed = archive.filter((r) => r.kind === 'condensed').slice(0, condensedLimit)
    .map((r) => ({ ...r, archived: 'condensed original' }));
  const ranked = live.concat(sleepers).sort(byScore);

  // Touch order: awake entity hits, then rows by score, then sleeping entity hits.
  const order = [...new Set([
    ...entityHits.filter((e) => !e.asleep_at).map((e) => e.id),
    ...ranked.map((r) => r.entity_id),
    ...entityHits.filter((e) => e.asleep_at).map((e) => e.id),
  ])];
  const asleepIds = new Set([...sleepers.map((r) => r.entity_id), ...entityHits.filter((e) => e.asleep_at).map((e) => e.id)]);
  const woke = new Map();
  if (touch) {
    for (const id of order.slice(0, cfg.SEARCH_TOUCH_TOP)) markUsed(id);
    // Same cap for waking, so one broad query cannot wake everything.
    for (const id of order.filter((x) => asleepIds.has(x)).slice(0, cfg.SEARCH_TOUCH_TOP)) {
      if (wakeEntity(id)) woke.set(id, db.prepare('SELECT name, summary FROM entities WHERE id = ?').get(id));
    }
  }

  const entities = entityHits.map(({ asleep_at, ...e }) => {
    if (woke.has(e.id)) return { ...e, summary: woke.get(e.id).summary, woke: true };
    return asleep_at ? { ...e, asleep: true } : e;
  });
  const observations = ranked.concat(condensed).map(({ entity_id, kind, asleep, ...r }) => ({
    ...r,
    score: Number(r.score.toFixed(3)),
    ...(asleep ? (woke.has(entity_id) ? { woke: true } : { asleep: true }) : {}),
  }));

  const out = { entities, observations, events };
  if (woke.size) out.woke = `Woken from sleep (every observation restored): ${[...woke.values()].map((w) => w.name).join('; ')}`;
  return out;
}

// ---------------------------------------------------------------------------
// THE TRAY (pending_items) and THE SHELF (research_items).
//
// One funnel, three stages, each with a different amount of commitment:
//
//   shelf  -> an idea of your own. No date, no pressure, may sit forever.
//   tray   -> something that arrived and needs triage. Has a source.
//   memory -> an observation on an entity. This is the part Claude reads back.
//
// Both surfaces are VIEW-vs-STORE: nothing is deleted on resolve, it just stops
// showing up in the default listing. The history stays for later reading.
// ---------------------------------------------------------------------------

function addPendingItem(section, summary, opts = {}) {
  const info = db.prepare(
    `INSERT INTO pending_items (section, summary, source, source_ref, source_date)
     VALUES (?, ?, COALESCE(?, 'manual'), ?, ?)`
  ).run(section, summary, opts.source ?? null, opts.source_ref ?? null, opts.source_date ?? null);
  return { pending_id: info.lastInsertRowid };
}

// Untriaged only, oldest-first: the tray is a queue, not a pile to browse.
function listPending(section) {
  return db.prepare(
    "SELECT * FROM pending_items WHERE section = ? AND state = 'pending' ORDER BY created_at ASC, id ASC"
  ).all(section);
}

function getPending(section, id) {
  return db.prepare('SELECT * FROM pending_items WHERE id = ? AND section = ?').get(id, section);
}

function resolvePending(section, id, newState, opts = {}) {
  const p = getPending(section, id);
  if (!p) return { ok: false, reason: 'not_found' };
  if (p.state !== 'pending') return { ok: false, reason: 'already_resolved', state: p.state };
  db.prepare(
    'UPDATE pending_items SET state = ?, merged_into = ?, promoted_observation = ?, resolution_note = ? WHERE id = ?'
  ).run(newState, opts.merged_into ?? null, opts.promoted_observation ?? null, opts.resolution_note ?? null, id);
  return { ok: true, pending_id: id, state: newState };
}

// Promote a capture into memory: it becomes an observation on an entity, and
// the tray row records which observation it turned into. This is the tray's
// whole purpose - noise in, durable fact out.
function promotePending(section, id, entityName, content) {
  const p = getPending(section, id);
  if (!p) return { ok: false, reason: 'not_found' };
  if (p.state !== 'pending') return { ok: false, reason: 'already_resolved', state: p.state };
  const obs = addObservation(section, entityName, content || p.summary);
  resolvePending(section, id, 'promoted', { promoted_observation: obs.observation_id });
  return {
    ok: true,
    pending_id: id,
    state: 'promoted',
    observation_id: obs.observation_id,
    entity: entityName,
  };
}

// Fold a duplicate capture into the one you are keeping.
function mergePending(section, id, intoId, note) {
  const target = getPending(section, intoId);
  if (!target) return { ok: false, reason: 'merge_target_not_found' };
  if (Number(id) === Number(intoId)) return { ok: false, reason: 'cannot_merge_into_itself' };
  return resolvePending(section, id, 'merged', { merged_into: intoId, resolution_note: note });
}

// Recover a resolved tray item back to pending - triage mistakes are cheap.
function reopenPending(section, id) {
  const p = getPending(section, id);
  if (!p) return { ok: false, reason: 'not_found' };
  db.prepare(
    `UPDATE pending_items
     SET state = 'pending', resolution_note = NULL, resolved_at = NULL,
         merged_into = NULL, promoted_observation = NULL
     WHERE id = ?`
  ).run(id);
  return { ok: true, pending_id: id, state: 'pending' };
}

function addResearchItem(section, content) {
  const info = db.prepare('INSERT INTO research_items (section, content) VALUES (?, ?)').run(section, content);
  return { research_id: info.lastInsertRowid };
}

function listResearch(section) {
  return db.prepare(
    "SELECT * FROM research_items WHERE section = ? AND state = 'open' ORDER BY created_at ASC, id ASC"
  ).all(section);
}

function getResearch(section, id) {
  return db.prepare('SELECT * FROM research_items WHERE id = ? AND section = ?').get(id, section);
}

// An idea graduates by becoming a tray item - it has stopped being a maybe and
// now needs triage like anything else that arrived.
function promoteResearch(section, id, note) {
  const r = getResearch(section, id);
  if (!r) return { ok: false, reason: 'not_found' };
  if (r.state !== 'open') return { ok: false, reason: 'already_resolved', state: r.state };
  const p = addPendingItem(section, r.content, { source: 'shelf', source_ref: `research:${id}` });
  db.prepare("UPDATE research_items SET state = 'promoted', promoted_to = ?, resolution_note = ? WHERE id = ?")
    .run(p.pending_id, note ?? null, id);
  return { ok: true, research_id: id, state: 'promoted', pending_id: p.pending_id };
}

// Killing an idea on purpose is a real outcome, and the reason is worth keeping.
function killResearch(section, id, note) {
  const r = getResearch(section, id);
  if (!r) return { ok: false, reason: 'not_found' };
  if (r.state !== 'open') return { ok: false, reason: 'already_resolved', state: r.state };
  db.prepare("UPDATE research_items SET state = 'dead', resolution_note = ? WHERE id = ?").run(note ?? null, id);
  return { ok: true, research_id: id, state: 'dead' };
}

function reopenResearch(section, id) {
  const r = getResearch(section, id);
  if (!r) return { ok: false, reason: 'not_found' };
  db.prepare(
    "UPDATE research_items SET state = 'open', resolution_note = NULL, resolved_at = NULL, promoted_to = NULL WHERE id = ?"
  ).run(id);
  return { ok: true, research_id: id, state: 'open' };
}

function audit(caller, tool, section, allowed, detail) {
  try {
    db.prepare('INSERT INTO audit_log (caller, tool, section, allowed, detail) VALUES (?, ?, ?, ?, ?)')
      .run(caller, tool, section ?? null, allowed ? 1 : 0, detail ?? null);
  } catch (e) {
    console.error('audit write failed:', e.message);
  }
}

// Most recent audit timestamp for a caller (UTC 'YYYY-MM-DD HH:MM:SS'), or null.
// Used by the time footer to report elapsed time since the token's last call.
function lastCallTime(caller) {
  const row = db.prepare('SELECT created_at FROM audit_log WHERE caller = ? ORDER BY id DESC LIMIT 1').get(caller);
  return row ? row.created_at : null;
}

// groom_meta: tiny key/value store used by the groom worker and its scheduler.
db.exec(`CREATE TABLE IF NOT EXISTS groom_meta (key TEXT PRIMARY KEY, value TEXT);`);
function getGroomMeta(key) {
  const row = db.prepare('SELECT value FROM groom_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setGroomMeta(key, value) {
  db.prepare('INSERT INTO groom_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

module.exports = {
  sleepEntity,
  wakeEntity,
  sleepCandidates,
  sleepBlocker,
  condenseObservation,
  restoreObservation,
  fatEntities,
  fatObservations,
  sectionSize,
  getLandscape,
  listEntities,
  getEntity,
  upsertEntity,
  removeEntity,
  setEntityCore,
  mergeEntity,
  resolveAlias,
  addObservation,
  getObservation,
  getObservationsByIds,
  updateObservation,
  setObservationProtected,
  removeObservation,
  logEvent,
  getHistory,
  search,
  createReminder,
  getActiveReminders,
  getDueReminders,
  markReminderFired,
  listReminders,
  dismissReminder,
  removeReminder,
  addPendingItem,
  listPending,
  getPending,
  promotePending,
  mergePending,
  resolvePending,
  reopenPending,
  addResearchItem,
  listResearch,
  getResearch,
  promoteResearch,
  killResearch,
  reopenResearch,
  audit,
  lastCallTime,
  getGroomMeta,
  setGroomMeta,
};
