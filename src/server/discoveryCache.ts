import type { ChronicleEntry, Discovery } from '../shared/types';
import type { Simulation } from './sim/sim';
import { TECHS } from './sim/tech';

type Row = { id: number; importance: number; text: string; year: number; person: number | null };
type State = Pick<Simulation['s'], 'worldId' | 'firsts'>;

function resolve(firsts: NonNullable<State['firsts']>, rows: Row[]): Discovery[] {
  const out: Discovery[] = [];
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

// The owner appends firsts and replaces entire state objects on world changes.
// Mirror only discovery rows, including replacements and retention deletions.
export class DiscoveryCache {
  private worlds = new WeakMap<State, { rows: Map<number, Row>; count: number; result?: Discovery[] }>();
  constructor(private load: (world: string) => Row[]) {}

  prime(state: State) {
    if (!this.worlds.has(state)) {
      const rows = (state.firsts?.length ?? 0) >= TECHS.length ? [] : this.load(state.worldId);
      this.worlds.set(state, { rows: new Map(rows.map(r => [r.id, r])), count: -1 });
    }
    return this.read(state)!;
  }

  read(state: State) {
    const w = this.worlds.get(state);
    if (!w) return undefined;
    const firsts = state.firsts ?? [];
    if (!w.result || w.count !== firsts.length) {
      const legacy = firsts.length < TECHS.length ? [...w.rows.values()].sort((a, b) => a.id - b.id) : [];
      w.result = resolve(firsts, legacy);
      w.count = firsts.length;
    }
    return w.result;
  }

  written(state: State, events: ChronicleEntry[]) {
    const w = this.worlds.get(state);
    if (!w) return;
    for (const e of events) {
      if (e.kind === 'discovery') {
        w.rows.set(e.id, { id: e.id, importance: e.importance, text: e.text, year: Math.floor(e.year), person: e.personId ?? null });
        w.result = undefined;
      } else if (w.rows.delete(e.id)) w.result = undefined;
    }
  }

  pruned(state: State, year: number) {
    const w = this.worlds.get(state);
    if (!w) return;
    for (const r of w.rows.values()) if (r.importance != null && r.year != null && r.importance < 3 && r.year < year) {
      w.rows.delete(r.id);
      w.result = undefined;
    }
  }
}
