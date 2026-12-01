import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { json } from './mapHttp';
import { planetFrame, type PublishedFrame, type SecretUpdate } from './mapFrame';
import { readStats } from './stats-query.js';
import { Simulation } from './sim/sim';
import { Store } from './db';
import { JournalStageCapacityError } from './checkpointStream';
import { checkpointReceipt, convertUnstamped, openDevJournal, stepJournal } from './devJournal';
import { EARTH, MARS, copyWorldFile, loadPlanets, publishSuccessor, savePlanets, stageSuccessor, writeWorld } from './worldSave';
import { View, localPerson, viewFor, worldInfoFor } from './views';
import { minimap } from './minimap';
import { TickMessage, WorldInfo, formatYear } from '../shared/types';
import { DiscoveryCache } from './discoveryCache';
import { BIO_BG } from '../shared/bio/bg';
import { BIO_EN } from '../shared/bio/en';
import { BIO_DE } from '../shared/bio/de';

const PORT = Number(process.env.LETOPIS_PORT ?? 2222);
const DATA = path.resolve(process.env.LETOPIS_DATA ?? '/data');
const SPEED = Math.max(0.01, Number(process.env.LETOPIS_SPEED ?? 1)); // only for testing: 100 = 100x faster
const SAVE_EVERY_MS = 2 * 60 * 1000;
const journalMode = process.env.LETOPIS_DEV_JOURNAL === '1';
const drainOnly = process.env.LETOPIS_DEV_JOURNAL_DRAIN_ONLY === '1';
if (drainOnly && !journalMode) throw new Error('Drain requires Dev journal mode');

