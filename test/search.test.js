// Ranked search: what matches, in what order, and that the full-text index
// never drifts from the text it indexes.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-search-'));
process.env.ATLAS_DB_PATH = path.join(tmp, 'atlas.db');
process.env.ATLAS_TZ = 'UTC';

const db = require('../src/db');
const { DatabaseSync } = require('node:sqlite');
const raw = new DatabaseSync(process.env.ATLAS_DB_PATH);
raw.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
test.after(() => { raw.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const S = 'personal';
const add = (entity, content, section = S) => Number(db.addObservation(section, entity, content).observation_id);
const idOf = (name) => raw.prepare('SELECT id FROM entities WHERE name = ?').get(name).id;
const find = (q, section = S) => db.search(section, q, { touch: false }).observations;
const texts = (q) => find(q).map((o) => o.content);
// Compares each index with its content table; throws if they disagree.
const checkIndex = () => {
  for (const t of ['observations', 'obs_archive']) raw.exec(`INSERT INTO ${t}_fts(${t}_fts, rank) VALUES ('integrity-check', 1)`);
};

test('every word matches in any order and form; partial words still match', () => {
  add('Router', 'Deployed the new router firmware on Tuesday');
  assert.strictEqual(find('firmware router').length, 1, 'any order');
  assert.strictEqual(find('deploying routers').length, 1, 'stemmed');
  assert.strictEqual(find('firmw').length, 1, 'part of a word');
  assert.strictEqual(find('router banana').length, 0, 'every word has to be there');
});

test('an exact phrase outranks the same words scattered', () => {
  add('Backups', 'the plan for a job that is nightly and does backup');
  add('Backups', 'nightly backup job runs at two');
  assert.match(texts('nightly backup job')[0], /^nightly backup job/);
  const scores = find('nightly backup job').map((o) => o.score);
  assert.deepStrictEqual(scores, [...scores].sort((a, b) => b - a));
});

test('punctuation and FTS operators in a query are just text', () => {
  add('Odd', 'cost is 40% (approx) AND "quoted" NEAR the end');
  for (const q of ['"', '(', '*', 'AND', 'NEAR(', '"quoted" NEAR', 'a:b', '-', '%', "it's"]) assert.doesNotThrow(() => find(q), q);
  assert.strictEqual(find('"quoted" NEAR').length, 1);
});

test('a section search covers shared, and never the other section', () => {
  add('In shared', 'wombat fact', 'shared');
  add('In work', 'wombat fact', 'work');
  add('In personal', 'wombat fact');
  assert.deepStrictEqual(find('wombat').map((o) => o.section).sort(), ['personal', 'shared']);
  assert.deepStrictEqual(find('wombat', 'shared').map((o) => o.section), ['shared']);
});

test('a strong match in a sleeper can outrank a weak live one', () => {
  add('Awake', 'the pump is loud and the filter needs a look');
  add('Dozing', 'pool pump filter replaced');
  db.sleepEntity(idOf('Dozing'));
  const rows = find('pump filter');
  assert.deepStrictEqual(rows.map((o) => [o.entity, !!o.asleep]), [['Dozing', true], ['Awake', false]]);
});

test('protect and remove reset the 30-day clock', () => {
  const id = add('Clock', 'tick'); const other = add('Clock', 'tock');
  const age = () => raw.prepare("UPDATE entities SET last_used = datetime('now', '-40 days') WHERE name = 'Clock'").run();
  const fresh = () => raw.prepare("SELECT last_used > datetime('now', '-1 day') AS f FROM entities WHERE name = 'Clock'").get().f;
  age(); db.setObservationProtected(S, id, true); assert.strictEqual(fresh(), 1);
  age(); db.removeObservation(S, other); assert.strictEqual(fresh(), 1);
});

test('the index follows every write path', () => {
  const id = add('Lifecycle', 'original platypus text');
  checkIndex();
  db.updateObservation(S, id, 'edited echidna text');
  assert.deepStrictEqual([find('platypus').length, find('echidna').length], [0, 1]);
  db.condenseObservation(S, id, 'short'); checkIndex();
  assert.ok(find('echidnas')[0].archived);
  db.restoreObservation(S, id); checkIndex();
  assert.ok(!find('echidnas')[0].archived);
  db.sleepEntity(idOf('Lifecycle')); checkIndex();
  assert.ok(find('echidnas')[0].asleep);
  db.wakeEntity(idOf('Lifecycle')); checkIndex();
  db.removeEntity(S, 'Lifecycle'); checkIndex();
  assert.strictEqual(find('echidna').length, 0, 'removing an entity clears its rows from the index');
});
