import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './db';
import { assertCheckpointSeal, verifyCheckpoint, JournalStageCapacityError, stagingSpaceError,
  type CheckpointSeal } from './checkpointStream';
import { Simulation } from './sim/sim';
import { EARTH, MARS, copyWorldFile, journalGuards, stampedJournalGuard, loadPlanets, writeWorld } from './worldSave';

type Command = { kind: 'tick'; at: number } | { kind: 'secret'; mars: boolean; k: number; at: number };
type Committed = { seq: number; command: string; result: string };
type Checkpoints = [string, string | null];
type Staged = { base: string; cutoff: number; target: Checkpoints };
type Promotion = { target: Checkpoints; cutoff: number; retired?: string };
type Move = { file: string; dest: string; staged: CheckpointSeal; source: CheckpointSeal | null };
type Authority = { signature: string; root: string; active: string };

declare const __LETOPIS_JOURNAL_ENGINE__: string;

function engineSignature() {
  if (typeof __LETOPIS_JOURNAL_ENGINE__ === 'undefined') fail('build lacks a replay engine fingerprint');
  return __LETOPIS_JOURNAL_ENGINE__ + ':' + process.version + ':' + process.platform + ':' + process.arch;
}

function isApprovedSyntheticWorld(id: string | undefined): boolean {
  return id === '2026-11-30-g8xcjp' || id?.startsWith('synthetic-') === true;
}

function present(file: string) { return lstatSync(file,{throwIfNoEntry:false}) !== undefined; }

export async function convertUnstamped(data: string, signal: AbortSignal) {
  if (!isApprovedSyntheticWorld(process.env.LETOPIS_EXPECT_WORLD_ID)) fail('requires a pinned synthetic world');
  if (signal.aborted) return;
  const file = path.join(data, 'letopis.db');
  if (!present(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  const table = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  let state, stamped;
  try {
    state = table('dev_journal_state') && db.prepare('SELECT 1 FROM dev_journal_state').get();
    stamped = table('dev_journal_engine') && db.prepare('SELECT 1 FROM dev_journal_engine').get();
  } finally { db.close(); }
  if (!state || stamped || present(path.join(data, stampedJournalGuard))) return;
  if (signal.aborted) return;
  const previous = process.env.LETOPIS_DEV_PREVIOUS_JOURNAL_SERVER;
  if (!previous || !path.isAbsolute(previous)) fail('unstamped journal requires the pinned previous engine');
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.version !== 'v22.20.0') {
    fail('previous journal converter requires pinned Linux/amd64 Node v22.20.0');
  }
  const expected = {
    'server.js': 'b5fa8a8814e31bd36fc16de36ad15e9994c2e97de1dcf7f65447da532f4eb729',
    'stats-query.js': '2eaee638d17a69a4583bd9dadef8e3a90ba49f8d8a12996cd51152285017e978',
  };
  if (path.basename(previous) !== 'server.js') fail('unexpected previous engine filename');
  for (const [name, hash] of Object.entries(expected)) {
    if ((await verifyCheckpoint(path.join(path.dirname(previous),name))).sha256 !== hash) fail('previous engine fingerprint differs');
  }
  if (signal.aborted) return;
  console.log('Materializing unstamped journal with the pinned previous engine');
  await new Promise<void>((resolve,reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', previous], {
      env: { ...process.env, LETOPIS_DEV_JOURNAL_DRAIN_ONLY: '1' }, stdio: 'inherit',
    });
    const stop = () => { child.kill('SIGTERM'); };
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', error => { signal.removeEventListener('abort', stop); reject(error); });
    child.once('exit', (status, killedBy) => {
      signal.removeEventListener('abort', stop);
      if (status === 0 || signal.aborted) resolve();
      else reject(new Error('Previous journal engine did not complete: ' + (killedBy ?? status)));
    });
  });
}

const limit = 8;
const planets = [EARTH, MARS];

function fail(message: string): never {
  throw new Error('Dev journal: ' + message);
}