if (journalMode && isMainThread) {
  const dir = mkdtempSync(path.join(tmpdir(), 'letopis-map-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  // The owner and its reader share this process. A busy owner cannot delay
  // this thread, and no worker survives to commit after process exit.
  const migration = new AbortController();
  const stopMigration = () => migration.abort();
  process.on('SIGTERM', stopMigration);
  process.on('SIGINT', stopMigration);
  await convertUnstamped(DATA, migration.signal);
  if (migration.signal.aborted) process.exit(0);
  process.off('SIGTERM', stopMigration);
  process.off('SIGINT', stopMigration);
  const stop = () => process.exit(0);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const owner = new Worker(new URL(import.meta.url), { workerData: { dir } });
  owner.on('error', (error: Error) => { console.error(error); process.exit(1); });
  await new Promise<never>(() => owner.on('exit', code => process.exit(code || (drainOnly ? 0 : 1))));
}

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

const journalBoot = journalMode ? await openDevJournal(DATA, drainOnly) : null;
const journal = journalBoot?.journal;
if (drainOnly) process.exit(0);

async function boot() {
  // Validate both planets and their Chronicle identity before Store runs its migrations.
  const loaded = journalBoot?.loaded ?? await loadPlanets(DATA);
  mkdirSync(path.join(DATA, 'archive'), { recursive: true });
  mkdirSync(SNAP_DIR, { recursive: true });
  if (loaded.fresh) await writeWorld(STATE_FILE, loaded.earth.use().serialize());
  const store = new Store(path.join(DATA, 'letopis.db'), !!journal);
  await loaded.finish?.(store);
  store.startWorld(loaded.earth.s.worldId);
  journal?.attach(store);
  log(loaded.fresh ? 'Created world' : 'Resumed world', loaded.earth.s.worldId,
    'tick', loaded.earth.s.tick, 'population', loaded.earth.s.people.length);
  return { sim: loaded.earth, mars: loaded.mars, store };
}

let { sim, mars, store } = await boot();
const discoveries = new DiscoveryCache(world => store.discoveryRows(world));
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

function flush(sm: Simulation = sim, nested = false) {
  store.addEvents(sm.s.worldId, sm.events, nested);
  discoveries.written(sm.s, sm.events);
  store.addDead(sm.s.worldId, sm.deadQueue, nested);
  sm.deadQueue = [];
  store.addGoneBands(sm.s.worldId, sm.goneQueue);
  sm.goneQueue = [];
}

const defaultStats = new WeakMap<Simulation, Record<500 | 1000, ReturnType<typeof readStats>>>();
function panelStats(sm: Simulation) {
  let windows = defaultStats.get(sm);
  if (!windows) {
    windows = {
      500: readStats(store.db, sm.s.worldId, undefined, undefined, 500),
      1000: readStats(store.db, sm.s.worldId, undefined, undefined, 1000),
    };
    defaultStats.set(sm, windows);
  }
  return windows;
}

function addStat(sm: Simulation) {
  defaultStats.delete(sm);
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
let rebase: Promise<void> | undefined;

function requestRebase() {
  if (!journal || !journal.used || journal.stagingBlocked || rebase || stopping ||
      (!journal.needsRebase && Date.now() - lastSave <= SAVE_EVERY_MS)) return;
  rebase = exclusive(() => journal.stage(sim, mars))
    .then(staged => journal.promote(staged))
    .then(() => { lastSave = Date.now(); })
    .catch(error => {
      if (!(error instanceof JournalStageCapacityError)) fatal(error);
      journal.stagingBlocked = true;
      log(error.message, 'committed map remains available; new mutations are paused');
    })
    .finally(() => { rebase = undefined; });
}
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
  if (journal?.full) {
    requestRebase();
    if (!journal.stagingBlocked) schedule(tick, 250);
    return;
  }
  const started = Date.now();
  const hadMars = !!mars;
  dirty = true;
  try {
    if (journal) {
      mars = stepJournal(sim, mars, started);
      if (!hadMars && mars) bindLookup();
    }
    else {
      sim.use().step();
      if (mars) mars.use().step();
      carry();
    }
    if (sim.grew) infos.delete(sim);
    const persist = () => {
      if (journal && !hadMars && mars) store.startWorld(mars.s.worldId, mars.s.startedAt);
      pendingEvents = sim.events;
      flush(sim, !!journal);
      sim.events = [];
      if (mars) {
        marsPending = mars.events;
        flush(mars, !!journal);
        mars.events = [];
      }
      // Keep periodic Chronicle pruning and yearly stats in the same tick commit.
      if (sim.s.tick % 12 === 6) {
        for (const planet of mars ? [sim, mars] : [sim]) {
          const cutoff = Math.floor(planet.year) - CHRONICLE_YEARS;
          store.prune(planet.s.worldId, cutoff);
          discoveries.pruned(planet.s, cutoff);
        }
      }
      if (sim.s.tick % 12 === 0) {
        addStat(sim);
        if (mars) addStat(mars);
      }
    };
    if (journal) journal.commit({ kind: 'tick', at: started }, checkpointReceipt(sim, mars), persist);
    else {
      persist();
      cleanDb();
    }
    await publishFrame();
    pendingEvents = [];
    marsPending = [];
    sim.grew = null;
    if (mars) mars.grew = null;
  } catch (e) {
    // An in-place step cannot roll back. Keep the last durable checkpoint intact.
    fatal(e);
  }
  if (allExtinct()) {
    if (!journal) await save();
    schedule(restartWorld, 60_000);
    return;
  }
  if (!journal && ((!hadMars && mars) || Date.now() - lastSave > SAVE_EVERY_MS)) {
    await save();
    lastSave = Date.now();
    await snapshotDay();
  }
  requestRebase();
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
  if (journal) {
    if (rebase) { schedule(restartWorld, 250); return; }
    if (journal.used) await journal.promote(await journal.stage(sim, mars));
  } else await save();
  const old = sim.s.worldId;
  const summary = `Угасна в ${Math.floor(sim.year)} г. след ${sim.s.totalBorn} родени.`;
  const writeEnd = (nested = false) => store.addEvents(old, [{
    id: sim.s.nextEventId, tick: sim.s.tick, year: sim.year, kind: 'end', importance: 3,
    text: 'Последният човек на този свят си отиде. Летописът се затваря. Скоро ще започне нов свят.',
    kids: 'Хората на този свят изчезнаха. Но скоро ще започне нов свят!',
    en: { text: 'The last person of this world has passed away. The chronicle closes. A new world will begin soon.',
      kids: 'The people of this world are gone. But a new world will begin soon!' },
    de: { text: 'Der letzte Mensch dieser Welt ist gestorben. Die Chronik schließt sich. Bald beginnt eine neue Welt.',
      kids: 'Die Menschen dieser Welt sind verschwunden. Aber bald beginnt eine neue Welt!' },
  }], nested);
  if (!journal) writeEnd();
  const next = new Simulation(null);
  if (journal) {
    await journal.rollover(sim, next, () => {
      writeEnd(true);
      store.replaceWorld(old, next.s.worldId, summary, true);
      flush(next, true);
    });
  } else {
    await stageSuccessor(DATA, old, next.use().serialize());
    store.replaceWorld(old, next.s.worldId, summary);
    await publishSuccessor(DATA, old);
  }
  sim = next;
  mars = null;
  dirty = false;
  lastSave = Date.now();
  bindLookup();
  infos.clear();
  if (!journal) flush();
  sim.events = [];
  await publishFrame();
  schedule(tick, 0);
}

// ---------- web ----------

// HTTP requests that need the authoritative model must wait for a complete
// operation, including a two-planet checkpoint or a world replacement.
const server = http.createServer((req, res) => {
  void exclusive(() => handleOwnerRequest(req, res)).catch(fatal);
});

async function handleOwnerRequest(req: http.IncomingMessage, res: http.ServerResponse) {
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
    if (onMars && !mars && p.startsWith('/api/')) return json(res, { error: 'Марс още е пуст' }, 404);
    if (req.headers['x-letopis-world'] !== world) return json(res, { error: 'world changed' }, 409);
    if (p === '/api/minimap') {
      const [gx, gy] = (url.searchParams.get('map') ?? '').split(',').map(Number);
      const img = Number.isFinite(gx) && Number.isFinite(gy) ? minimap(sm, gx, gy) : null;
      if (!img) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' });
      return res.end(img);
    }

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
    if (p === '/api/stats') return json(res, readStats(store.db, world, q('from'), q('to'), q('span')));
    if (p === '/api/worlds') return json(res, store.worlds());
    if (p === '/api/secrets') return json(res, { found: sim2.secretFinds() });
    if (p.startsWith('/api/secret/') && req.method === 'POST') {
      const k = Number(p.split('/').pop());
      if (journal?.full && !sm.secretFinds().some(secret => secret.k === k)) {
        return json(res, { error: 'Dev journal is rebasing; retry shortly' }, 503);
      }
      const at = journal ? Date.now() : undefined;
      const r = stopping ? null : sm.findSecret(k, at);
      if (r?.first) {
        dirty = true;
        if (journal) {
          try {
            journal.commit({ kind: 'secret', mars: onMars, k, at: at! }, checkpointReceipt(sim, mars, r), () => {
              flush(sm, true);
              sm.events = [];
            });
          } catch (error) { fatal(error); }
        }
        if (!readerFailed) await sendToReader({ secretUpdate: { red: onMars, world, found: sm.secretFinds() } });
      }
      requestRebase();
      return r ? json(res, r) : json(res, { error: 'няма такава тайна' }, 404);
    }
    if (p.startsWith('/api/tree/')) {
      const t = sim2.familyTree(Number(p.split('/').pop()));
      return t ? json(res, t) : json(res, { error: 'няма такъв човек' }, 404);
    }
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
      if (d && url.searchParams.get('position') === '1') d.position = localPerson(sm.personRow(d.id), view);
      return d ? json(res, d) : json(res, { error: 'няма такъв човек' }, 404);
    }
    return json(res, { error: 'not found' }, 404);
  } catch (e) {
    log('HTTP грешка', e);
    json(res, { error: 'вътрешна грешка' }, 500);
  }
}

