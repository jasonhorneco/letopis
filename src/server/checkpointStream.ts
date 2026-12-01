import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, statfs } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';

const streamChunk = 64 * 1024;
const freeSpaceInterval = 8 * 1024 * 1024;
// Keep space for journal/Chronicle writes and filesystem metadata. The
// filesystem's available blocks, not the checkpoint size, limit staging.
const reserve = 16n * 1024n * 1024n;

export class JournalStageCapacityError extends Error {}

export function stagingSpaceError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return error instanceof JournalStageCapacityError || code === 'ENOSPC' || code === 'EDQUOT';
}

async function writableBytes(directory: string): Promise<bigint> {
  const fs = await statfs(directory, { bigint: true });
  return fs.bavail * fs.bsize - reserve;
}

/** A single pass over compressed output, without retaining emitted chunks. */
export async function stageChecksum(file: string) {
  const directory = path.dirname(file);
  let room = await writableBytes(directory);
  if (room <= 0n) throw new JournalStageCapacityError('Dev journal has insufficient staging space');
  const hash = createHash('sha256');
  let checkAfter = freeSpaceInterval;
  const stream = new Transform({
    readableHighWaterMark: streamChunk,
    writableHighWaterMark: streamChunk,
    transform(chunk: Buffer, _encoding, callback) {
      // Earlier chunks can still be awaiting filesystem writes. Conservatively
      // subtract one bounded output window when refreshing free space.
      const accept = () => {
        room -= BigInt(chunk.length);
        if (room < 0n) return callback(new JournalStageCapacityError('Dev journal has insufficient staging space'));
        checkAfter -= chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      };
      if (checkAfter > 0) return accept();
      void writableBytes(directory).then(available => {
        room = available - BigInt(2 * streamChunk);
        checkAfter = freeSpaceInterval;
        accept();
      }, callback);
    },
  });
  return { stream, digest: () => hash.digest('hex') };
}

type CheckpointStat = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
export type CheckpointSeal = CheckpointStat & { sha256: string };

function sameFile(a: CheckpointStat, b: CheckpointStat): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export async function assertCheckpointSeal(file: string, seal: CheckpointSeal) {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || !sameFile(info, seal)) throw new Error('Checkpoint changed after verification: ' + file);
}

/** Verification hashes the full compressed byte stream using fixed buffers. */
export async function verifyCheckpoint(file: string): Promise<CheckpointSeal> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error('Not a regular checkpoint: ' + file);
    const hash = createHash('sha256');
    let bytes = 0n;
    for await (const chunk of handle.createReadStream({ highWaterMark: streamChunk, autoClose: false })) {
      bytes += BigInt(chunk.length);
      hash.update(chunk);
    }
    const after = await handle.stat({ bigint: true });
    if (bytes !== before.size || !sameFile(before, after)) throw new Error('Checkpoint changed during verification: ' + file);
    const { dev, ino, size, mtimeNs, ctimeNs } = after;
    const seal = { dev, ino, size, mtimeNs, ctimeNs, sha256: hash.digest('hex') };
    await assertCheckpointSeal(file, seal);
    return seal;
  } finally {
    await handle.close();
  }
}
