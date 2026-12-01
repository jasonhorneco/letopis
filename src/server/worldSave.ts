import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, lstatSync, readdirSync } from 'node:fs';
import { copyFile, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { parseChunked, stringifyChunked } from '@discoveryjs/json-ext';
import { Simulation, type SimState } from './sim/sim';
import { Store } from './db';
import { rounded, startupTiming } from './startupTiming';

export const EARTH = 'world.json.gz';
export const MARS = 'mars.json.gz';
const CHUNK = 64 * 1024;
const pairJournal = 'planet-checkpoint.json';
const rolloverPrefix = 'world-rollover-';

class WrongWorld extends Error {}

function checkId(id: string) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new WrongWorld('Invalid world ID in save or Chronicle');
}

function present(file: string): boolean {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

// Sync the renames on Linux, including both directories for a move into archive.
async function syncParent(file: string) {
  if (process.platform === 'win32') return;
  const dir = await open(path.dirname(file), 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

async function publish(temp: string, file: string) {
  await rename(temp, file);
  await syncParent(file);
  if (path.dirname(temp) !== path.dirname(file)) await syncParent(temp);
}

// A killed writer can leave an uncommitted UUID tempfile; the next start never selects it.
async function replaceFile(file: string, fill: (temp: string) => Promise<void>) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx');
  try {
    try {
      await fill(temp);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await publish(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export function copyWorldFile(source: string, destination: string) {
  return replaceFile(destination, temp => copyFile(source, temp));
}

export async function writeWorld(file: string, state: SimState) {
  await replaceFile(file, temp => pipeline(
    Readable.from(stringifyChunked(state, { highWaterMark: CHUNK }), { objectMode: false }),
    createGzip(), createWriteStream(temp),
  ));
}

export async function readWorld(file: string, id: string, mars = false): Promise<SimState> {
  const timing = startupTiming?.pending ? startupTiming : undefined;
  const planet = mars ? 'mars' : 'earth';
  timing?.mark('checkpoint_decode', { planet });
  const start = timing && performance.now();
  const cpu = timing && process.cpuUsage();
  const source = createReadStream(file);
  const inflate = createGunzip({ chunkSize: CHUNK });
  let openedMs: number | undefined;
  let compressedEndMs: number | undefined;
  let inflatedEndMs: number | undefined;
  let parserEndMs: number | undefined;
  const since = () => rounded(performance.now() - start!);
  if (timing) {
    source.once('open', () => { openedMs = since(); });
    source.once('end', () => { compressedEndMs = since(); });
    inflate.once('end', () => { inflatedEndMs = since(); });
  }
  const state: SimState = await pipeline(source, inflate, chunks => {
    const parsed = parseChunked(chunks, { mode: 'json' });
    return timing ? parsed.then(value => { parserEndMs = since(); return value; }) : parsed;
  });
  if (timing && cpu) {
    const used = process.cpuUsage(cpu);
    timing.mark('checkpoint_validate', {
      planet, openedMs, compressedEndMs, inflatedEndMs, parserEndMs, compressedBytes: source.bytesRead,
      pipelineMs: since(), processCpuMs: rounded((used.user + used.system) / 1000),
    });
  }
  const validation = timing && performance.now();
  if (!state || typeof state !== 'object') throw new Error('Invalid checkpoint ' + file);
  if (state.version !== 1) throw new WrongWorld('Unsupported checkpoint version in ' + file);
  if (state.worldId !== id || state.planet !== (mars ? 'mars' : undefined)) {
    throw new WrongWorld('Checkpoint identity disagrees with ' + id + ' in ' + file);
  }
  const counters = [state.tick, state.nextPersonId, state.nextBandId, state.nextEventId,
    state.totalBorn, state.totalDied, state.era, state.milestone];
  if (!counters.every(n => Number.isSafeInteger(n) && n >= 0)
    || !Number.isSafeInteger(state.seed) || !Number.isFinite(state.startedAt)
    || !Array.isArray(state.rng) || state.rng.length !== 4 || !state.rng.every(Number.isSafeInteger)
    || ![state.people, state.bands, state.usedBands, state.usedPlaces, state.discovered, state.plants, state.game].every(Array.isArray)
    || typeof state.explored !== 'string'
    || !state.people.every(p => p && Number.isSafeInteger(p.id) && typeof p.first === 'string'
      && Array.isArray(p.children) && Array.isArray(p.deeds) && p.genes && Number.isFinite(p.x) && Number.isFinite(p.y))
    || !state.bands.every(b => b && Number.isSafeInteger(b.id) && typeof b.name === 'string' && Array.isArray(b.techs))) {
    throw new Error('Invalid v1 simulation state in ' + file);
  }
  timing?.mark('checkpoint_validated', {
    planet, validationMs: rounded(performance.now() - validation!),
  });
  return state;
}

// The small intent file commits one exact Earth/Mars generation, even for two saves
// at the same tick. A crash before intent publication leaves only ignored staging files.
type Stamp = { size: string; mtime: string; ino: string };
type Pair = { generation: string; id: string; tick: number; before: (Stamp | null)[]; after: Stamp[] };

async function stamp(file: string): Promise<Stamp | null> {
  try {
    const s = await stat(file, { bigint: true });
    return { size: String(s.size), mtime: String(s.mtimeNs), ino: String(s.ino) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function sameFile(a: Stamp | null, b: Stamp | null) {
  return a === null || b === null ? a === b : a.size === b.size && a.mtime === b.mtime && a.ino === b.ino;
}

function stagePath(data: string, name: string, generation: string) {
  return path.join(data, name + '.' + generation + '.next');
}

async function pairPaths(data: string, pair: Pair) {
  const result = [];
  for (const [i, name] of [EARTH, MARS].entries()) {
    const primary = path.join(data, name), staged = stagePath(data, name, pair.generation);
    const pending = await stamp(staged), current = await stamp(primary);
    if (pending && sameFile(pending, pair.after[i]) && sameFile(current, pair.before[i])) result.push(staged);
    else if (!pending && sameFile(current, pair.after[i])) result.push(primary);
    else throw new Error('Paired checkpoint files changed outside the journal: ' + name);
  }
  return result;
}

async function finishPair(data: string, sources: string[], registerMars: () => void) {
  for (const [i, name] of [EARTH, MARS].entries()) {
    const dest = path.join(data, name);
    if (sources[i] !== dest) await publish(sources[i], dest);
  }
  registerMars();
  const journal = path.join(data, pairJournal);
  await rm(journal);
  await syncParent(journal);
}

async function commitPair(data: string, earth: SimState, prepare: ((file: string) => Promise<void>)[], registerMars: () => void) {
  const journal = path.join(data, pairJournal);
  if (present(journal)) throw new Error('A previous paired checkpoint is still pending');
  const generation = randomUUID();
  const names = [EARTH, MARS];
  const original = await Promise.all(names.map(name => stamp(path.join(data, name))));
  const staged = names.map(name => stagePath(data, name, generation));
  // Keep staging files once the intent may be visible, even if a directory fsync fails.
  try {
    for (const [i, file] of staged.entries()) await prepare[i](file);
    const after = await Promise.all(staged.map(file => stamp(file)));
    if (after.some(s => s === null)) throw new Error('Incomplete staged checkpoint');
    const pair = { generation, id: earth.worldId, tick: earth.tick, before: original, after: after as Stamp[] };
    await replaceFile(journal, temp => writeFile(temp, JSON.stringify(pair)));
  } catch (error) {
    if (!present(journal)) for (const file of staged) await rm(file, { force: true });
    throw error;
  }
  await finishPair(data, staged, registerMars);
}

export async function savePlanets(data: string, earth: SimState, mars: SimState | null, registerMars: () => void) {
  if (!mars) return writeWorld(path.join(data, EARTH), earth);
  if (mars.worldId !== earth.worldId + '-mars' || mars.tick !== earth.tick) throw new Error('Inconsistent Earth/Mars checkpoint');
  await commitPair(data, earth, [file => writeWorld(file, earth), file => writeWorld(file, mars)], registerMars);
}

function archiveDestination(data: string, name: string) {
  const file = path.join(data, 'archive', name);
  return present(file) ? path.join(data, 'archive', randomUUID() + '-' + name) : file;
}

export async function stageSuccessor(data: string, from: string, next: SimState) {
  checkId(from);
  await copyWorldFile(path.join(data, EARTH), archiveDestination(data, from + '.json.gz'));
  await writeWorld(path.join(data, rolloverPrefix + from + '.json.gz'), next);
}

/** Called only after the Chronicle has atomically retired the predecessor and selected the successor. */
export async function publishSuccessor(data: string, from: string) {
  const red = path.join(data, MARS);
  if (present(red)) await publish(red, archiveDestination(data, from + '-mars.json.gz'));
  await publish(path.join(data, rolloverPrefix + from + '.json.gz'), path.join(data, EARTH));
}

type Loaded = { earth: Simulation; mars: Simulation | null; finish?: (store: Store) => Promise<void>; fresh?: boolean };

function openPlanets(earth: SimState, mars: SimState | null): Loaded {
  startupTiming?.mark('construct_simulation');
  if (mars && mars.tick !== earth.tick) throw new Error('Earth and Mars checkpoints have different ticks');
  const loaded = { earth: new Simulation(earth), mars: mars ? new Simulation(mars) : null };
  loaded.earth.use();
  return loaded;
}

export async function loadPlanets(data: string): Promise<Loaded> {
  const entries = present(data) ? readdirSync(data) : [];
  const expected = process.env.LETOPIS_EXPECT_WORLD_ID;
  const day = process.env.LETOPIS_RECOVER_SNAPSHOT;
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('LETOPIS_RECOVER_SNAPSHOT requires YYYY-MM-DD');
  const db = path.join(data, 'letopis.db');
  if (!present(db)) {
    const empty = entries.every(name => (name === 'archive' || name === 'snapshots')
      && lstatSync(path.join(data, name)).isDirectory() && readdirSync(path.join(data, name)).length === 0);
    if (!empty || expected || day || process.env.LETOPIS_INIT_NEW !== '1') {
      throw new Error('Missing Chronicle. Restore the paired save and Chronicle, or use LETOPIS_INIT_NEW=1 on an empty directory.');
    }
    startupTiming?.mark('initialize_empty_world');
    const seed = process.env.LETOPIS_SEED ? Number(process.env.LETOPIS_SEED) : undefined;
    return { earth: new Simulation(null, seed), mars: null, fresh: true };
  }
  startupTiming?.mark('chronicle_identity');
  const rows = Store.readWorlds(db);
  const active = rows.filter(r => r.ended === null && !r.id.endsWith('-mars'));
  if (active.length !== 1) throw new Error('Expected exactly one active Earth in the Chronicle, found ' + active.length);
  const id = active[0].id;
  checkId(id);
  if (expected && id !== expected) throw new WrongWorld('Active Chronicle world disagrees with LETOPIS_EXPECT_WORLD_ID');
  const marsId = id + '-mars';
  const marsRow = rows.find(r => r.id === marsId);
  const earthFile = path.join(data, EARTH), redFile = path.join(data, MARS), journal = path.join(data, pairJournal);
  const rollovers = entries.filter(n => n.startsWith(rolloverPrefix) && n.endsWith('.json.gz'));
  if (rollovers.length > 1) throw new Error('Multiple staged world transitions');
  if (rollovers.length) {
    const from = rollovers[0].slice(rolloverPrefix.length, -'.json.gz'.length);
    checkId(from);
    if (from !== id) {
      // The database committed the natural rollover first. Finish only that recorded transition.
      if (!rows.some(r => r.id === from && r.ended !== null) || present(journal) || marsRow) {
        throw new WrongWorld('Unrecognized staged world transition');
      }
      startupTiming?.mark('rollover_intent');
      const original = await readWorld(earthFile, from);
      if (original.people.length) throw new WrongWorld('Rollover predecessor is still populated');
      if (present(redFile)) {
        const red = await readWorld(redFile, from + '-mars', true);
        if (red.tick !== original.tick || red.people.length) throw new Error('Retiring Mars must match Earth and be empty');
      }
      const next = await readWorld(path.join(data, rollovers[0]), id);
      if (next.tick !== 0) throw new WrongWorld('Unexpected staged successor tick');
      const result = openPlanets(next, null);
      result.finish = () => publishSuccessor(data, from);
      return result;
    }
  }
  if (present(journal)) {
    startupTiming?.mark('paired_checkpoint_intent');
    const pair: Pair = JSON.parse(await readFile(journal, 'utf8'));
    if (!pair || !/^[0-9a-f-]{36}$/.test(pair.generation) || id !== pair.id || !Number.isSafeInteger(pair.tick)
      || pair.before?.length !== 2 || pair.after?.length !== 2 || pair.after.some(s => !s)
      || rollovers.length || (marsRow && marsRow.ended !== null)) throw new Error('Invalid or foreign paired checkpoint intent');
    const sources = await pairPaths(data, pair);
    const earth = await readWorld(sources[0], id), red = await readWorld(sources[1], marsId, true);
    if (earth.tick !== pair.tick) throw new Error('Paired checkpoint tick disagrees with its intent');
    const result = openPlanets(earth, red);
    result.finish = store => finishPair(data, sources, () => store.startWorld(marsId));
    return result;
  }
  try {
    const earth = await readWorld(earthFile, id);
    if (rollovers.length && earth.people.length) throw new WrongWorld('Unexpected rollover for a populated Earth');
    const red = present(redFile) ? await readWorld(redFile, marsId, true) : null;
    if (!!red !== (marsRow?.ended === null)) throw new Error('Mars file and active Chronicle row disagree');
    return openPlanets(earth, red);
  } catch (error) {
    if (!day || error instanceof WrongWorld || rollovers.length) throw error;
    // A dated snapshot is an explicit fallback and must prove the same single world and planet pair.
    const snapshot = path.join(data, 'snapshots', day);
    const earthSource = snapshot + '.json.gz', redSource = snapshot + '-mars.json.gz';
    if (present(redFile)) {
      try { await readWorld(redFile, marsId, true); } catch (error) { if (error instanceof WrongWorld) throw error; }
      if (marsRow?.ended !== null) throw new Error('Unexpected existing Mars file during snapshot recovery');
    }
    const earth = await readWorld(earthSource, id);
    const red = present(redSource) ? await readWorld(redSource, marsId, true) : null;
    if (!!red !== (marsRow?.ended === null)) throw new Error('Snapshot planet pair disagrees with Chronicle');
    const result = openPlanets(earth, red);
    result.finish = async () => {
      for (const file of [earthFile, redFile]) {
        if (present(file)) await copyWorldFile(file, archiveDestination(data, 'before-recovery-' + path.basename(file)));
      }
      if (red) {
        await commitPair(data, earth, [file => copyWorldFile(earthSource, file), file => copyWorldFile(redSource, file)], () => {});
      } else {
        await copyWorldFile(earthSource, earthFile);
      }
      console.log('Recovered dated snapshot', day, id, earth.tick);
    };
    return result;
  }
}
