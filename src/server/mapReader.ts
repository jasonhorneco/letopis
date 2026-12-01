import http from 'node:http';
import { openStatsReader } from './stats-query.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { legacyRows } from './legacyRows';
import { parentPort, workerData } from 'node:worker_threads';
import { WebSocket, WebSocketServer } from 'ws';
import type { PublishedFrame, PlanetFrame, SecretUpdate } from './mapFrame';
import { inside, type PeopleRegion, type View } from './views';
import { PEOPLE_PER_BAND, type Discovery, type PersonRow } from '../shared/types';
import { json, staticFile } from './mapHttp';

const port = parentPort!;
let frame: PublishedFrame;
let readHistoricalStats: ReturnType<typeof openStatsReader> | undefined;
const warming = new Set<() => void>();

function planet(red: boolean) { return red ? frame.mars : frame.earth; }
function mapOf(p: PlanetFrame, key: string | null) {
  const [gx, gy] = (key ?? '').split(',').map(Number);
  return p.maps.find(m => m.view.key === `${gx},${gy}`) ?? p.maps.find(m => m.view.key === '0,0') ?? p.maps[0];
}

// "undefined" requests the original complete rows. Null explicitly requests the overview.
function people(rows: Float64Array, view: View, region?: PeopleRegion | null): PersonRow[] {
  if (region === null) return [];
  const result: PersonRow[] = [];
  const row = (i: number) => {
    const a = Array.from(rows.subarray(i, i + 9)) as PersonRow;
    a[1] -= view.x0 * 10; a[2] -= view.y0 * 10;
    return a;
  };
  type Pick = { offset: number; rank: number };
  const groups = new Map<number, Pick[]>();
  let focus: PersonRow | undefined;
  for (let i = 0; i < rows.length; i += 9) {
    const x = rows[i+1] / 10, y = rows[i+2] / 10;
    if (view.map && !inside(view, x, y)) continue;
    if (!region) { result.push(row(i)); continue; }
    const id = rows[i];
    if (region.focus === id) { focus = row(i); continue; }
    if (!('left' in region) || x-view.x0 < region.left || x-view.x0 > region.right ||
        y-view.y0 < region.top || y-view.y0 > region.bottom) continue;
    const band = rows[i+4];
    let group = groups.get(band);
    if (!group) groups.set(band, group = []);
    const mixed = Math.imul(id ^ (id >>> 16), 0x45d9f3b);
    const rank = ((mixed ^ (mixed >>> 16)) >>> 0) - (rows[i+7] ? 2 : rows[i+8] ? 1 : 0) * 2 ** 32;
    const last = group[group.length-1];
    if (group.length === PEOPLE_PER_BAND && (rank > last.rank || (rank === last.rank && id >= rows[last.offset]))) continue;
    group.push({ offset: i, rank });
    group.sort((a,b) => a.rank - b.rank || rows[a.offset] - rows[b.offset]);
    if (group.length > PEOPLE_PER_BAND) group.pop();
  }
  if (focus) result.push(focus);
  const samples = [...groups].sort(([a],[b]) => a-b);
  for (let j = 0; j < PEOPLE_PER_BAND; j++) for (const [band, group] of samples) {
    if (result.length === 1024) return result;
    if (group[j] && !(focus?.[4] === band && j === PEOPLE_PER_BAND-1)) result.push(row(group[j].offset));
  }
  return result;
}

// Browser cross-origin writes and upgrades are checked at the public boundary,
// before private forwarding discards ingress headers. Native clients may omit Origin.
function sameOrigin(req: http.IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') return false;
  if (site === 'same-origin') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) &&
      (url.host === req.headers.host || url.origin === process.env.LETOPIS_PUBLIC_ORIGIN);
  } catch { return false; }
}

let exportsInFlight = 0;
const exportLimit = 2;
async function fullHttp(req: http.IncomingMessage, res: http.ServerResponse, p: PlanetFrame, m: PlanetFrame['maps'][number]) {
  if (exportsInFlight >= exportLimit) return json(res, { error: 'busy' }, 503);
  exportsInFlight++;
  try {
    const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      ...(gzip ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}) });
    res.setTimeout(30000, () => res.destroy());
    const stream = Readable.from(legacyRows(m.snap, p.rows, m.view));
    if (gzip) await pipeline(stream, createGzip({ level: 4 }), res);
    else await pipeline(stream, res);
  } catch { res.destroy(); } finally { res.setTimeout(0); exportsInFlight--; }
}