async function syncDir(dir: string) {
  const handle = await open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

class Journal {
  constructor(private data: string, private db: DatabaseSync, private ownerLock: DatabaseSync) {}
  used = 0;
  stagingBlocked = false;

  get full() { return this.stagingBlocked || this.used >= limit; }
  get needsRebase() { return this.used >= limit / 2; }

  private table() {
    this.db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS dev_journal_state (id INTEGER PRIMARY KEY CHECK (id=1),
        base TEXT NOT NULL, drain TEXT);
      CREATE TABLE IF NOT EXISTS dev_journal_commands (seq INTEGER PRIMARY KEY CHECK (seq BETWEEN 1 AND ${limit}),
        command TEXT NOT NULL CHECK (length(command) <= 128), result TEXT NOT NULL CHECK (length(result) <= 512));
      CREATE TABLE IF NOT EXISTS dev_journal_engine (id INTEGER PRIMARY KEY CHECK(id=1),
        signature TEXT NOT NULL, root TEXT NOT NULL, active TEXT NOT NULL);`);
  }

  private state() {
    return this.db.prepare('SELECT base, drain FROM dev_journal_state WHERE id=1').get() as
      { base: string; drain: string | null } | undefined;
  }

  private authority() {
    return this.db.prepare('SELECT signature,root,active FROM dev_journal_engine WHERE id=1').get() as Authority | undefined;
  }

  baseForLoad() {
    const state = this.state(), authority = this.authority();
    return state && authority ? { world: authority.active, mars: JSON.parse(state.base)[1] !== null } : undefined;
  }

  verifyActive(earth: Simulation, mars: Simulation | null) {
    const worlds = this.db.prepare('SELECT id FROM worlds WHERE ended IS NULL ORDER BY id').all().map(row => row.id);
    const expected = mars ? [earth.s.worldId, mars.s.worldId] : [earth.s.worldId];
    if (JSON.stringify(worlds) !== JSON.stringify(expected)) fail('replayed worlds and Chronicle disagree');
  }

  private rows() {
    return this.db.prepare('SELECT seq, command, result FROM dev_journal_commands ORDER BY seq').all() as unknown as Committed[];
  }

  private async hashes(names = planets): Promise<Checkpoints> {
    const [earth, mars] = names.map(name => path.join(this.data, name));
    return [(await verifyCheckpoint(earth)).sha256, existsSync(mars) ? (await verifyCheckpoint(mars)).sha256 : null];
  }

  private transaction(work: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private next(name: string) { return path.join(this.data, 'dev-journal-' + name + '.next'); }

  static async open(data: string) {
    if (process.platform !== 'linux' || !isApprovedSyntheticWorld(process.env.LETOPIS_EXPECT_WORLD_ID) ||
        process.env.LETOPIS_RECOVER_SNAPSHOT || process.env.LETOPIS_INIT_NEW === '1' ||
        existsSync(path.join(data, 'planet-checkpoint.json'))) fail('requires a clean, pinned synthetic Linux checkpoint');
    const lock = new DatabaseSync(path.join(data, '.dev-journal-owner.sqlite'));
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    const db = new DatabaseSync(path.join(data, 'letopis.db'), { open: false });
    if (!existsSync(path.join(data, 'letopis.db'))) fail('missing Chronicle');
    db.open();
    const journal = new Journal(data, db, lock);
    const signature = engineSignature();
    journal.table();
    const authority = journal.authority();
    const state = journal.state();
    if (authority && (!state || authority.root !== process.env.LETOPIS_EXPECT_WORLD_ID ||
        authority.signature !== signature || !present(path.join(data, stampedJournalGuard)))) {
      fail('checkpoint belongs to a different replay engine or synthetic world');
    }
    if (!authority && (state || journal.rows().length)) fail('unstamped journal requires the pinned previous engine');
    await journal.finishDrain();
    await journal.clearStaging();
    return journal;
  }

  async arm(world: string) {
    for (const name of journalGuards) {
      const guard = path.join(this.data, name);
      if (!existsSync(guard)) {
        const handle = await open(guard, 'wx');
        try { await handle.sync(); } finally { await handle.close(); }
      }
      await syncDir(this.data);
    }
    const base = JSON.stringify(await this.hashes());
    const state = this.state();
    if (state && (state.base !== base || state.drain)) fail('checkpoint changed outside the journal');
    this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO dev_journal_state VALUES(1,?,NULL)').run(base);
      this.db.prepare('INSERT OR IGNORE INTO dev_journal_engine VALUES(1,?,?,?)')
        .run(engineSignature(), process.env.LETOPIS_EXPECT_WORLD_ID!, world);
    });
  }

  commit(command: Command, result: string, applyChronicle: () => void) {
    if (this.full) fail('capacity reached');
    const seq = this.used + 1;
    const encoded = JSON.stringify(command);
    if (Buffer.byteLength(encoded) > 128 || Buffer.byteLength(result) > 512) fail('record too large');
    this.transaction(() => {
      applyChronicle();
      this.db.prepare('INSERT INTO dev_journal_commands VALUES(?,?,?)').run(seq, encoded, result);
    });
    this.used = seq;
  }

  async recover(earth: Simulation, mars: Simulation | null) {
    const rows = this.rows();
    if (rows.length && !this.state()) fail('missing committed base');
    // The real reader's initial publication clears this flag.
    for (const p of mars ? [earth, mars] : [earth]) {
      p.exploredDirty = false;
      // Initial bandViews() lazily initializes this only for older states
      // with a band culture reference and no serialized culture table.
      if (!p.s.cultures) {
        const band = p.s.bands.find(b => b.culture !== undefined);
        if (band) p.use().cultureStyle(band);
      }
    }
    earth.use();
    for (const [i, row] of rows.entries()) {
      if (row.seq !== i + 1) fail('nonconsecutive commands');
      const command = JSON.parse(row.command) as Command;
      let response;
      if (command.kind === 'tick' && Number.isSafeInteger(command.at)) mars = stepJournal(earth, mars, command.at);
      else if (command.kind === 'secret' && typeof command.mars === 'boolean' &&
               Number.isSafeInteger(command.at) && Number.isSafeInteger(command.k)) {
        const p = command.mars ? mars : earth;
        response = p?.use().findSecret(command.k, command.at);
        if (!response?.first) fail('inconsistent secret replay');
      } else fail('unsupported committed command');
      if (checkpointReceipt(earth, mars, response) !== row.result) fail('replayed receipt differs');
      for (const p of mars ? [earth, mars] : [earth]) {
        p.events = [];
        p.deadQueue = [];
        p.goneQueue = [];
        p.treeChanges = [];
        p.roadChanges = [];
        if (command.kind === 'tick') { p.exploredDirty = false; p.grew = null; }
      }
    }
    this.used = rows.length;
    return { count: rows.length, mars };
  }

  private async clearStaging() {
    for (const name of await readdir(this.data)) {
      if (/^dev-journal-(world|mars)\.json\.gz\.next(?:\.[0-9a-f-]{36}\.tmp)?$/.test(name)) {
        await rm(path.join(this.data, name), { force: true });
      }
    }
  }

  // The caller holds the owner queue only while the stream traverses live
  // objects. The public reader continues serving its last committed frame.
  async stage(earth: Simulation, mars: Simulation | null, legacy = false): Promise<Staged> {
    const state = this.state();
    if (!state || state.drain) fail('missing or busy committed base');
    const cutoff = this.used;
    await this.clearStaging();
    const target: Checkpoints = ['', null];
    try {
      for (const [i, p] of [earth, mars].entries()) {
        if (p) {
          const state = legacy ? p.use().serialize() : p.use().serializeJournal();
          target[i] = await writeWorld(this.next(planets[i]), state, true);
        }
      }
    } catch (error) {
      // No promotion intent exists yet. Release any completed first stage as
      // well as the second planet's partial output before pausing admission.
      await this.clearStaging();
      if (stagingSpaceError(error)) throw new JournalStageCapacityError('Dev journal has insufficient staging space');
      throw error;
    } finally { earth.use(); }
    return { base: state.base, cutoff, target };
  }

  // Hashing and file installation occur outside the owner queue. Commands
  // committed during this interval remain in the same SQLite journal.
  async promote(staged: Staged) {
    const state = this.state();
    if (!state || state.drain || state.base !== staged.base || staged.cutoff > this.used) fail('stale rebase boundary');
    const prior = JSON.parse(state.base) as Checkpoints;
    const verified = await this.verifyInstall(staged.target, prior, true);
    this.transaction(() => {
      this.db.prepare('UPDATE dev_journal_state SET drain=? WHERE id=1')
        .run(JSON.stringify({ target: staged.target, cutoff: staged.cutoff }));
    });
    await this.finishDrain(verified);
  }

  private async verifyInstall(target: Checkpoints, prior: Checkpoints, fresh: boolean, retired?: string) {
    const pending: Move[] = [];
    for (const [i, name] of planets.entries()) {
      const file = this.next(name), dest = path.join(this.data, name);
      if (target[i] === null) {
        if (present(file)) fail('unexpected staged planet during promotion');
        const retiredHash = prior[i];
        if (retiredHash === null) {
          if (present(dest)) fail('unexpected planet during promotion');
        } else {
          if (!retired || name !== MARS) fail('planet removal requires rollover');
          const archive = this.rolloverArchive(retired, MARS);
          if (present(dest)) {
            const staged = await verifyCheckpoint(dest);
            if (staged.sha256 !== retiredHash || present(archive)) fail('stale retiring Mars');
            pending.push({ file: dest, dest: archive, staged, source: null });
          } else if ((await verifyCheckpoint(archive)).sha256 !== retiredHash) fail('stale archived Mars');
        }
      } else if (fresh || present(file)) {
        const staged = await verifyCheckpoint(file);
        if (staged.sha256 !== target[i]) fail('staged checkpoint changed');
        const source = present(dest) ? await verifyCheckpoint(dest) : null;
        if ((source?.sha256 ?? null) !== prior[i]) fail('stale source checkpoint');
        pending.push({ file, dest, staged, source });
      } else if ((await verifyCheckpoint(dest)).sha256 !== target[i]) fail('damaged installed checkpoint');
    }
    return pending;
  }

  private rolloverArchive(world: string, name: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(world)) fail('invalid retired world');
    return path.join(this.data, 'archive', world + '-journal-' + name);
  }

  async rollover(previous: Simulation, next: Simulation, writeChronicle: () => void) {
    const state = this.state();
    if (!state || state.drain || this.used || !previous.extinct) fail('rollover requires a retired journal base');
    const prior = JSON.parse(state.base) as Checkpoints;
    const archive = this.rolloverArchive(previous.s.worldId, EARTH);
    if (!present(archive)) await copyWorldFile(path.join(this.data, EARTH), archive);
    if ((await verifyCheckpoint(archive)).sha256 !== prior[0]) fail('stale archived Earth');
    const target: Checkpoints = [await writeWorld(this.next(EARTH), next.use().serializeJournal(), true), null];
    const verified = await this.verifyInstall(target, prior, true, previous.s.worldId);
    this.transaction(() => {
      writeChronicle();
      this.db.prepare('UPDATE dev_journal_engine SET active=? WHERE id=1').run(next.s.worldId);
      this.db.prepare('UPDATE dev_journal_state SET drain=? WHERE id=1')
        .run(JSON.stringify({ target, cutoff: 0, retired: previous.s.worldId }));
    });
    await this.finishDrain(verified);
  }

  private async finishDrain(verified?: Awaited<ReturnType<Journal['verifyInstall']>>) {
    const state = this.state();
    if (!state?.drain) return;
    const intent = JSON.parse(state.drain) as Promotion | Checkpoints;
    const { target, cutoff, retired } = Array.isArray(intent)
      ? { target: intent, cutoff: this.rows().length } : intent;
    const prior = JSON.parse(state.base) as Checkpoints;
    if (target.length !== 2 || !target[0] || target.some(s => s !== null && !/^[0-9a-f]{64}$/.test(s)) ||
        !Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff > this.rows().length) {
      fail('invalid drain receipt');
    }
    // Recovery verifies disk independently. A live promotion reuses its
    // just-verified handles' seals and avoids reading both large files twice.
    if (retired && (cutoff !== 0 || this.rows().length || target[1] !== null ||
        (await verifyCheckpoint(this.rolloverArchive(retired, EARTH))).sha256 !== prior[0])) fail('invalid rollover receipt');
    const pending = verified ?? await this.verifyInstall(target, prior, false, retired);
    for (const entry of pending) {
      await assertCheckpointSeal(entry.file, entry.staged);
      if (entry.source) await assertCheckpointSeal(entry.dest, entry.source);
      else if (present(entry.dest)) fail('promotion destination unexpectedly exists');
    }
    for (const entry of pending) await rename(entry.file, entry.dest);
    if (retired) await syncDir(path.join(this.data, 'archive'));
    await syncDir(this.data);
    let remaining = 0;
    this.transaction(() => {
      const rows = this.rows();
      if (rows.some((row, i) => row.seq !== i + 1)) fail('nonconsecutive commands at promotion');
      this.db.prepare('DELETE FROM dev_journal_commands WHERE seq<=?').run(cutoff);
      const move = this.db.prepare('UPDATE dev_journal_commands SET seq=? WHERE seq=?');
      if (cutoff) for (const row of rows.slice(cutoff)) move.run(row.seq - cutoff, row.seq);
      this.db.prepare('UPDATE dev_journal_state SET base=?, drain=NULL WHERE id=1').run(JSON.stringify(target));
      remaining = rows.length - cutoff;
    });
    this.used = remaining;
  }

  verifyLegacyExport() {
    if (this.db.prepare("SELECT 1 FROM chronicle WHERE kind IN ('split','colony') LIMIT 1").get()) {
      fail('legacy startup would delete retained split or colony history');
    }
  }

  async releaseForLegacy() {
    if (this.state()?.drain || this.rows().length) fail('cannot disable with pending work');
    this.transaction(() => this.db.exec('DELETE FROM dev_journal_state; DELETE FROM dev_journal_engine'));
    for (const guard of journalGuards) {
      await rm(path.join(this.data, guard), { force: true });
      await syncDir(this.data);
    }
    this.db.close();
    this.ownerLock.close();
  }

  detach() { this.db.close(); }

  attach(store: Store) {
    this.db = store.db;
    this.table();
  }
}

// The persisted clock is only used if this tick creates Mars.
export function stepJournal(earth: Simulation, mars: Simulation | null, at: number) {
  earth.use().step();
  if (mars) mars.use().step();
  for (const voyage of earth.outbox) {
    mars ??= Simulation.newMars(earth, at);
    mars.use().receive(voyage);
  }
  earth.outbox = [];
  if (mars) {
    earth.use();
    for (const voyage of mars.outbox) earth.receive(voyage);
    mars.outbox = [];
  }
  earth.use();
  return mars;
}

export function checkpointReceipt(earth: Simulation, mars: Simulation | null, response: unknown = null) {
  return JSON.stringify({ planets: [earth, mars].map(p => p && [p.s.worldId, p.s.tick, p.s.rng, p.s.nextEventId]), response });
}

export async function openDevJournal(data: string, drainOnly: boolean) {
  const journal = await Journal.open(data);
  const loaded = await loadPlanets(data, true, journal.baseForLoad());
  if (loaded.fresh || loaded.finish) fail('unexpected startup repair or world creation');
  await journal.arm(loaded.earth.s.worldId);
  const { count, mars } = await journal.recover(loaded.earth, loaded.mars);
  loaded.mars = mars;
  journal.verifyActive(loaded.earth, mars);
  if (drainOnly) {
    journal.verifyLegacyExport();
    await journal.promote(await journal.stage(loaded.earth, loaded.mars, true));
    await journal.releaseForLegacy();
    return null;
  }
  if (count) console.log('Dev journal replayed', count, 'commands at tick', loaded.earth.s.tick);
  journal.detach();
  return { journal, loaded };
}
