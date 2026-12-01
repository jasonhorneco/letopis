import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { createGzip, gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { Simulation } from './sim/sim';
import { Store } from './db';
import { EARTH, MARS, copyWorldFile, loadPlanets, publishSuccessor, savePlanets, stageSuccessor, writeWorld } from './worldSave';
import { Moving, View, movingOf, snapshotFor, tickFor, viewFor, worldInfoFor } from './views';
import { minimap } from './minimap';
import { Discovery, SnapshotMessage, TickMessage, WorldInfo, b64encode, formatYear } from '../shared/types';
import { TECHS } from './sim/tech';
import { BIO_BG } from '../shared/bio/bg';
import { BIO_EN } from '../shared/bio/en';
import { BIO_DE } from '../shared/bio/de';

const PORT = Number(process.env.LETOPIS_PORT ?? 2222);
const DATA = path.resolve(process.env.LETOPIS_DATA ?? '/data');
// set by the image build: 'dev' for the test image, empty for the real one
const CHANNEL = (process.env.LETOPIS_CHANNEL ?? '').trim();
const SPEED = Math.max(0.01, Number(process.env.LETOPIS_SPEED ?? 1)); // only for testing: 100 = 100x faster
const SAVE_EVERY_MS = 2 * 60 * 1000;
const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, 'public');

const SNAP_DIR = path.join(DATA, 'snapshots');
const STATE_FILE = path.join(DATA, EARTH);
const MARS_FILE = path.join(DATA, MARS);

function log(...a: unknown[]) {
  console.log(new Date().toISOString(), ...a);
}

/** the snapshots of the world, the newest first: "2026-11-23.json.gz" (Mars beside it as "...-mars.json.gz") */
function snapshots(_kind: string): string[] {
  return readdirSync(SNAP_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(f)).sort().reverse();
}

/** once a day a copy of the world (a few MB, never the database); the last 7 days, 4 weeks and 12 months stay */
async function snapshotDay() {
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(SNAP_DIR, `${day}.json.gz`);
  if (existsSync(file) || !existsSync(STATE_FILE)) return;
  if (mars) await copyWorldFile(MARS_FILE, path.join(SNAP_DIR, day + '-mars.json.gz'));
  await copyWorldFile(STATE_FILE, file);
  const all = snapshots('');
  const keep = new Set(all.slice(0, 7));
  const week = (f: string) => { const d = new Date(f.slice(0, 10)); return Math.floor((d.getTime() / 86400000 + 3) / 7); };
  const weeks = new Set<number>(), months = new Set<string>();
  for (const f of all) {
    if (weeks.size < 4 && !weeks.has(week(f))) { weeks.add(week(f)); keep.add(f); }
    if (months.size < 12 && !months.has(f.slice(0, 7))) { months.add(f.slice(0, 7)); keep.add(f); }
  }
  for (const f of all) if (!keep.has(f)) {
    unlinkSync(path.join(SNAP_DIR, f));
    const mf = path.join(SNAP_DIR, f.replace('.json.gz', '-mars.json.gz'));
    if (existsSync(mf)) unlinkSync(mf);
  }
  log(`Снимка на света: ${day} (пазят се ${keep.size})`);
}

async function boot() {
  // Validate both planets and their Chronicle identity before Store runs its migrations.
  const loaded = await loadPlanets(DATA);
  mkdirSync(path.join(DATA, 'archive'), { recursive: true });
  mkdirSync(SNAP_DIR, { recursive: true });
  if (loaded.fresh) await writeWorld(STATE_FILE, loaded.earth.use().serialize());
  const store = new Store(path.join(DATA, 'letopis.db'));
  await loaded.finish?.(store);
  store.startWorld(loaded.earth.s.worldId);
  log(loaded.fresh ? 'Created world' : 'Resumed world', loaded.earth.s.worldId,
    'tick', loaded.earth.s.tick, 'population', loaded.earth.s.people.length);
  return { sim: loaded.earth, mars: loaded.mars, store };
}

