#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Atlas groom worker.
//
// Mechanical only: it finds and reports, it does not decide. Findings land in a
// "Groom Report" entity per section for you (or Claude) to act on, and nothing
// of yours is ever deleted - the single destructive operation is rotating the
// server's own audit log.
//
// The one thing it does on its own is the 30-day rule: an entity nobody has
// touched for ATLAS_SLEEP_DAYS goes to sleep (a one-line stub; its text moves
// to the archive and comes back whole the moment it is opened or a search
// lands on it). For the first ATLAS_SLEEP_REPORT_ONLY_DAYS it only reports.
//
// The server runs this nightly on its own (see ATLAS_GROOM_HOUR); no host cron
// is needed. To run it by hand:
//
//   npm run groom                                  (bare Node)
//   docker exec atlas-mcp node /app/src/groom.js   (container)
// ---------------------------------------------------------------------------
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const tz = require('./tz');

// Loading the db module creates and migrates the schema as a side effect. The
// groom can therefore be the FIRST thing ever run against a brand new database
// file - without this it would open an empty file and fail on the first query.
const atlas = require('./db');
const cfg = require('./config');

const DB_PATH = process.env.ATLAS_DB_PATH || path.join(__dirname, '..', 'data', 'atlas.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');

const SECTIONS = ['work', 'personal', 'shared'];
const REPORT_ENTITY = 'Groom Report';
const AUDIT_KEEP_DAYS = 90;
const DORMANT_DAYS = 60;
const DISMISSED_REMINDER_DAYS = 90;
const DUPE_THRESHOLD = 0.85;

function tokens(s) {
  return new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2));
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

function findDupes(entityId) {
  const obs = db.prepare('SELECT id, content, protected FROM observations WHERE entity_id = ? ORDER BY id').all(entityId);
  const toks = obs.map(o => tokens(o.content));
  const pairs = [];
  for (let i = 0; i < obs.length; i++) {
    for (let j = i + 1; j < obs.length; j++) {
      const sim = jaccard(toks[i], toks[j]);
      if (sim >= DUPE_THRESHOLD) pairs.push({ a: obs[i].id, b: obs[j].id, sim: Math.round(sim * 100) });
    }
  }
  return pairs;
}

