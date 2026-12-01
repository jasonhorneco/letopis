import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const temp = await mkdtemp(join(tmpdir(), 'letopis-reader-port-'));
const stopImport = join(temp, 'stop-fixture.mjs');
const deadline = AbortSignal.timeout(25_000);
let child;
let ws;
try {
  await writeFile(stopImport, "process.on('message', m => { if (m === 'stop-fixture') process.emit('SIGTERM'); });\n");
  child = fork(resolve('dist/server.js'), {
    silent: true, execArgv: ['--import', pathToFileURL(stopImport).href],
    env: {
      ...process.env, LETOPIS_DATA: join(temp, 'data'), LETOPIS_PORT: '0',
      LETOPIS_HOST: '127.0.0.1', LETOPIS_INIT_NEW: '1', LETOPIS_SEED: '19', LETOPIS_SPEED: '0.01',
    },
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-4000); });
  const port = await new Promise((accept, reject) => {
    deadline.addEventListener('abort', () => reject(Error('worker readiness timeout: ' + stderr)), { once: true });
    child.once('exit', code => reject(Error('owner exit ' + code + ': ' + stderr)));
    child.stdout.on('data', bytes => {
      stdout = (stdout + bytes).slice(-4000);
      const match = stdout.match(/Letopis listening (\d+)/);
      if (match) accept(Number(match[1]));
    });
  });
  assert.ok(port > 0);
  const origin = 'http://127.0.0.1:' + port;
  const request = async (path, init) => {
    const response = await fetch(origin + path, { signal: deadline, ...init });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  assert.match(await (await fetch(origin, { signal: deadline })).text(), /app\.js\?v=/);
  let health = await request('/api/health');
  while (health.tick === 0) {
    await new Promise(resolveTick => setTimeout(resolveTick, 30));
    health = await request('/api/health');
  }
  assert.ok(health.ok && health.world && Number.isInteger(health.tick));
  const frame = await request('/api/map-frame');
  assert.ok(frame.world && frame.snap.peopleDeferred);
  assert.equal(frame.snap.time.tick, health.tick);
  assert.deepEqual(frame.snap.people, []);
  const snapshot = await request('/api/snapshot');
  assert.ok(snapshot.people.length > 0 && snapshot.people.every(row => row.length === 9));
  assert.equal(snapshot.population, health.population);
  assert.ok(Array.isArray((await request('/api/stats?span=500')).rows));
  assert.ok(Array.isArray((await request('/api/stats?from=-12000')).rows));
  assert.ok(Array.isArray(await request('/api/heroes')));
  assert.ok(Array.isArray(await request('/api/famous')));
  assert.deepEqual((await request('/api/secrets')).found, []);
  const found = await request('/api/secret/7', { method: 'POST', headers: { origin } });
  assert.equal(found.first, true);
  assert.equal((await request('/api/secrets')).found[0].k, 7);
  assert.ok(Array.isArray(await request('/api/chronicle')));
  const recap = await request('/api/since?after=1&recap=1&world=' + encodeURIComponent(health.world));
  assert.equal(recap.world, health.world);
  assert.ok(Array.isArray(recap.events) && typeof recap.truncated === 'boolean');
  const foreign = await fetch(origin + '/api/since?after=1&recap=1&world=foreign', { signal: deadline });
  assert.equal(foreign.status, 409);
  const denied = await fetch(origin + '/api/secret/8', { method: 'POST',
    headers: { origin: 'https://fixture.invalid' }, signal: deadline });
  assert.equal(denied.status, 403);
  ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', { origin });
  const [message] = await once(ws, 'message', { signal: deadline });
  assert.deepEqual(JSON.parse(message).people, snapshot.people);
  ws.close();
  const exit = once(child, 'exit', { signal: deadline });
  child.send('stop-fixture');
  assert.deepEqual(await exit, [0, null]);
  child = undefined;
  console.log('PASS built viewer and owner/worker health, map, transferred resident rows, WebSocket, cached/range stats, Heroes, Famous, Secrets acknowledgment, proxied Chronicle/recap and clean shutdown');
} finally {
  ws?.terminate();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
}