const owner = new http.Agent({ keepAlive: true, maxSockets: 16 });
let waiting = 0;
function ownerRequest(req: http.IncomingMessage, res: http.ServerResponse, world: string) {
  if (waiting >= 128) return json(res, { error: 'busy' }, 503);
  waiting++;
  // Original APIs retain the sole simulation/SQLite owner. Pin any queued
  // mutation to the world in which the viewer issued it.
  const upstream = http.request({ socketPath: workerData.socketPath, path: req.url, method: req.method,
    agent: owner, headers: { 'accept-encoding': req.headers['accept-encoding'] ?? '', 'x-letopis-world': world } }, incoming => {
    res.writeHead(incoming.statusCode ?? 500, incoming.headers);
    incoming.on('error', () => res.destroy());
    incoming.pipe(res);
  });
  res.once('close', () => { waiting--; upstream.destroy(); });
  upstream.on('error', () => { if (!res.headersSent && !res.destroyed) json(res, { error: 'unavailable' }, 503); });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'POST' && !sameOrigin(req)) return json(res, { error: 'forbidden' }, 403);
    if (u.pathname === '/mars') { res.writeHead(308, { location: 'mars/' + u.search }); return res.end(); }
    const red = u.pathname === '/mars' || u.pathname.startsWith('/mars/');
    const path = red ? u.pathname.slice(5) || '/' : u.pathname;
    if (!path.startsWith('/api/')) return staticFile(path, req, res);
    if (path === '/api/planets') return json(res, { mars: !!frame.mars, marsPeople: frame.mars?.maps[0].snap.population ?? 0 });
    const p = planet(red);
    if (!p) return json(res, { error: 'Марс още е пуст' }, 404);
    const m = mapOf(p, u.searchParams.get('map'));
    if (path === '/api/health') return json(res, { ok: true, world: p.id, year: m.snap.time.year, population: m.snap.population, tick: m.snap.time.tick });
    if (path === '/api/discoveries') {
      if (p.discoveries) return json(res, p.discoveries);
      if (warming.size >= 128) return json(res, { error: 'busy' }, 503);
      const send = () => json(res, p.discoveries);
      warming.add(send);
      res.once('close', () => warming.delete(send));
      return;
    }
    if (req.method === 'GET') {
      if (path === '/api/heroes') return json(res, p.heroes);
      if (path === '/api/famous') return json(res, p.famous);
      if (path === '/api/secrets') return json(res, p.secrets);
      if (path === '/api/stats') {
        if (u.search === '?span=500') return json(res, p.stats[500]);
        if (u.search === '?span=1000') return json(res, p.stats[1000]);
        readHistoricalStats ??= openStatsReader(workerData.statsFile);
        return json(res, readHistoricalStats(p.id, u.searchParams));
      }
    }
    if (path === '/api/world') return json(res, m.world);
    if (path === '/api/map-frame') return json(res, { world: m.world, snap: { ...m.snap, peopleDeferred: true }, recent: p.recent });
    if (path === '/api/snapshot' && u.searchParams.get('overview') !== '1' && m.snap.population >= 25000)
      return void fullHttp(req, res, p, m);
    if (path === '/api/snapshot') return json(res, u.searchParams.get('overview') === '1' ? { ...m.snap, peopleDeferred: true } :
      { ...m.snap, people: people(p.rows, m.view) });
    ownerRequest(req, res, p.id);
  } catch { if (!res.headersSent) json(res, { error: 'unavailable' }, 503); else res.destroy(); }
});