// Only the reader owns the public listener. The simulation retains every mutation,
// the Chronicle and all checkpoint operations on its original serial queue.
const socketDir = journalMode ? workerData.dir as string : mkdtempSync(path.join(tmpdir(), 'letopis-map-'));
const socketPath = process.platform === 'win32'
  ? '\\\\.\\pipe\\letopis-' + randomUUID()
  : path.join(socketDir, 'owner.sock');
const reader = new Worker(new URL('./mapReader.js', import.meta.url), { workerData: { socketPath, port: PORT, statsFile: path.join(DATA, 'letopis.db') } });
let readerFailed = false;
let acknowledge: (() => void) | undefined;
function readerLost(error: Error) {
  if (readerFailed) return;
  readerFailed = true;
  console.error('Map reader unavailable; checkpointing the simulation owner', error);
  acknowledge?.();
  shutdown();
}
reader.on('error', readerLost);
reader.on('exit', code => readerLost(new Error('Map reader exited: ' + code)));
if (!journal) process.on('exit', () => rmSync(socketDir, { recursive: true, force: true }));

async function sendToReader(message: PublishedFrame | SecretUpdate, transfer?: ArrayBuffer[]) {
  const accepted = new Promise<void>(resolve => { acknowledge = resolve; });
  reader.once('message', acknowledge!);
  reader.postMessage(message, transfer);
  await accepted;
  acknowledge = undefined;
}

async function publishFrame() {
  if (readerFailed) return;
  const earth = planetFrame(sim.use(), SPEED, pendingEvents, store, infoFor, discoveries.read(sim.s), panelStats(sim));
  const red = mars ? planetFrame(mars.use(), SPEED, marsPending, store, infoFor, discoveries.read(mars.s), panelStats(mars)) : null;
  sim.use();
  const accepted = sendToReader({ earth, mars: red, grew: sim.grew }, red ? [earth.rows.buffer, red.rows.buffer] : [earth.rows.buffer]);
  for (const planet of red ? [sim, mars!] : [sim]) {
    planet.treeChanges = [];
    planet.roadChanges = [];
    planet.exploredDirty = false;
  }
  await accepted;
  // The map is already serving before the one-time historical read for a new planet.
  if (!readerFailed && (!earth.discoveries || (red && !red.discoveries))) {
    reader.postMessage({ discoveryInit: true, earth: discoveries.prime(sim.s), mars: mars && discoveries.prime(mars.s) });
  }
}
function shutdown() {
  if (stopping) return;
  if (journal) process.exit(readerFailed ? 1 : 0);
  stopping = true;
  clearTimeout(timer);
  server.close();
  // A tick may still be waiting for the reader to accept its completed frame.
  // Process exit closes the reader after the serialized checkpoint finishes.
  log('Stopping Letopis; waiting for the checkpoint');
  void exclusive(async () => {
    flush();
    if (mars) flush(mars);
    await save();
    store.db.close();
  }).then(() => process.exit(readerFailed ? 1 : 0), fatal);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(socketPath, () => {
  if (!journal) flush();
  sim.events = [];
  reader.once('message', (port: number) => {
    log('Letopis listening', port);
    requestRebase();
    const extinct = allExtinct();
    schedule(extinct ? restartWorld : tick, extinct ? 60_000 : 0);
  });
  void publishFrame().catch(fatal);
});