let { sim, mars, store } = await boot();
/** the world as each view sees it, made once and kept until the world grows */
const infos = new Map<Simulation, Map<string, WorldInfo>>();
function infoFor(sm: Simulation, v: View): WorldInfo {
  let m = infos.get(sm);
  if (!m) infos.set(sm, (m = new Map()));
  let info = m.get(v.key);
  if (!info) m.set(v.key, (info = worldInfoFor(sm.use(), v)));
  return info;
}

function bindLookup() {
  sim.lookupDead = (id) => store.getDead(sim.s.worldId, id);
  if (mars) { const m = mars; m.lookupDead = (id) => store.getDead(m.s.worldId, id); }
}
bindLookup();

// Simulation.serialize() returns live state. All mutations finish in order with the
// streaming checkpoint. Read-only requests can run while gzip waits for I/O.
let tail: Promise<void> = Promise.resolve();
function exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
  const result = tail.then(operation);
  tail = result.then(() => {}, () => {});
  return result;
}
let dirty = false;
async function save() {
  if (!dirty) return;
  const earth = sim.use().serialize();
  const red = mars?.use().serialize() ?? null;
  sim.use();
  await savePlanets(DATA, earth, red, () => { if (red) store.startWorld(red.worldId); });
  dirty = false;
  log('Saved world', earth.worldId, 'tick', earth.tick);
}

function flush(sm: Simulation = sim) {
  store.addEvents(sm.s.worldId, sm.events);
  store.addDead(sm.s.worldId, sm.deadQueue);
  sm.deadQueue = [];
  store.addGoneBands(sm.s.worldId, sm.goneQueue);
  sm.goneQueue = [];
}

function addStat(sm: Simulation) {
  store.addStat(sm.s.worldId, {
    tick: sm.s.tick, year: Math.floor(sm.year), population: sm.s.people.length, bands: sm.s.bands.length,
    era: sm.s.era, techs: sm.s.discovered.length, villages: sm.s.bands.filter((b) => b.settled).length,
    born: sm.s.totalBorn, died: sm.s.totalDied, kingdoms: sm.s.kingdoms?.length ?? 0, disaster: sm.s.disasterDead ?? 0,
  });
}

/** ships between the worlds: the first one to Mars makes the second world */
function carry() {
  for (const v of sim.outbox) {
    if (!mars) {
      mars = Simulation.newMars(sim);
      bindLookup();
      log('Първият кораб кацна на Марс');
    }
    mars.use().receive(v);
  }
  sim.outbox = [];
  if (mars) {
    sim.use();
    for (const v of mars.outbox) sim.receive(v);
    mars.outbox = [];
  }
  sim.use();
}

// ---------- the endless loop ----------

const CHRONICLE_YEARS = 100;
let lastSave = Date.now();
let pendingEvents: TickMessage['events'] = [];
let marsPending: TickMessage['events'] = [];

let timer: ReturnType<typeof setTimeout> | undefined;
let stopping = false;

function fatal(error: unknown): never {
  console.error('Letopis stopped:', error);
  process.exit(1);
}

function schedule(operation: () => Promise<void>, delay: number) {
  if (!stopping) timer = setTimeout(() => { void exclusive(operation).catch(fatal); }, delay);
}

