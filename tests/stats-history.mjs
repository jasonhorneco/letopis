import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";

const dir = await mkdtemp(join(tmpdir(), "letopis-stat-history-"));
const database = join(dir, "letopis.db");
const writer = new DatabaseSync(database);
let worker;
try {
  writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE stats (world TEXT NOT NULL, tick INTEGER, year INTEGER, population INTEGER, bands INTEGER, era INTEGER, techs INTEGER, villages INTEGER, born INTEGER, died INTEGER, kingdoms INTEGER, disaster INTEGER, PRIMARY KEY(world,tick))");
  const insert = writer.prepare("INSERT INTO stats VALUES (?, ?, ?, ?, 2, 3, 4, 5, 6, 7, 8, NULL)");
  writer.exec("BEGIN");
  for (let i = 0; i < 1200; i++) insert.run("earth", 12*i, -7000+i, 8_000_000+i);
  insert.run("mars", 12, -6900, 20);
  writer.exec("COMMIT");

  // No owner socket exists: a forwarded request cannot accidentally pass.
  const runtime = process.env.LETOPIS_TEST_RUNTIME;
  const reader = runtime ? pathToFileURL(join(runtime, "mapReader.js")) : new URL("../overlay/dist/mapReader.js", import.meta.url);
  worker = new Worker(reader, { workerData: { socketPath: join(dir, "missing-owner.sock"), port: 0, statsFile: database }, env: { ...process.env, LETOPIS_HOST: "127.0.0.1" } });
  const planet = (id) => ({
    id, maps: [{ view: { key: "0,0" } }],
    stats: { 500: { cached: 500 }, 1000: { cached: 1000 } },
  });
  worker.postMessage({ earth: planet("earth"), mars: planet("mars") });
  const [port] = await once(worker, "message");
  const get = async (route) => {
    const response = await fetch("http://127.0.0.1:" + port + route, { signal: AbortSignal.timeout(5000) });
    return { status: response.status, data: await response.json() };
  };
  const data = async route => {
    const result = await get(route);
    assert.equal(result.status, 200);
    return result.data;
  };

  assert.deepEqual(await data("/api/stats?span=500"), { cached: 500 });
  assert.deepEqual(await data("/api/stats?span=1000"), { cached: 1000 });
  assert.equal((await get("/api/chronicle")).status, 503);

  const range = await data("/api/stats?from=-6900&to=-5900");
  assert.equal(range.first, -7000);
  assert.equal(range.last, -5801);
  const indexes = Array.from({ length: 400 }, (_, i) => 100 + Math.floor(i * (1001 / 400))).concat(1100);
  const expected = indexes.map(i => ({ tick: 12*i, year: -7000+i, population: 8_000_000+i, bands: 2, era: 3, techs: 4, villages: 5, born: 6, died: 7, kingdoms: 8, disaster: null }));
  assert.deepEqual(range.rows, expected);
  assert.deepEqual((await data("/api/stats?from=-6900&to=-6900")).rows, [expected[0]]);
  assert.deepEqual((await data("/api/stats?from=-6800&to=-6900")).rows, []);
  assert.deepEqual((await data("/api/stats?from=bad")).rows, []);
  assert.equal((await data("/api/stats?span=3")).rows.length, 4);
  const all = await data("/api/stats");
  assert.equal(all.rows.length, 401);
  assert.equal(all.rows.at(-1).tick, 12*1199);
  const mars = await data("/mars/api/stats?from=-6900&to=-6900");
  assert.equal(mars.first, -6900);
  assert.equal(mars.rows.length, 1);
  assert.equal(mars.rows[0].population, 20);

  writer.exec("BEGIN IMMEDIATE");
  insert.run("earth", 12*1200, -5800, 8_001_200);
  assert.equal((await data("/api/stats?from=-5800")).last, -5801);
  writer.exec("COMMIT");
  assert.equal((await data("/api/stats?from=-5800")).rows[0].tick, 12*1200);

  worker.postMessage({ earth: planet("next-world"), mars: null });
  await once(worker, "message");
  assert.deepEqual(await data("/api/stats"), { first: 0, last: 0, rows: [] });
  assert.equal((await get("/mars/api/stats")).status, 404);
  console.log("Statistics history serves exact range, order, sample, planet and committed data without the simulation owner.");
} finally {
  if (worker) await worker.terminate();
  writer.close();
  for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(database + suffix, { force: true });
  await rmdir(dir);
}
