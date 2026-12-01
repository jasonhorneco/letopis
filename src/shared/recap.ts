import type { ChronicleEntry } from './types';

export const RECAP_LIMIT = 200;
export interface RecapResponse {
  world: string;
  events: ChronicleEntry[];
  truncated: boolean;
}

const SETTLEMENT_KINDS = new Set(['settle', 'colony', 'merge', 'extinct']);
const DISASTER_KINDS = new Set(['flood', 'drought', 'epidemic']);

export function recapHighlights(events: readonly ChronicleEntry[], seen: number): ChronicleEntry[] {
  const ids = new Set<number>(), stories = new Set<string>(), places = new Set<string>();
  const highlights: ChronicleEntry[] = [];
  for (const event of events.slice(0, RECAP_LIMIT)) {
    if (!Number.isSafeInteger(event.id) || event.id <= seen || ids.has(event.id)) continue;
    ids.add(event.id);
    if (event.importance !== 2 && event.importance !== 3) continue;
    const settlement = SETTLEMENT_KINDS.has(event.kind);
    // Severity alone does not establish a lasting consequence. Use the recorded death toll.
    const deadlyDisaster = DISASTER_KINDS.has(event.kind) && event.importance === 3
      && Number(event.text.match(/(?:^|[.!?]\s+)Загинаха (\d+) души:/u)?.[1]) >= 20;
    if (event.kind !== 'discovery' && !settlement && !deadlyDisaster) continue;
    const story = `${event.kind}:${event.text.trim().replace(/\s+/g, ' ')}`;
    const place = settlement && Number.isSafeInteger(event.bandId) && Number.isSafeInteger(event.tick)
      ? `${event.bandId}:${event.tick}` : null;
    if (stories.has(story) || (place && places.has(place))) continue;
    stories.add(story);
    if (place) places.add(place);
    highlights.push(event);
  }
  return highlights.sort((a, b) => b.importance - a.importance || b.id - a.id).slice(0, 3);
}