async function tick() {
  if (stopping) return;
  dirty = true;
  const hadMars = !!mars;
  const started = Date.now();
  try {
    sim.use().step();
    if (mars) mars.use().step();
    carry();
    // a ship opened a new map: every viewer loads the world again
    if (sim.grew) {
      infos.delete(sim);
      const msg = JSON.stringify({ t: 'grew', ...sim.grew });
      for (const ws of clients.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
      sim.grew = null;
    }
    pendingEvents = sim.events;
    flush();
    sim.events = [];
    if (mars) {
      marsPending = mars.events;
      flush(mars);
      mars.events = [];
    }
    // a short chronicle: the last 100 years, plus the great discoveries and moments for ever
    if (sim.s.tick % 12 === 6) {
      store.prune(sim.s.worldId, Math.floor(sim.year) - CHRONICLE_YEARS);
      if (mars) store.prune(mars.s.worldId, Math.floor(mars.year) - CHRONICLE_YEARS);
    }
    if (sim.s.tick % 12 === 0) {
      addStat(sim);
      if (mars) addStat(mars);
    }
    broadcast(sim.use(), clients, pendingEvents);
    pendingEvents = [];
    if (mars) { broadcast(mars.use(), marsClients, marsPending); marsPending = []; sim.use(); }
    cleanDb();
  } catch (error) {
    fatal(error);
  }
  if (allExtinct()) {
    await save();
    schedule(restartWorld, 60_000);
    return;
  }
  if ((!hadMars && mars) || Date.now() - lastSave > SAVE_EVERY_MS) {
    await save();
    lastSave = Date.now();
    await snapshotDay();
  }
  schedule(tick, Math.max(5, sim.tickMs(SPEED) - (Date.now() - started)));
}

// the database: the dead of old worlds and the plain dead of long ago go, a few thousand rows a tick
let deadCursor = 0, cleanedOnce = false, lastCompact = Date.now();
function cleanDb() {
  const worlds = [sim.s.worldId, `${sim.s.worldId}-mars`];
  if (mars) worlds.push(mars.s.worldId);
  const keep = [...(sim.s.kingIds ?? []), ...(sim.s.famous ?? []).map((f) => f.id)];
  deadCursor = store.pruneDeadStep(worlds, sim.s.worldId, sim.s.tick - 150 * 12, keep, deadCursor);
  if (deadCursor === 0 && !cleanedOnce) {
    cleanedOnce = true;
    const n = store.dropOldWorlds(worlds);
    if (n) log(`Изтрити ${n} реда от стари светове`);
    if (store.compactOnce()) log('Базата е свита веднъж (VACUUM)');
  }
  // once a day the freed room goes back to the disk
  if (Date.now() - lastCompact > 24 * 3600 * 1000) { lastCompact = Date.now(); store.compact(); }
}

function allExtinct() {
  return sim.extinct && (!mars || mars.extinct);
}

async function restartWorld() {
  if (stopping) return;
  await save();
  const old = sim.s.worldId;
  const summary = `Угасна в ${Math.floor(sim.year)} г. след ${sim.s.totalBorn} родени.`;
  store.addEvents(old, [{
    id: sim.s.nextEventId, tick: sim.s.tick, year: sim.year, kind: 'end', importance: 3,
    text: 'Последният човек на този свят си отиде. Летописът се затваря. Скоро ще започне нов свят.',
    kids: 'Хората на този свят изчезнаха. Но скоро ще започне нов свят!',
    en: { text: 'The last person of this world has passed away. The chronicle closes. A new world will begin soon.',
      kids: 'The people of this world are gone. But a new world will begin soon!' },
    de: { text: 'Der letzte Mensch dieser Welt ist gestorben. Die Chronik schließt sich. Bald beginnt eine neue Welt.',
      kids: 'Die Menschen dieser Welt sind verschwunden. Aber bald beginnt eine neue Welt!' },
  }]);
  const next = new Simulation(null);
  await stageSuccessor(DATA, old, next.use().serialize());
  store.replaceWorld(old, next.s.worldId, summary);
  await publishSuccessor(DATA, old);
  sim = next;
  mars = null;
  dirty = false;
  lastSave = Date.now();
  bindLookup();
  infos.clear();
  flush();
  sim.events = [];
  for (const ws of [...clients.keys(), ...marsClients.keys()]) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'newworld' }));
  }
  schedule(tick, 0);
}

