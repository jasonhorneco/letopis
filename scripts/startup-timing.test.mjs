// The built server, real gzip/SQLite and a test-only delayed first read.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';

const root = await mkdtemp(join(tmpdir(), 'letopis-startup-'));
const fixture = join(root, 'fixture.mjs');
const data = join(root, 'data');
const worldFile = join(data, 'world.json.gz');
const deadline = AbortSignal.timeout(30000);
const sleep = ms => new Promise(done => setTimeout(done, ms));
let child;
try {
  await writeFile(fixture, `
    import fs from 'node:fs';
    import { basename } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    process.on('message', msg => { if (msg === 'stop-fixture') process.emit('SIGTERM'); });
    if (process.env.FIXTURE_SLOW_READ === '1') {
      const original = fs.createReadStream;
      fs.createReadStream = (file, options) => {
        if (basename(file) !== 'world.json.gz') return original(file, options);
        let delayed = false;
        const read = (fd, buffer, offset, length, position, callback) => {
          const resume = () => fs.read(fd, buffer, offset, length, position, callback);
          if (delayed) resume();
          else { delayed = true; setTimeout(resume, 1200); }
        };
        return original(file, { ...options, fs: { open: fs.open, close: fs.close, read } });
      };
      syncBuiltinESMExports();
    }
  `);
  function start(extra) {
    const env = { ...process.env, LETOPIS_DATA: data, LETOPIS_PORT: '0', LETOPIS_HOST: '127.0.0.1',
      LETOPIS_SEED: '42', LETOPIS_SPEED: '0.01', LETOPIS_INIT_NEW: '', LETOPIS_EXPECT_WORLD_ID: '',
      LETOPIS_RECOVER_SNAPSHOT: '', LETOPIS_STARTUP_TIMING: '0', ...extra };
    child = fork(resolve('dist/server.js'), { env, silent: true, execArgv: ['--import', pathToFileURL(fixture).href] });
    const ready = { rows: [], stdout: '', stderr: '' };
    const exit = once(child, 'exit', { signal: deadline });
    let offset = 0;
    child.stdout.on('data', chunk => {
      ready.stdout += chunk;
      const lines = ready.stdout.slice(offset).split('\n');
      lines.pop();
      for (const line of lines) {
        offset += line.length + 1;
        if (line.startsWith('LETOPIS_STARTUP ')) ready.rows.push(JSON.parse(line.slice('LETOPIS_STARTUP '.length)));
      }
    });
    child.stderr.on('data', chunk => { ready.stderr += chunk; });
    return { ready, exit };
  }
  async function until(condition, run) {
    while (!condition() && !deadline.aborted && child.exitCode === null) await sleep(25);
    assert.ok(condition(), run.ready.stderr || 'readiness deadline elapsed');
  }
  async function health(run) {
    const pick = () => run.ready.stdout.match(/Letopis listening (\d+)/);
    await until(pick, run);
    const response = await fetch('http://127.0.0.1:' + pick()[1] + '/api/health', { signal: deadline });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function stop(run) {
    child.send('stop-fixture');
    assert.deepEqual(await run.exit, [0, null]);
    child = undefined;
  }
  const seed = start({ LETOPIS_INIT_NEW: '1' });
  const initial = await health(seed);
  await stop(seed);
  assert.deepEqual(seed.ready.rows, [], 'default-off production entry emitted no diagnostic rows');
  const before = JSON.parse(gunzipSync(await readFile(worldFile)));
  assert.equal(before.worldId, initial.world);
  console.log('PASS default-off executable initializes an explicitly empty synthetic directory');

  const cold = start({ LETOPIS_EXPECT_WORLD_ID: initial.world, LETOPIS_STARTUP_TIMING: '1' });
  const resumed = await health(cold);
  assert.equal(resumed.world, initial.world);
  await stop(cold);
  const coldReady = cold.ready.rows.at(-1);
  assert.equal(coldReady.state, 'ready');
  const phases = cold.ready.rows.map(row => row.phase);
  assert.deepEqual(phases, ['boot', 'chronicle_identity', 'checkpoint_decode', 'checkpoint_validate',
    'checkpoint_validated', 'construct_simulation', 'chronicle_open', 'chronicle_register', 'world_loaded',
    'owner_socket_wait', 'owner_socket_ready', 'first_frame_build', 'first_frame_publish', 'first_frame_listening']);
  console.log('PASS cold-process resume phases ' + JSON.stringify(cold.ready.rows));

  const slow = start({ LETOPIS_EXPECT_WORLD_ID: initial.world, LETOPIS_STARTUP_TIMING: '1', FIXTURE_SLOW_READ: '1' });
  await until(() => slow.ready.rows.some(row => row.phase === 'checkpoint_decode'), slow);
  await sleep(300);
  assert.equal(slow.ready.rows.at(-1).state, 'starting');
  assert.doesNotMatch(slow.ready.stdout, /Letopis listening|Resumed world/);
  assert.equal((await health(slow)).world, initial.world);
  await stop(slow);
  const pipeline = slow.ready.rows.find(row => row.phase === 'checkpoint_validate');
  assert.ok(pipeline.pipelineMs >= 1100 && pipeline.compressedEndMs >= 1100 && pipeline.parserEndMs >= 1100);
  assert.ok(pipeline.inflatedEndMs >= 1100 && pipeline.compressedBytes > 0);
  assert.equal(slow.ready.rows.at(-1).state, 'ready');
  console.log('PASS delayed read shows starting until the first frame listens ' + JSON.stringify(slow.ready.rows));

  const valid = await readFile(worldFile);
  const corrupt = valid.subarray(0, valid.length - 7);
  await writeFile(worldFile, corrupt);
  const beforeFiles = (await readdir(data)).sort();
  const bad = start({ LETOPIS_INIT_NEW: '1', LETOPIS_STARTUP_TIMING: '1' });
  assert.deepEqual(await bad.exit, [1, null]);
  child = undefined;
  assert.equal(bad.ready.rows.at(-1).state, 'failed');
  assert.equal(bad.ready.rows.at(-1).phase, 'checkpoint_decode');
  assert.doesNotMatch(bad.ready.stdout, /Letopis listening|Created world|Resumed world/);
  assert.ok(!bad.ready.rows.some(r => r.state === 'ready'));
  assert.deepEqual(await readFile(worldFile), corrupt);
  const db = new DatabaseSync(join(data, 'letopis.db'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT id FROM worlds WHERE ended IS NULL').all().map(r => r.id), [initial.world]);
  } finally {
    db.close();
  }
  for (const name of beforeFiles) assert.ok((await readdir(data)).includes(name), name);
  assert.deepEqual(await readdir(join(data, 'archive')), []);
  console.log('PASS corrupt checkpoint exits 1 before listen, preserves the checkpoint and Chronicle, and refuses fresh-world fallback');

  const day = '2099-01-01';
  await writeFile(join(data, 'snapshots', day + '.json.gz'), valid);
  const repair = start({ LETOPIS_RECOVER_SNAPSHOT: day, LETOPIS_EXPECT_WORLD_ID: initial.world, LETOPIS_STARTUP_TIMING: '1' });
  assert.equal((await health(repair)).world, initial.world);
  await stop(repair);
  assert.equal(repair.ready.rows.filter(row => row.phase === 'checkpoint_decode').length, 2);
  const recovery = repair.ready.rows.findIndex(row => row.phase === 'chronicle_recovery');
  const register = repair.ready.rows.findIndex(row => row.phase === 'chronicle_register');
  assert.ok(recovery >= 0 && register > recovery && repair.ready.rows.at(-1).state === 'ready');
  assert.deepEqual(await readFile(join(data, 'archive', 'before-recovery-world.json.gz')), corrupt);
  console.log('PASS explicitly requested dated recovery keeps the same Chronicle and records recovery before readiness ' +
    JSON.stringify({ recoveryMs: Math.round((repair.ready.rows[register].elapsedMs - repair.ready.rows[recovery].elapsedMs) * 10) / 10,
      readyMs: repair.ready.rows.at(-1).elapsedMs }));
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
}