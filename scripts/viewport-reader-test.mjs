// Port the archived bounded-resident-viewport cases to the actual released worker protocol.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { Worker } from 'node:worker_threads';
import WebSocket from 'ws';

const map = '2,1';
const view = { key: map, x0: 100, y0: 200, w: 50, h: 50, map: [2, 1] };
const region = { left: 1, top: 2, right: 8, bottom: 9 };
const crowd = Array.from({ length: 15001 }, (_, i) => i === 15000
  ? [15001, 1200, 2120, 0, 1, 20, 0, 0, 0]
  : [i + 1, 1050, 2070, 0, Math.floor(i / 300) + 1, 20, 0, Number(i === 299), i === 298 ? 7 : 0]);
const deadline = AbortSignal.timeout(15000);
const worker = new Worker(new URL('../dist/mapReader.js', import.meta.url), {
  workerData: { port: 0, socketPath: 'unused-fixture-owner' },
  env: { ...process.env, LETOPIS_HOST: '127.0.0.1' },
});
const sockets = [];
const receive = async ws => JSON.parse((await once(ws, 'message', { signal: deadline }))[0]);
function publish(rows) {
  const packed = rows instanceof Float64Array ? rows : new Float64Array(rows.flat());
  worker.postMessage({ earth: { id: 'fixture', rows: packed,
    maps: [{ view, snap: { t: 'snapshot', population: packed.length / 9, people: [] },
      delta: { t: 'tick', people: [] } }] }, mars: null, grew: null }, [packed.buffer]);
  assert.equal(packed.byteLength, 0, 'payload was transferred');
}
try {
  const listening = once(worker, 'message', { signal: deadline });
  publish(crowd);
  const [port] = await listening;
  function open(search) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws?map=' + map + search);
    sockets.push(ws);
    return ws;
  }
  const overview = open('&overview=1');
  const first = await receive(overview);
  assert.equal(first.peopleDeferred, true);
  assert.deepEqual(first.people, []);
  const legacy = open('');
  assert.equal((await receive(legacy)).people.length, crowd.length);
  legacy.close();

  async function request(revision, viewport) {
    const result = receive(overview);
    overview.send(JSON.stringify({ t: 'viewport', revision, region: viewport }));
    const reply = await result;
    assert.equal(reply.revision, revision);
    return reply.people;
  }
  const busy = await request(1, region);
  assert.equal(busy.length, 1024);
  assert.equal(new Set(busy.map(row => row[4])).size, 50);
  assert.equal(new Set(busy.map(row => row[0])).size, 1024);
  assert.equal(busy[0][0], 300);
  assert.equal(busy[50][0], 299);
  const update = receive(overview);
  publish([...crowd].reverse());
  assert.deepEqual((await update).people, busy);
  const focused = await request(2, { ...region, focus: 15001 });
  assert.equal(focused.length, 1024);
  assert.equal(focused.filter(row => row[0] === 15001).length, 1);
  assert.deepEqual(focused[0].slice(0, 3), [15001, 200, 120]);
  assert.deepEqual(await request(3, { focus: 15001 }), [focused[0]]);
  assert.deepEqual(await request(4, { focus: 99999 }), []);
  assert.deepEqual(await request(5, null), []);
  console.log('PASS 2.9 worker packet cap, deterministic spread and priority, off-rectangle map-local focus, overview and legacy full population');

  // Use a real TCP upgrade so the test can see a non-final fragment before sending the next tick.
  // A paused, uncompressed socket keeps the old full snapshot in flight.
  const packedCrowd = () => {
    const pack = new Float64Array(220000 * 9);
    for (let i = 0; i < 220000; i++) pack.set([i + 1, 1050, 2070, 0, 1, 31, 0, 0, 0], i * 9);
    return pack;
  };
  const largeOverview = receive(overview);
  const committedLarge = once(worker, 'message', { signal: deadline });
  publish(packedCrowd());
  assert.deepEqual((await largeOverview).people, []);
  await committedLarge;

  const stream = createConnection({ host: '127.0.0.1', port });
  let pending = Buffer.alloc(0);
  let upgraded = false, partial = false, finished = false;
  let payloadRemaining = 0;
  let cut;
  const writable = once(stream, 'connect', { signal: deadline });
  const closed = new Promise((accept, reject) => {
    deadline.addEventListener('abort', () => reject(Error('legacy socket did not terminate')), { once: true });
    stream.once('close', accept);
    stream.on('error', error => { if (error.code !== 'ECONNRESET') reject(error); });
  });
  try {
    stream.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      if (!upgraded) {
        const end = pending.indexOf('\r\n\r\n');
        if (end === -1) return;
        assert.match(pending.subarray(0, end).toString(), /^HTTP\/1\.1 101 /);
        pending = pending.subarray(end + 4);
        upgraded = true;
      }
      while (pending.length) {
        if (payloadRemaining) {
          const available = Math.min(payloadRemaining, pending.length);
          payloadRemaining -= available;
          pending = pending.subarray(available);
          continue;
        }
        if (pending.length < 2) return;
        const length = pending[1] & 127;
        const header = length === 126 ? 4 : length === 127 ? 10 : 2;
        if (pending.length < header) return;
        payloadRemaining = length === 126 ? pending.readUInt16BE(2)
          : length === 127 ? Number(pending.readBigUInt64BE(2)) : length;
        const frame = pending[0];
        pending = pending.subarray(header);
        if ((frame & 15) > 2) continue;
        if (frame & 128) finished = true;
        if (partial) continue;
        assert.equal(frame & 15, 1);
        assert.equal(frame & 128, 0, 'old snapshot must still be fragmented');
        partial = true;
        stream.pause();
        cut = receive(overview);
        const ack = once(worker, 'message', { signal: deadline });
        publish(packedCrowd());
        void ack.then(() => stream.resume());
      }
    });
    await writable;
    stream.write('GET /ws?map=2%2C1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\n' +
      'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    await closed;
    assert.ok(partial && cut);
    assert.equal(finished, false, 'old legacy snapshot never completed');
    assert.deepEqual((await cut).people, []);
    console.log('PASS later overview tick stays empty and the worker terminates an old socket mid-legacy-stream');
  } finally {
    stream.destroy();
  }
} finally {
  for (const ws of sockets) ws.terminate();
  await worker.terminate();
}