interface Viewer { streaming?: boolean; red: boolean; map: string | null; overview: boolean; region: PeopleRegion | null; revision: number; timer?: NodeJS.Timeout }
const viewers = new Map<WebSocket, Viewer>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: { threshold: 4096, zlibDeflateOptions: { level: 3 } } });
function parseRegion(m: unknown): PeopleRegion | null | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const { left, top, right, bottom, focus } = m as { left?: unknown; top?: unknown; right?: unknown; bottom?: unknown; focus?: unknown };
  const focused = typeof focus === 'number' && Number.isSafeInteger(focus) && focus > 0 ? focus : undefined;
  if (left === undefined && top === undefined && right === undefined && bottom === undefined && focused !== undefined) return { focus: focused };
  if (typeof left !== 'number' || typeof top !== 'number' || typeof right !== 'number' || typeof bottom !== 'number') return undefined;
  if (![left, top, right, bottom].every((n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000) || right < left || bottom < top) return undefined;
  return { left, top, right, bottom, ...(focused !== undefined ? { focus: focused } : {}) };
}
async function sendFull(ws: WebSocket, viewer: Viewer, message: object, p: PlanetFrame, view: View) {
  if (viewer.streaming || exportsInFlight >= exportLimit) { ws.close(1013, 'Retry'); return; }
  viewer.streaming = true;
  exportsInFlight++;
  const deadline = setTimeout(() => ws.terminate(), 60000);
  try {
    for await (const chunk of legacyRows(message, p.rows, view)) {
      if (ws.readyState !== WebSocket.OPEN) return;
      await new Promise<void>((resolve, reject) =>
        ws.send(chunk, { binary: false, fin: chunk === ']}', compress: true }, e => e ? reject(e) : resolve()));
    }
  } catch { ws.terminate(); } finally {
    clearTimeout(deadline);
    exportsInFlight--;
    viewer.streaming = false;
  }
}

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url ?? '/', 'http://x');
  if (u.pathname !== '/ws' && u.pathname !== '/mars/ws') return socket.destroy();
  if (!sameOrigin(req) || (u.pathname === '/mars/ws' && !frame.mars)) { socket.destroy(); return; }
  const red = u.pathname === '/mars/ws';
  wss.handleUpgrade(req, socket, head, ws => {
    const v: Viewer = { red, map: u.searchParams.get('map'), overview: u.searchParams.get('overview') === '1', region: null, revision: 0 };
    const p = planet(red)!, m = mapOf(p, v.map);
    if (u.searchParams.has('world') && (u.searchParams.get('world') !== p.id ||
        u.searchParams.get('terrain') !== JSON.stringify(m.world.grid?.open ?? []))) {
      ws.send('{"t":"newworld"}'); ws.close(); return;
    }
    viewers.set(ws,v);
    if (!v.overview && m.snap.population >= 25000) void sendFull(ws, v, m.snap, p, m.view);
    else ws.send(JSON.stringify(v.overview ? { ...m.snap, peopleDeferred: true } : { ...m.snap, people: people(p.rows, m.view) }));
    if (v.overview) ws.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message?.t !== 'viewport' || !Number.isSafeInteger(message.revision) || message.revision <= v.revision) return;
      const region = message.region === null ? null : parseRegion(message.region);
      if (region === undefined) return;
      v.revision = message.revision; v.region = region;
      clearTimeout(v.timer);
      v.timer = setTimeout(() => {
        const p = planet(v.red);
        if (ws.bufferedAmount > 8 * 1024 * 1024) { ws.terminate(); return; }
        if (p && ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ t: 'people', revision: v.revision, people: people(p.rows, mapOf(p,v.map).view, v.region) }));
      }, 120);
    });
    const remove = () => { clearTimeout(v.timer); viewers.delete(ws); };
    ws.on('close', remove); ws.on('error', remove);
  });
});

port.on('message', (next: PublishedFrame | SecretUpdate | { discoveryInit: true; earth: Discovery[]; mars: Discovery[] | null }) => {
  // Messages from the sole owner arrive in order, before its next frame.
  if ('secretUpdate' in next) {
    const { red, world, found } = next.secretUpdate;
    const current = planet(red);
    if (current?.id === world) current.secrets = { found };
    port.postMessage('secret committed');
    return;
  }
  if ('discoveryInit' in next) {
    frame.earth.discoveries = next.earth;
    if (frame.mars && next.mars) frame.mars.discoveries = next.mars;
    for (const send of warming) send();
    warming.clear();
    return;
  }
  const previous = frame;
  frame = next; // One assignment publishes both planets and all their maps.
  if (!previous) {
    server.listen(workerData.port, process.env.LETOPIS_HOST, () => {
      const address = server.address();
      port.postMessage(typeof address === 'object' && address ? address.port : workerData.port);
    });
    return;
  }
  for (const [ws,v] of viewers) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (v.streaming || ws.bufferedAmount > 8 * 1024 * 1024) { ws.terminate(); continue; }
    clearTimeout(v.timer);
    if (previous.earth.id !== frame.earth.id) { ws.send('{"t":"newworld"}'); continue; }
    if (!v.red && frame.grew) { ws.send(JSON.stringify({ t: 'grew', ...frame.grew })); continue; }
    const p = planet(v.red);
    if (!p) continue;
    const m = mapOf(p,v.map);
    if (!v.overview && m.snap.population >= 25000) { void sendFull(ws, v, m.delta, p, m.view); continue; }
    ws.send(JSON.stringify({ ...m.delta, people: people(p.rows,m.view,v.overview ? v.region : undefined),
      peopleRevision: v.overview ? v.revision : undefined }));
  }
  port.postMessage('committed');
});
