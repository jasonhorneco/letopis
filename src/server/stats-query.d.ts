import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

interface Statistics {
  first: number;
  last: number;
  rows: Record<string, SQLOutputValue>[];
}

export function readStats(db: DatabaseSync, world: string, from?: number, to?: number, span?: number): Statistics;
export function openStatsReader(file: string): (world: string, params: URLSearchParams) => Statistics;
