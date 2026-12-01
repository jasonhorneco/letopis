import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { build } from 'esbuild';

const temp = await mkdtemp(join(process.cwd(), '.checkpoint-test-'));
const options = { bundle: true, platform: 'node', target: 'node22', format: 'esm' };
let child;
const timeout = AbortSignal.timeout(35_000);
try {
  const fixture = join(temp, 'fixture.mjs');
  await build({ ...options, outfile: fixture, stdin: {
    contents: "export * from './src/server/worldSave'; export { Store } from './src/server/db'; export { Simulation } from './src/server/sim/sim';",
    resolveDir: process.cwd(),
  } });
  const candidate = await import(pathToFileURL(fixture));
  let apis = [['source', candidate]];
  if (process.env.LETOPIS_RELEASE_ORACLE) {
    const code = await readFile(resolve(process.env.LETOPIS_RELEASE_ORACLE), 'utf8');
    const start = code.indexOf('// src/server/worldSave.ts');
    const end = code.indexOf('// src/server/minimap.ts', start);
    assert.ok(start >= 0 && end > start);
    const oracle = join(temp, 'released-world-save.mjs');
    await writeFile(oracle, "import { Simulation, Store } from './fixture.mjs';\n" +
      code.slice(start, end) + '\nexport { savePlanets, readWorld, writeWorld, loadPlanets, stageSuccessor };\n');
    apis.push(['emitted 2.8 checkpoint', await import(pathToFileURL(oracle))]);
  }
  const { Store, Simulation, EARTH, MARS } = candidate;
  delete process.env.LETOPIS_INIT_NEW;
  delete process.env.LETOPIS_EXPECT_WORLD_ID;
  delete process.env.LETOPIS_RECOVER_SNAPSHOT;

  for (const [name, api] of apis) {
    const root = await mkdtemp(join(temp, 'case-'));
    await assert.rejects(api.loadPlanets(root), /Missing Chronicle/);
    process.env.LETOPIS_INIT_NEW = '1';
    const fresh = await api.loadPlanets(root);
    assert.ok(fresh.fresh);
    await writeFile(join(root, 'foreign.txt'), 'test');
    await assert.rejects(api.loadPlanets(root), /Missing Chronicle/);
    await rm(join(root, 'foreign.txt'));
    delete process.env.LETOPIS_INIT_NEW;

    const sim = new Simulation(null, 19);
    const e = sim.serialize(), r = Simulation.newMars(sim).serialize();
    const id = e.worldId;
    e.people[0].deeds = Array.from({ length: 96 }, (_, n) => 'Ж🌍"\\' + 'a'.repeat(880) + n);
    const earthFile = join(root, EARTH), marsFile = join(root, MARS);
    const journal = join(root, 'planet-checkpoint.json');
    const fileDb = join(root, 'letopis.db');
    let store = new Store(fileDb);
    store.startWorld(id);
    await api.savePlanets(root, e, r, () => store.startWorld(r.worldId));
    assert.deepEqual(JSON.parse(gunzipSync(await readFile(earthFile))), JSON.parse(JSON.stringify(e)));
    assert.deepEqual(await api.readWorld(earthFile, id), JSON.parse(JSON.stringify(e)));
    const earthBytes = await readFile(earthFile);
    await writeFile(join(root, 'truncated.gz'), earthBytes.subarray(0, -6));
    await assert.rejects(api.readWorld(join(root, 'truncated.gz'), id));
    await assert.rejects(api.readWorld(earthFile, 'foreign'), /Checkpoint identity/);
    process.env.LETOPIS_EXPECT_WORLD_ID = 'foreign';
    await assert.rejects(api.loadPlanets(root), /Active Chronicle world disagrees/);
    delete process.env.LETOPIS_EXPECT_WORLD_ID;
    const mark = async path => {
      const s = await stat(path, { bigint: true });
      return { ino: String(s.ino), size: String(s.size), mtime: String(s.mtimeNs) };
    };
    const generation = randomUUID();
    const stageEarth = earthFile + '.' + generation + '.next';
    const stageMars = marsFile + '.' + generation + '.next';
    const tick = e.tick + 1;
    await api.writeWorld(stageEarth, { ...e, tick });
    await api.writeWorld(stageMars, { ...r, tick });
    const pair = { generation, id, tick, before: await Promise.all([mark(earthFile), mark(marsFile)]),
      after: await Promise.all([mark(stageEarth), mark(stageMars)]) };
    await writeFile(journal, JSON.stringify({ ...pair, id: 'foreign' }));
    await assert.rejects(api.loadPlanets(root), /Invalid or foreign paired/);
    assert.deepEqual(await readFile(earthFile), earthBytes);
    await writeFile(journal, JSON.stringify(pair));
    await rename(stageEarth, earthFile);
    const loaded = await api.loadPlanets(root);
    assert.equal(loaded.earth.s.tick, tick);
    assert.equal(loaded.mars.s.tick, tick);
    assert.ok(loaded.finish);
    await loaded.finish(store);
    await assert.rejects(stat(journal), { code: 'ENOENT' });
    assert.equal((await api.loadPlanets(root)).mars.s.tick, tick);

    await mkdir(join(root, 'archive'));
    await api.savePlanets(root, { ...e, tick, people: [] }, { ...r, tick, people: [] }, () => {});
    const successor = { ...new Simulation(null, 20).serialize(), worldId: id + '-next' };
    await api.stageSuccessor(root, id, successor);
    store.replaceWorld(id, successor.worldId, 'synthetic');
    store.db.close();
    const rollover = await api.loadPlanets(root);
    assert.equal(rollover.earth.s.worldId, successor.worldId);
    assert.equal(rollover.mars, null);
    store = new Store(fileDb);
    await rollover.finish(store);
    store.db.close();
    assert.equal((await api.loadPlanets(root)).earth.s.worldId, successor.worldId);
    console.log('PASS ' + name + ' empty-only init, streaming UTF-8/stock decode, invalid and foreign states, half-published pair replay and rollover replay');
  }

  const owner = join(temp, 'owner.js');
  const lifeline = join(temp, 'fixture-stop.mjs');
  await build({ ...options, entryPoints: { owner: 'src/server/index.ts', mapReader: 'src/server/mapReader.ts' }, outdir: temp, external: ['ws'] });
  await writeFile(lifeline, "process.on('message', message => { if (message === 'graceful-test-stop') process.emit('SIGTERM'); });\n");
  const world = await mkdtemp(join(temp, 'owner-data-'));
  const env = { ...process.env, LETOPIS_DATA: world, LETOPIS_SPEED: '0.01', LETOPIS_PORT: '0', LETOPIS_HOST: '127.0.0.1',
    LETOPIS_INIT_NEW: '1', LETOPIS_SEED: '122' };
  async function boot() {
    child = fork(owner, { env, execArgv: ['--import', pathToFileURL(lifeline).href], silent: true });
    let report = '';
    let stderr = '';
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-2000); });
    const port = await new Promise((accept, reject) => {
      const cancel = () => reject(Error('owner readiness deadline: ' + stderr));
      timeout.addEventListener('abort', cancel, { once: true });
      child.stdout.on('data', b => {
        report = (report + b).slice(-3000);
        const m = report.match(/Letopis listening (\d+)\r?\n/);
        if (m) { timeout.removeEventListener('abort', cancel); accept(m[1]); }
      });
      child.once('exit', code => reject(Error('owner exited ' + code + ': ' + stderr)));
    });
    const response = await fetch('http://127.0.0.1:' + port + '/api/health', { signal: timeout });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function stop() {
    const exit = once(child, 'exit', { signal: timeout });
    child.send('graceful-test-stop');
    assert.deepEqual(await exit, [0, null]);
    child = undefined;
  }
  const before = await boot();
  await stop();
  const saved = JSON.parse(gunzipSync(await readFile(join(world, EARTH))));
  assert.equal(saved.worldId, before.world);
  assert.ok(saved.tick >= 1);
  delete env.LETOPIS_INIT_NEW;
  const after = await boot();
  assert.equal(after.world, before.world);
  await stop();
  console.log('PASS compiled owner /api/health, graceful save callback and reopen without init');
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const done = once(child, 'exit');
    child.kill();
    await done;
  }
  await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
}