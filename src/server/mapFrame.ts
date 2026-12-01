import type { Simulation } from './sim/sim';
import type { readStats } from './stats-query.js';
import type { Store } from './db';
import { movingOf, snapshotFor, tickFor, viewFor, type View } from './views';
import type { ChronicleEntry, Discovery, WorldInfo } from '../shared/types';

export function planetFrame(sm: Simulation, speed: number, events: ChronicleEntry[], store: Store,
  infoFor: (sm: Simulation, view: View) => WorldInfo, discoveries: Discovery[] | undefined, stats: Record<500 | 1000, ReturnType<typeof readStats>>) {
  const time = sm.timeInfo(speed);
  const common = movingOf(sm, []);
  const maps = (sm.s.grid?.open ?? ['all']).map(key => {
    const view = viewFor(sm, key);
    const snap = snapshotFor(sm, view, time, common);
    const delta = tickFor(sm, view, { time, population: snap.population, events }, common, sm.exploredDirty, sm.treeChanges, sm.roadChanges);
    return { view, world: infoFor(sm, view), snap, delta };
  });
  return { id: sm.s.worldId, maps, discoveries, recent: store.chronicle(sm.s.worldId, { limit: 120 }),
    rows: sm.packedPersonRows(), heroes: sm.heroes(), famous: sm.famousList(),
    secrets: { found: sm.secretFinds() }, stats };
}

export type PlanetFrame = ReturnType<typeof planetFrame>;
export interface PublishedFrame {
  earth: PlanetFrame;
  mars: PlanetFrame | null;
  grew: Simulation['grew'];
}

export type SecretUpdate = { secretUpdate: { red: boolean; world: string; found: ReturnType<Simulation['secretFinds']> } };