// ---------- web ----------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.webp': 'image/webp', '.ogg': 'audio/ogg', '.svg': 'image/svg+xml', '.json': 'application/json', '.map': 'application/json', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function json(res: http.ServerResponse, data: unknown, status = 200) {
  const body = JSON.stringify(data);
  // the world and the people are big: packed they are about ten times smaller over a slow line
  const zip = body.length > 16384 && /\bgzip\b/.test(String(res.req?.headers['accept-encoding'] ?? ''));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(zip ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}) });
  res.end(zip ? gzipSync(body, { level: 4 }) : body);
}

/** every first discovery: what, who and when; old worlds are read back from the chronicle text */
function discoveries(sim: Simulation): Discovery[] {
  const out: Discovery[] = [];
  const firsts = sim.s.firsts ?? [];
  const rows = firsts.length < TECHS.length ? store.discoveryRows(sim.s.worldId) : [];
  for (const tech of TECHS) {
    const f = firsts.find((x) => x.tech === tech.id);
    if (f) { out.push({ tech: tech.id, name: tech.name, pid: f.pid, who: f.name, band: f.band, year: f.year }); continue; }
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('^' + esc(tech.text).replace(esc('{name}'), '(.+?)').replace(esc('{band}'), '(.+?)').replace(esc('{Band}'), '(.+?)') + '$');
    for (const r of rows) {
      const m = r.text.match(re);
      if (!m) continue;
      const nameFirst = tech.text.indexOf('{name}') < tech.text.search(/\{[Bb]and\}/) || !/\{[Bb]and\}/.test(tech.text);
      out.push({ tech: tech.id, name: tech.name, pid: r.person, who: nameFirst ? m[1] : m[2] ?? m[1], band: nameFirst ? m[2] ?? '' : m[1], year: r.year });
      break;
    }
  }
  return out.sort((a, b) => a.year - b.year);
}

function snapshot(sm: Simulation, v: View): SnapshotMessage {
  return snapshotFor(sm.use(), v, sm.timeInfo(SPEED));
}