// The date the 30-day rule stops only reporting. Fixed on its first run so an
// upgrade never puts anything to sleep on day one.
function sleepLiveFrom() {
  const row = db.prepare('SELECT value FROM groom_meta WHERE key = ?').get('sleep_live_from');
  if (row) return row.value;
  const d = new Date(Date.now() + cfg.SLEEP_REPORT_ONLY_DAYS * 86400000).toISOString().slice(0, 10);
  db.prepare('INSERT INTO groom_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('sleep_live_from', d);
  return d;
}

function sleepPass(section) {
  const out = [];
  if (cfg.SLEEP_DAYS <= 0) return out;
  const all = atlas.sleepCandidates(section, cfg.SLEEP_DAYS);
  const liveFrom = sleepLiveFrom();
  if (!all.length) return out;
  const batch = all.slice(0, cfg.SLEEP_BATCH);
  const more = all.length - batch.length;
  const tail = more > 0 ? ` - and ${more} more waiting (batch ${cfg.SLEEP_BATCH}/night)` : '';
  if (new Date().toISOString().slice(0, 10) < liveFrom) {
    out.push(`WOULD SLEEP (report-only until ${liveFrom}; untouched ${cfg.SLEEP_DAYS}+ days, ${all.length} total): ${batch.map((e) => e.name).join('; ')}${tail}. Nothing to do - opening one keeps it awake.`);
    return out;
  }
  const slept = [];
  for (const e of batch) {
    const r = atlas.sleepEntity(e.id);
    if (r.ok) slept.push(`${e.name} (${r.archived} obs)`);
  }
  if (slept.length) out.push(`SLEPT (untouched ${cfg.SLEEP_DAYS}+ days, archived, opening one wakes it): ${slept.join('; ')}${tail}.`);
  return out;
}

function sizeLines(section) {
  const out = [];
  const s = atlas.sectionSize(section);
  const k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
  out.push(`SIZE: ${k(s.chars)} chars live in ${s.entities} entities / ${s.observations} obs; FAT ${s.fat_entities} entities, ${s.fat_observations} obs; asleep ${s.asleep} (archive rows ${s.archived_rows}).`);
  const fe = atlas.fatEntities(section);
  if (fe.length) {
    out.push(`FAT ENTITIES (over ${k(cfg.FAT_ENTITY_CHARS)} chars unprotected, ${fe.length} total): ${fe.slice(0, 10).map((e) => `${e.name} ${k(e.chars)} (${e.observations} obs)`).join('; ')}. Condense with condense_observation: keep current state, decisions and numbers still needed; drop the diary. Originals are kept.`);
  }
  const fo = atlas.fatObservations(section);
  if (fo.length) {
    out.push(`FAT OBSERVATIONS (over ${k(cfg.FAT_OBS_CHARS)} chars, unprotected, ${fo.length} total): ${fo.slice(0, 10).map((o) => `obs ${o.id} ${k(o.chars)} in "${o.entity}"`).join('; ')}.`);
  }
  return out;
}

function groomSection(section) {
  const findings = [];
  const entities = db.prepare('SELECT id, name, updated_at FROM entities WHERE section = ? AND name != ? AND asleep_at IS NULL').all(section, REPORT_ENTITY);

  // change detection: skip entities untouched since last groom
  const lastRun = db.prepare('SELECT value FROM groom_meta WHERE key = ?').get(`last_groomed:${section}`);
  const lastRunTs = lastRun ? lastRun.value : null;

  let scanned = 0, skipped = 0;
  for (const e of entities) {
    // Strictly-less, not <=: timestamps land on whole seconds, so an entity
    // changed during the same second the last run was recorded would otherwise
    // be skipped for good. Re-scanning a boundary entity is cheap and
    // idempotent; missing a finding forever is not.
    if (lastRunTs && e.updated_at < lastRunTs) { skipped++; continue; }
    scanned++;
    const dupes = findDupes(e.id);
    for (const d of dupes) {
      findings.push(`NEAR-DUPE in "${e.name}": obs ${d.a} vs obs ${d.b} (${d.sim}% similar) — review and remove one.`);
    }
  }

  // dormant entities (informational; computed cheap so always run)
  const dormant = db.prepare(
    `SELECT name, updated_at FROM entities WHERE section = ? AND name != ? AND asleep_at IS NULL AND updated_at < datetime('now', ?)`
  ).all(section, REPORT_ENTITY, `-${DORMANT_DAYS} days`);
  if (dormant.length) {
    findings.push(`DORMANT (${DORMANT_DAYS}+ days untouched): ${dormant.map(d => d.name).join('; ')}. Candidates for archive/summary-compression.`);
  }

  // long-dismissed reminders
  const oldDismissed = db.prepare(
    `SELECT id, content FROM reminders WHERE section = ? AND dismissed_at IS NOT NULL AND dismissed_at < datetime('now', ?)`
  ).all(section, `-${DISMISSED_REMINDER_DAYS} days`);
  if (oldDismissed.length) {
    findings.push(`STALE DISMISSED REMINDERS (${DISMISSED_REMINDER_DAYS}+ days): ids ${oldDismissed.map(r => r.id).join(', ')} — candidates for remove_reminder.`);
  }

  // The 30-day rule, then the size report (so SIZE reflects tonight's sleepers).
  const sleepLines = sleepPass(section);
  findings.unshift(...sizeLines(section), ...sleepLines);

  // write report: replace previous unprotected report observations
  let entity = db.prepare('SELECT id FROM entities WHERE section = ? AND name = ?').get(section, REPORT_ENTITY);
  if (!entity) {
    db.prepare('INSERT INTO entities (section, name, summary) VALUES (?, ?, ?)')
      .run(section, REPORT_ENTITY, 'Nightly groom worker findings. Report-only: approve/act, then items clear on next run.');
    entity = db.prepare('SELECT id FROM entities WHERE section = ? AND name = ?').get(section, REPORT_ENTITY);
  }
  db.prepare('DELETE FROM observations WHERE entity_id = ? AND protected = 0').run(entity.id);

  // Stamped in the display timezone, like every other time Atlas shows you.
  const header = `Groom run ${tz.format()} — scanned ${scanned} changed entities, skipped ${skipped} unchanged, ${findings.length} finding(s).`;
  db.prepare('INSERT INTO observations (entity_id, content) VALUES (?, ?)').run(entity.id, header);
  for (const f of findings.slice(0, 40)) {
    db.prepare('INSERT INTO observations (entity_id, content) VALUES (?, ?)').run(entity.id, f);
  }
  db.prepare("UPDATE entities SET updated_at = datetime('now') WHERE id = ?").run(entity.id);

  db.prepare('INSERT INTO groom_meta (key, value) VALUES (?, datetime(\'now\')) ON CONFLICT(key) DO UPDATE SET value = datetime(\'now\')')
    .run(`last_groomed:${section}`);

  db.prepare('INSERT INTO audit_log (caller, tool, section, allowed, detail) VALUES (?, ?, ?, 1, ?)')
    .run('groom-worker', 'groom', section, `scanned=${scanned} skipped=${skipped} findings=${findings.length}`);

  console.log(`[${section}] ${header}`);
}

// audit rotation — the one destructive op, mechanical by design
const rotated = db.prepare(`DELETE FROM audit_log WHERE created_at < datetime('now', '-${AUDIT_KEEP_DAYS} days')`);
const info = rotated.run();
console.log(`audit rotation: removed ${info.changes} rows older than ${AUDIT_KEEP_DAYS}d`);

for (const s of SECTIONS) groomSection(s);

db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
console.log('groom complete, WAL checkpointed');
