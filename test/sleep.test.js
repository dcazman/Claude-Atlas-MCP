// The 30-day rule and condense/restore. The property that matters most is the
// first one: putting something to sleep and waking it again loses nothing.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-sleep-'));
process.env.ATLAS_DB_PATH = path.join(tmp, 'atlas.db');
process.env.ATLAS_TZ = 'UTC';

const db = require('../src/db');
const { DatabaseSync } = require('node:sqlite');
const raw = new DatabaseSync(process.env.ATLAS_DB_PATH);
raw.exec('PRAGMA busy_timeout = 5000;');

test.after(() => { raw.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const S = 'personal';
const row = (name, section = S) => raw.prepare('SELECT * FROM entities WHERE section = ? AND name = ?').get(section, name);
const liveObs = (name) => raw.prepare('SELECT id, content, protected, updated_at FROM observations WHERE entity_id = ? ORDER BY id').all(row(name).id);
const age = (name, days = 40) => raw.prepare("UPDATE entities SET last_used = datetime('now', ?), updated_at = datetime('now', ?) WHERE section = ? AND name = ?").run(`-${days} days`, `-${days} days`, S, name);
const make = (name, facts) => { db.upsertEntity(S, name, `${name} summary`); return facts.map((f) => Number(db.addObservation(S, name, f).observation_id)); };

test('sleep then wake is lossless: same ids, text, flags, timestamps, summary', () => {
  make('Round trip', ['fact one', 'fact two', 'fact three']);
  const before = liveObs('Round trip');
  const r = db.sleepEntity(row('Round trip').id);
  assert.ok(r.ok);
  assert.strictEqual(r.archived, 3);
  assert.strictEqual(liveObs('Round trip').length, 0, 'observations leave the live table');
  assert.match(row('Round trip').summary, /^\[ASLEEP since \d{4}-\d{2}-\d{2}\] Round trip summary/);
  assert.ok(row('Round trip').asleep_at);

  assert.strictEqual(db.wakeEntity(row('Round trip').id), true);
  assert.deepStrictEqual(liveObs('Round trip'), before);
  assert.strictEqual(row('Round trip').summary, 'Round trip summary');
  assert.strictEqual(row('Round trip').asleep_at, null);
  assert.strictEqual(raw.prepare("SELECT COUNT(*) n FROM obs_archive WHERE kind = 'sleep'").get().n, 0);
});

test('observation ids are never reused while their owner sleeps', () => {
  const ids = make('Id keeper', ['a', 'b']);
  db.sleepEntity(row('Id keeper').id);
  const fresh = Number(db.addObservation(S, 'Someone else', 'new fact').observation_id);
  assert.ok(fresh > Math.max(...ids), 'a new observation must not take a sleeping id');
  db.wakeEntity(row('Id keeper').id);
  assert.deepStrictEqual(liveObs('Id keeper').map((o) => Number(o.id)), ids);
});

test('only entities past the window are candidates, and blockers never sleep', () => {
  make('Old plain', ['x']);
  make('Old protected', ['rule']);
  make('Old core', ['x']);
  make('Old reminder', ['x']);
  make('Recent', ['x']);
  db.setObservationProtected(S, liveObs('Old protected')[0].id, true);
  db.setEntityCore(S, 'Old core', true);
  db.createReminder(S, 'check this', '2099-01-01', 'Old reminder');
  for (const n of ['Old plain', 'Old protected', 'Old core', 'Old reminder']) age(n);

  const names = db.sleepCandidates(S, 30).map((e) => e.name);
  assert.ok(names.includes('Old plain'));
  for (const n of ['Old protected', 'Old core', 'Old reminder', 'Recent']) assert.ok(!names.includes(n), `${n} must not be a candidate`);
  assert.strictEqual(db.sleepEntity(row('Old protected').id).reason, 'protected');
  assert.strictEqual(db.sleepEntity(row('Old core').id).reason, 'core');
  assert.strictEqual(db.sleepEntity(row('Old reminder').id).reason, 'open_reminder');
  assert.deepStrictEqual(db.sleepCandidates(S, 0), [], 'ATLAS_SLEEP_DAYS=0 turns the rule off');
});

test('opening a sleeper wakes it; a machine read does not', () => {
  make('Opened', ['alpha', 'beta']);
  db.sleepEntity(row('Opened').id);

  const machine = db.getEntity(S, 'Opened', { touch: false });
  assert.strictEqual(machine.asleep, true);
  assert.strictEqual(machine.observations.length, 2, 'a machine read still sees the archived text');
  assert.ok(row('Opened').asleep_at, 'and leaves it asleep');

  const opened = db.getEntity(S, 'Opened');
  assert.match(opened.woke, /Woken from sleep/);
  assert.strictEqual(opened.observations.length, 2);
  assert.strictEqual(opened.summary, 'Opened summary');
  assert.strictEqual(row('Opened').asleep_at, null);
});

test('reads touch the clock; a machine read does not', () => {
  make('Clock', ['tick']);
  age('Clock');
  db.getEntity(S, 'Clock', { touch: false });
  assert.ok(db.sleepCandidates(S, 30).some((e) => e.name === 'Clock'), 'machine read leaves it a candidate');
  db.getEntity(S, 'Clock');
  assert.ok(!db.sleepCandidates(S, 30).some((e) => e.name === 'Clock'), 'a real read keeps it awake');
});

test('get_observation by id wakes the owner; edits by id work on a sleeper', () => {
  const [a, b] = make('By id', ['first', 'second']);
  db.sleepEntity(row('By id').id);
  const peek = db.getObservationsByIds([S], [a], { touch: false });
  assert.strictEqual(peek.observations[0].asleep, true);
  assert.ok(row('By id').asleep_at);

  const got = db.getObservationsByIds([S], [a]);
  assert.strictEqual(got.observations[0].content, 'first');
  assert.strictEqual(got.observations[0].woke, true);
  assert.strictEqual(row('By id').asleep_at, null);

  db.sleepEntity(row('By id').id);
  assert.ok(db.updateObservation(S, b, 'second, edited').ok);
  assert.strictEqual(row('By id').asleep_at, null);
  assert.deepStrictEqual(liveObs('By id').map((o) => o.content), ['first', 'second, edited']);
  assert.deepStrictEqual(db.getObservationsByIds(['work'], [a]).missing, [a], 'scope still applies to archived ids');
});

test('any write wakes: add_observation, upsert with a new summary, log_event', () => {
  make('Written', ['one']);
  db.sleepEntity(row('Written').id);
  db.addObservation(S, 'Written', 'two');
  assert.strictEqual(liveObs('Written').length, 2, 'no split between live and archive');

  db.sleepEntity(row('Written').id);
  db.upsertEntity(S, 'Written', 'a new summary');
  assert.strictEqual(row('Written').summary, 'a new summary');
  assert.strictEqual(liveObs('Written').length, 2);

  db.sleepEntity(row('Written').id);
  db.logEvent(S, 'something happened', 'Written');
  assert.strictEqual(row('Written').asleep_at, null);
});

test('search finds sleeping text, ranks it after live, and wakes at most the top 3', () => {
  make('Live hit', ['zebrafoo is live here']);
  for (const n of ['Sleeper 1', 'Sleeper 2', 'Sleeper 3', 'Sleeper 4']) { make(n, [`zebrafoo in ${n}`, `zebrafoo again in ${n}`]); db.sleepEntity(row(n).id); }

  const peek = db.search(S, 'zebrafoo', { touch: false });
  const kinds = peek.observations.map((o) => (o.asleep ? 'asleep' : 'live'));
  assert.deepStrictEqual(kinds, ['live', 'asleep', 'asleep', 'asleep', 'asleep'], 'one row per sleeping entity, after the live row');
  assert.strictEqual(raw.prepare('SELECT COUNT(*) n FROM entities WHERE asleep_at IS NOT NULL AND name LIKE ?').get('Sleeper %').n, 4, 'machine search wakes nothing');

  const hit = db.search(S, 'zebrafoo');
  assert.match(hit.woke, /Woken from sleep/);
  // The live entity takes one of the top-3 touches; waking has its own cap of 3.
  assert.strictEqual(raw.prepare('SELECT COUNT(*) n FROM entities WHERE asleep_at IS NOT NULL AND name LIKE ?').get('Sleeper %').n, 1);
  assert.strictEqual(hit.observations.filter((o) => o.woke).length, 3);
});

test('a sleeping entity is found by its name and by its real summary', () => {
  make('Quokka notes', ['unrelated text']);
  db.sleepEntity(row('Quokka notes').id);
  assert.ok(db.search(S, 'Quokka', { touch: false }).entities.some((e) => e.name === 'Quokka notes' && e.asleep));
  assert.ok(db.search(S, 'notes summary', { touch: false }).entities.some((e) => e.name === 'Quokka notes'), 'the archived summary is searched, not the stub');
});

test('condense keeps the id and the original; restore puts it back', () => {
  const long = 'diary entry about the build. '.repeat(100);
  const [id] = make('Fat thing', [long]);
  const c = db.condenseObservation(S, id, 'Built it; works.');
  assert.ok(c.ok);
  assert.strictEqual(liveObs('Fat thing')[0].content, 'Built it; works.');
  assert.strictEqual(Number(liveObs('Fat thing')[0].id), id);
  assert.ok(db.search(S, 'diary entry about the build', { touch: false }).observations.some((o) => Number(o.id) === id && o.archived), 'the original is still searchable');

  assert.ok(db.restoreObservation(S, id).ok);
  assert.strictEqual(liveObs('Fat thing')[0].content, long);
  assert.ok(db.restoreObservation(S, id).ok, 'and the swap can be repeated');
  assert.strictEqual(liveObs('Fat thing')[0].content, 'Built it; works.');
});

test('condense with "" drops the observation; restore brings it back under its id', () => {
  const [id] = make('Dropped', ['gone soon']);
  const c = db.condenseObservation(S, id, '');
  assert.ok(c.ok && c.dropped);
  assert.strictEqual(liveObs('Dropped').length, 0);
  assert.match(db.getObservationsByIds([S], [id]).observations[0].archived, /condensed/);
  assert.ok(db.restoreObservation(S, id).ok);
  assert.deepStrictEqual(liveObs('Dropped').map((o) => [Number(o.id), o.content]), [[id, 'gone soon']]);
});

test('a protected observation is never condensed', () => {
  const [id] = make('Rules', ['a standing rule']);
  db.setObservationProtected(S, id, true);
  assert.deepStrictEqual(db.condenseObservation(S, id, 'short'), { ok: false, reason: 'protected' });
  assert.strictEqual(liveObs('Rules')[0].content, 'a standing rule');
});

test('condensed originals cannot crowd a sleeper out of search', () => {
  const ids = make('Crowd', Array.from({ length: 8 }, (_, i) => `quuxmarker crowd diary number ${i}`));
  ids.forEach((id, i) => db.condenseObservation(S, id, `short ${i}`));
  make('Sleepy target', ['quuxmarker is the fact that matters', 'quuxmarker second matching fact']);
  db.sleepEntity(row('Sleepy target').id);

  const r = db.search(S, 'quuxmarker', { touch: false });
  assert.strictEqual(r.observations.filter((o) => o.asleep && o.entity === 'Sleepy target').length, 1, 'the sleeper is returned, one row');
  const condensed = r.observations.filter((o) => o.archived).length;
  assert.ok(condensed > 0 && condensed <= 3, 'condensed originals are capped in their own slots');
});

test('sleep/wake leaves condensed originals alone; removing an entity clears its archive', () => {
  const [id] = make('Mixed', ['long original text']);
  db.condenseObservation(S, id, 'short');
  db.sleepEntity(row('Mixed').id);
  db.wakeEntity(row('Mixed').id);
  assert.strictEqual(raw.prepare("SELECT COUNT(*) n FROM obs_archive WHERE id = ? AND kind = 'condensed'").get(id).n, 1);
  assert.strictEqual(liveObs('Mixed')[0].content, 'short');

  db.sleepEntity(row('Mixed').id);
  const entityId = row('Mixed').id;
  assert.ok(db.removeEntity(S, 'Mixed').ok);
  assert.strictEqual(raw.prepare('SELECT COUNT(*) n FROM obs_archive WHERE entity_id = ?').get(entityId).n, 0);
});

test('merging with a sleeper wakes it first and loses nothing', () => {
  make('Merge from', ['from fact']);
  make('Merge into', ['into fact']);
  db.sleepEntity(row('Merge from').id);
  db.sleepEntity(row('Merge into').id);
  const m = db.mergeEntity(S, 'Merge from', 'Merge into');
  assert.ok(m.ok);
  const texts = liveObs('Merge into').map((o) => o.content);
  assert.strictEqual(texts.length, 2);
  assert.ok(texts.some((t) => /from fact/.test(t)) && texts.includes('into fact'));
});

test('FAT: long unprotected text is flagged, protected text is not', () => {
  make('Big one', ['x'.repeat(6000), 'y'.repeat(6000)]);
  const [p] = make('Big rules', ['z'.repeat(15000)]);
  db.setObservationProtected(S, p, true);
  assert.ok(db.fatEntities(S).some((e) => e.name === 'Big one'));
  assert.ok(!db.fatEntities(S).some((e) => e.name === 'Big rules'));
  assert.ok(db.fatObservations(S).every((o) => Number(o.id) !== p));
  assert.ok(db.sectionSize(S).fat_entities >= 1);
});

test('the groom only reports at first, then puts candidates to sleep', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-sleepgroom-'));
  const dbPath = path.join(dir, 'atlas.db');
  const GROOM = path.join(__dirname, '..', 'src', 'groom.js');
  const run = (env = {}) => execFileSync(process.execPath, [GROOM], { env: { ...process.env, ATLAS_DB_PATH: dbPath, ATLAS_TZ: 'UTC', ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    run(); // creates the schema
    const d = new DatabaseSync(dbPath);
    d.exec('PRAGMA busy_timeout = 5000;');
    d.prepare("INSERT INTO entities (section, name, summary, updated_at) VALUES ('work', 'Stale topic', 'old stuff', datetime('now', '-45 days'))").run();
    const eid = d.prepare("SELECT id FROM entities WHERE name = 'Stale topic'").get().id;
    d.prepare("INSERT INTO observations (entity_id, content, updated_at) VALUES (?, 'an old fact', datetime('now', '-45 days'))").run(eid);
    d.prepare("DELETE FROM groom_meta WHERE key = 'sleep_live_from'").run();

    run();
    const report = () => d.prepare("SELECT o.content FROM observations o JOIN entities e ON e.id = o.entity_id WHERE e.section = 'work' AND e.name = 'Groom Report'").all().map((r) => r.content);
    assert.ok(report().some((l) => /^SIZE: /.test(l)), 'the report opens with a SIZE line');
    assert.ok(report().some((l) => /^WOULD SLEEP .*Stale topic/.test(l)), 'report-only at first');
    assert.strictEqual(d.prepare("SELECT asleep_at FROM entities WHERE name = 'Stale topic'").get().asleep_at, null);

    d.prepare("UPDATE groom_meta SET value = '2000-01-01' WHERE key = 'sleep_live_from'").run();
    run();
    assert.ok(report().some((l) => /^SLEPT .*Stale topic \(1 obs\)/.test(l)));
    assert.ok(d.prepare("SELECT asleep_at FROM entities WHERE name = 'Stale topic'").get().asleep_at);
    assert.strictEqual(d.prepare("SELECT COUNT(*) n FROM obs_archive WHERE entity_id = ? AND kind = 'sleep'").get(eid).n, 1);

    run({ ATLAS_SLEEP_DAYS: '0' });
    assert.ok(!report().some((l) => /^(WOULD SLEEP|SLEPT)/.test(l)), 'ATLAS_SLEEP_DAYS=0 turns the rule off');
    d.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