const server = http.createServer((req, res) => {
  void exclusive(() => {
    if (stopping) return json(res, { error: 'Unavailable' }, 503);
    return handleRequest(req, res);
  }).catch(fatal);
});

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x');
  // /mars/...: the same pages and questions, about the second world
  const onMars = url.pathname === '/mars' || url.pathname.startsWith('/mars/');
  const p = onMars ? url.pathname.slice(5) || '/' : url.pathname;
  const q = (k: string) => (url.searchParams.has(k) ? Number(url.searchParams.get(k)) : undefined);
  const sm = (onMars && mars && p.startsWith('/api/') ? mars : sim).use();
  const view = viewFor(sm, url.searchParams.get('map'));
  const world = sm.s.worldId;
  const sim2 = sm;
  try {
    if (p === '/api/planets') return json(res, { mars: !!mars, marsPeople: mars?.s.people.length ?? 0 });
    if (onMars && !mars && p.startsWith('/api/')) return json(res, { error: 'Марс още е пуст' }, 404);
    if (p === '/api/health') return json(res, { ok: true, world, year: Math.floor(sim2.year), population: sim2.s.people.length });
    if (p === '/api/world') return json(res, infoFor(sm, view));
    if (p === '/api/minimap') {
      const [gx, gy] = (url.searchParams.get('map') ?? '').split(',').map(Number);
      const img = Number.isFinite(gx) && Number.isFinite(gy) ? minimap(sm, gx, gy) : null;
      if (!img) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' });
      return res.end(img);
    }
    if (p === '/api/snapshot') return json(res, snapshot(sim2, view));
    if (p === '/api/chronicle') return json(res, store.chronicle(world, { before: q('before'), after: q('after'), min: q('min'), limit: q('limit'), fromYear: q('fromYear') }));
    if (p === '/api/since') {
      const after = q('after') ?? 0;
      if (url.searchParams.get('recap') === '1') {
        if (url.searchParams.get('world') !== world) return json(res, { error: 'world changed' }, 409);
        if (!Number.isSafeInteger(after) || after < 1) return json(res, { error: 'invalid recap cursor' }, 400);
        return json(res, store.recapSince(world, after));
      }
      return json(res, { ...store.countSince(world, after), events: store.chronicle(world, { after, min: 2, limit: 200 }) });
    }
    // for the Android app: the big events since the last look, ready to show as notifications
    if (p === '/api/news') {
      const lang = (['bg', 'en', 'de'] as const).find((l) => l === url.searchParams.get('lang')) ?? 'bg';
      const kinds = new Set((url.searchParams.get('kinds') ?? '').split(',').filter(Boolean));
      const kidsText = url.searchParams.get('kids') === '1';
      const after = q('after');
      const last = store.chronicle(world, { limit: 1 })[0]?.id ?? 0;
      // the first look only learns where the chronicle is now
      if (after === undefined || after > last) return json(res, { last, items: [] });
      const name = onMars ? { bg: 'Летопис · Марс', en: 'Letopis · Mars', de: 'Letopis · Mars' } : { bg: 'Летопис', en: 'Letopis', de: 'Letopis' };
      const items = store.chronicle(world, { after, min: 2, limit: 200 })
        .filter((e) => kinds.has(e.kind))
        .slice(-20)
        .map((e) => {
          const tr = lang === 'bg' ? { text: e.text, kids: e.kids } : (e[lang] as { text: string; kids?: string } | undefined) ?? { text: e.text, kids: e.kids };
          return { id: e.id, title: `${name[lang]} · ${formatYear(e.year, lang)}`, text: (kidsText && tr.kids) || tr.text };
        });
      return json(res, { last, items });
    }
    if (p === '/api/heroes') return json(res, sim2.heroes());
    if (p === '/api/famous') return json(res, sim2.famousList());
    // a few lines on who a famous person was: their life, their death and something curious (by the Bulgarian name)
    if (p === '/api/bio') {
      const lang = url.searchParams.get('lang');
      const bio = (lang === 'de' ? BIO_DE : lang === 'en' ? BIO_EN : BIO_BG)[url.searchParams.get('name') ?? ''];
      return bio ? json(res, { text: bio[0], facts: bio.slice(1) }) : json(res, { error: 'няма' }, 404);
    }
    if (p === '/api/stats') {
      // a window of years (the page shows a thousand at a time), and where the numbers start and end
      const span = store.statsSpan(world);
      const from = q('from') ?? (q('span') !== undefined ? span.last - q('span')! : undefined);
      return json(res, { ...span, rows: store.stats(world, 400, from, q('to')) });
    }
    if (p === '/api/worlds') return json(res, store.worlds());
    if (p === '/api/secrets') return json(res, { found: sim2.secretFinds() });
    if (p.startsWith('/api/secret/') && req.method === 'POST') {
      const r = sim2.findSecret(Number(p.split('/').pop()));
      if (r) dirty = true;
      return r ? json(res, r) : json(res, { error: 'няма такава тайна' }, 404);
    }
    if (p.startsWith('/api/tree/')) {
      const t = sim2.familyTree(Number(p.split('/').pop()));
      return t ? json(res, t) : json(res, { error: 'няма такъв човек' }, 404);
    }
    if (p === '/api/discoveries') return json(res, discoveries(sim2));
    if (p.startsWith('/api/band/')) {
      const id = Number(p.split('/').pop());
      const live = sim2.bandViews().find((b) => b.id === id);
      if (live) {
        // on another map than the one the page shows: tell it which, so it can go there
        const [gx, gy] = sm.mapAt(Math.round(live.x), Math.round(live.y));
        if (view.map && (view.map[0] !== gx || view.map[1] !== gy)) return json(res, { live, map: [gx, gy] });
        return json(res, { live: { ...live, x: live.x - view.x0, y: live.y - view.y0 } });
      }
      const gone = store.getGoneBand(world, id);
      return gone ? json(res, { gone }) : json(res, { error: 'няма такъв род' }, 404);
    }
    if (p.startsWith('/api/person/')) {
      const d = sim2.personDetail(Number(p.split('/').pop()));
      return d ? json(res, d) : json(res, { error: 'няма такъв човек' }, 404);
    }
    // static files
    let file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
    if (!file.startsWith(PUBLIC) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
    const fresh = file.endsWith('index.html') || file.endsWith('version.json');
    // text (the game script, the atlas list) goes compressed: a few times smaller over a slow line
    const ext = path.extname(file);
    const zip = ['.js', '.css', '.json', '.html', '.svg', '.map', '.webmanifest'].includes(ext) && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      // the page and its version must always be fresh; the rest carries ?v=<build>
      'cache-control': fresh ? 'no-cache' : 'public, max-age=86400',
      ...(zip ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
    });
    if (CHANNEL && file.endsWith('index.html')) {
      // the test server says so in the browser tab: "Летопис - Dev"
      const page = readFileSync(file, 'utf8').replace('<title>Летопис</title>', `<title>Летопис - ${CHANNEL[0].toUpperCase()}${CHANNEL.slice(1)}</title>`);
      res.end(zip ? gzipSync(page) : page);
    } else if (zip) createReadStream(file).pipe(createGzip({ level: 6 })).pipe(res);
    else createReadStream(file).pipe(res);
  } catch (e) {
    log('HTTP грешка', e);
    json(res, { error: 'вътрешна грешка' }, 500);
  }
}

