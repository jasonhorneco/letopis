// Extract the built Store and the actual route into an isolated in-memory SQLite fixture.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const source = readFileSync(new URL('../dist/server.js', import.meta.url), 'utf8');
const start = source.indexOf('var Store = class {');
const classClose = source.indexOf('\n};', start);
const end = classClose < 0 ? -1 : classClose + 3;
const limit = source.match(/^var RECAP_LIMIT = (\d+);$/m)?.[1];
assert(start >= 0 && end > start && limit === '200', 'expected built Store and recap limit');
const Store = new Function('DatabaseSync', 'RECAP_LIMIT', source.slice(start, end) + '\nreturn Store;')(DatabaseSync, Number(limit));
const store = new Store(':memory:');
const routeStart = source.indexOf('    if (p === "/api/since")');
const routeEnd = source.indexOf('    if (p === "/api/news")', routeStart);
assert(routeStart >= 0 && routeEnd > routeStart, 'expected built since route');
const handle = new Function('store', 'world', 'url', 'json', `
  const p = url.pathname, res = null;
  const q = key => url.searchParams.has(key) ? Number(url.searchParams.get(key)) : undefined;
  ${source.slice(routeStart, routeEnd)}`);
const earth = 'fixture-earth', mars = 'fixture-mars';
function get(query, world = earth) {
  return handle(store, world, new URL(`/api/since?${query}`, 'http://fixture.invalid'),
    (_, body, status = 200) => ({ body, status }));
}
function recap(after, world = earth) {
  return get(`after=${after}&recap=1&world=${world}`, world).body;
}
try {
  const insert = store.db.prepare('INSERT INTO chronicle (world,id,tick,year,kind,importance,text) VALUES (?,?,?,?,?,?,?)');
  for (const world of [earth, mars]) {
    for (let id = 1; id <= 450; id++) {
      const major = id % 2 === 0;
      insert.run(world, id, id, 10, major ? 'settle' : 'hunt', major ? 2 : 1, `${world} ${id}`);
    }
  }
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const legacy = get('after=101').body;
  assert.deepEqual(Object.keys(legacy), ['total', 'big', 'events']);
  assert.equal(legacy.total, 349);
  assert.equal(legacy.big, 175);
  assert.deepEqual(legacy.events.map(e => e.id), Array.from({ length: 175 }, (_, n) => 102 + 2*n));
  assert.deepEqual(store.chronicle(earth, { before: 410, min: 1, limit: 80 }).map(e => e.id),
    Array.from({ length: 80 }, (_, n) => 409 - n));
  assert.deepEqual(recap(101).events.map(e => e.id), Array.from({ length: 200 }, (_, n) => 450 - n));
  assert.equal(recap(101).world, earth);
  assert.equal(recap(249).truncated, true);
  assert.equal(recap(250).truncated, false);
  assert.deepEqual(recap(450).events, []);
  assert.match(recap(449, mars).events[0].text, /^fixture-mars/);
  assert.equal(get(`after=101&recap=1&world=${mars}`).status, 409);
  assert.equal(get('after=101&recap=1').status, 409);
  for (const cursor of ['', '-1', '1.5', 'x', '9007199254740992']) {
    assert.equal(get(`after=${cursor}&recap=1&world=${earth}`).status, 400);
  }
  const sql = source.match(/"(SELECT \* FROM chronicle WHERE world = \? AND id > \? ORDER BY id DESC LIMIT \?)"/)?.[1];
  assert(sql);
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(earth, 101, 201);
  assert.equal(plan.length, 1);
  assert.match(plan[0].detail, /SEARCH chronicle USING INDEX .*\(world=\? AND id>\?\)/);
  assert.equal(changes(), before);
  console.log('Built route: cap, sentinel, planet/world guard, cursor, legacy ordering and no writes passed.');
  console.log(plan[0].detail);
} finally {
  store.db.close();
}