// every tick carries all the people: compressed it is about a fifth of the size
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 4096, zlibDeflateOptions: { level: 3 } } });
/** every viewer and the map it looks at (`?map=gx,gy`, or the whole world) */
const clients = new Map<WebSocket, string | null>();
const marsClients = new Map<WebSocket, string | null>();
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url ?? '/', 'http://x'), p = u.pathname, map = u.searchParams.get('map');
  if (p !== '/ws' && p !== '/mars/ws') { socket.destroy(); return; }
  const onMars = p === '/mars/ws' && !!mars;
  wss.handleUpgrade(req, socket, head, (ws) => {
    const set = onMars ? marsClients : clients;
    set.set(ws, map);
    const sm = onMars ? mars! : sim;
    ws.send(JSON.stringify(snapshot(sm, viewFor(sm.use(), map))));
    sim.use();
    ws.on('close', () => set.delete(ws));
    ws.on('error', () => set.delete(ws));
  });
});

function broadcast(sim: Simulation, clients: Map<WebSocket, string | null>, pendingEvents: TickMessage['events']) {
  if (!clients.size) {
    sim.treeChanges = [];
    sim.roadChanges = [];
    return;
  }
  const base = { time: sim.timeInfo(SPEED), events: pendingEvents, population: sim.s.people.length };
  const all: Moving = movingOf(sim);
  const explored = sim.exploredDirty;
  sim.exploredDirty = false;
  // one message for every map somebody looks at
  const sent = new Map<string, string>();
  for (const [ws, map] of clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    const v = viewFor(sim, map);
    let data = sent.get(v.key);
    if (!data) sent.set(v.key, (data = JSON.stringify(tickFor(sim, v, base, all, explored, sim.treeChanges, sim.roadChanges))));
    ws.send(data);
  }
  sim.treeChanges = [];
  sim.roadChanges = [];
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  server.close();
  log('Stopping Letopis; waiting for the checkpoint');
  void exclusive(async () => {
    flush();
    if (mars) flush(mars);
    await save();
    store.db.close();
  }).then(() => process.exit(0), fatal);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, process.env.LETOPIS_HOST, () => {
  log('Letopis listening', (server.address() as { port: number }).port);
  flush();
  sim.events = [];
  const extinct = allExtinct();
  schedule(extinct ? restartWorld : tick, extinct ? 60_000 : 0);
});
