import { Graphics } from 'pixi.js';
import type { BandView, ChronicleEntry, WorldInfo } from '../shared/types';
import type { WorldRenderer } from './render';

type LayerMode = 'off' | 'influence' | 'kingdoms';
interface MapGrid { w: number; h: number }
type MapGeometry = Pick<WorldRenderer, 'explored' | 'walkable' | 'tileTop' | 'bandTech'> & { info: MapGrid };
interface Site { x: number; y: number; band: BandView; capital: boolean }
interface InfluenceTile { id: number; depth: number }
type Footprint = Map<number, InfluenceTile>;
type Line = [number, number, number, number];
type Mask = Uint8Array | null;
type OutlineGraphics = Pick<Graphics, 'beginPath' | 'moveTo' | 'lineTo' | 'stroke'>;
type MarkerGraphics = Pick<Graphics, 'beginPath' | 'poly' | 'stroke' | 'circle' | 'fill'>;
interface SpectatorOptions {
  renderer: WorldRenderer;
  tileWidth: number;
  tileHeight: number;
  decode: (encoded: string) => Uint8Array;
  catalog: readonly (readonly [id: string, name: string, ...metadata: unknown[]])[];
  translate: (bg: string, en: string, de: string) => string;
  escape: (text: string) => string;
  techName: (id: string, name: string) => string;
  bandName: (band: BandView) => string;
  year: (year: number) => string;
  eventText: (event: ChronicleEntry) => string;
  getBands: () => readonly BandView[];
  getFeed: () => readonly ChronicleEntry[];
  openCard: (html: string) => void;
}

// Read-only spectator overlay. All inputs are already in the viewer's frame or Chronicle.
const SETTLEMENT_BINS = 16;
const MARKER_BINS = 24;
const INFLUENCE_STEPS = 3;
const HOLDER_LIST_LIMIT = 12;
const TRANSFER_LIMIT = 4;
const CARDINAL = [[1, 0], [0, 1], [-1, 0], [0, -1]];

function exploredLand(renderer: MapGeometry, closed: Mask, x: number, y: number) {
  const { w, h } = renderer.info;
  if (x < 0 || y < 0 || x >= w || y >= h) return false;
  const index = y * w + x;
  return !!renderer.explored[index] && !closed?.[index] && renderer.walkable(x, y);
}

// The smallest ID wins each spatial bin, with capitals preferred in membership view.
function keepSample(samples: Map<number, Site>, { w, h }: MapGrid, bins: number, x: number, y: number, band: BandView, capital = false) {
  const bin = Math.floor(y * bins / h) * bins + Math.floor(x * bins / w);
  const prior = samples.get(bin);
  if (!prior || (capital && !prior.capital) || (capital === prior.capital && band.id < prior.band.id)) {
    samples.set(bin, { x, y, band, capital });
  }
}

function influenceTiles(renderer: MapGeometry, closed: Mask, sites: Iterable<Site>): Footprint {
  const { w } = renderer.info;
  const tiles: Footprint = new Map();
  for (const { x, y, band } of sites) {
    const visited = new Set([y * w + x]);
    const queue = [[x, y, 0]];
    for (let i = 0; i < queue.length; i++) {
      const [cx, cy, depth] = queue[i];
      const key = cy * w + cx;
      const previous = tiles.get(key);
      if (!previous || depth < previous.depth || (depth === previous.depth && band.id < previous.id)) {
        tiles.set(key, { id: band.id, depth });
      }
      if (depth === INFLUENCE_STEPS) continue;
      for (const [dx, dy] of CARDINAL) {
        const nx = cx + dx, ny = cy + dy, key = ny * w + nx;
        if (visited.has(key) || !exploredLand(renderer, closed, nx, ny)) continue;
        visited.add(key);
        queue.push([nx, ny, depth + 1]);
      }
    }
  }
  return tiles;
}

export function collectSpectator(renderer: MapGeometry, closed: Mask, bands: readonly BandView[], mode: LayerMode, tech: string) {
  const sites = new Map<number, Site>(), members = new Map<number, Site>(), holders = new Map<number, Site>();
  const holderList: BandView[] = [];
  let siteCount = 0, memberCount = 0, holderCount = 0;
  for (const band of bands) {
    if (!Number.isSafeInteger(band.id) || band.id < 1 || !Number.isFinite(band.x) || !Number.isFinite(band.y)) continue;
    const x = Math.round(band.x), y = Math.round(band.y);
    if (!exploredLand(renderer, closed, x, y)) continue;
    if (mode === 'influence' && band.settled) {
      siteCount++;
      keepSample(sites, renderer.info, SETTLEMENT_BINS, x, y, band);
    }
    const kingdom = band.kingdom;
    if (mode === 'kingdoms' && kingdom && Number.isSafeInteger(kingdom.id) && Number.isInteger(kingdom.color)) {
      memberCount++;
      keepSample(members, renderer.info, MARKER_BINS, x, y, band, kingdom.capital);
    }
    // updateBands has already built this Set index for the current map frame.
    if (tech && renderer.bandTech.get(band.id)?.has(tech)) {
      holderCount++;
      if (holderList.length < HOLDER_LIST_LIMIT) holderList.push(band);
      keepSample(holders, renderer.info, MARKER_BINS, x, y, band);
    }
  }
  return { tiles: influenceTiles(renderer, closed, sites.values()), members, holders, holderList, holderCount,
    sampled: sites.size < siteCount || members.size < memberCount || holders.size < holderCount };
}

export function recordedTransfers(feed: readonly ChronicleEntry[], canonicalName: string | null) {
  if (!canonicalName) return [];
  const transfers: ChronicleEntry[] = [];
  const seen = new Set<number>();
  for (const event of feed.slice(0, 300)) {
    if (event.kind !== 'learn' || !Number.isSafeInteger(event.id) || seen.has(event.id) ||
        event.bandId === undefined || !Number.isSafeInteger(event.bandId) || event.bandId < 1 || !Number.isFinite(event.year)) continue;
    if (typeof event.text !== 'string' || event.text.match(/ научи „([^“]+)“ от /u)?.[1] !== canonicalName) continue;
    if (!Array.isArray(event.refs)) continue;
    const sources = new Set(event.refs.map(ref => ref?.b));
    const [source] = sources;
    if (sources.size !== 1 || source === undefined || !Number.isSafeInteger(source) || source < 1 || source === event.bandId) continue;
    seen.add(event.id);
    transfers.push(event);
    if (transfers.length === TRANSFER_LIMIT) break;
  }
  return transfers;
}

// Each shared edge is emitted once. Grid vertices are shared even across elevation steps.
export function* influenceEdges(tiles: Footprint, { w, h }: MapGrid): Generator<Line> {
  const corners = [[1, 0], [1, 1], [0, 1], [0, 0]];
  for (const [tile, owner] of tiles) {
    const x = tile % w, y = Math.floor(tile / w);
    for (const [i, [dx, dy]] of CARDINAL.entries()) {
      const nx = x + dx, ny = y + dy;
      const neighbor = nx >= 0 && nx < w && ny >= 0 && ny < h ? tiles.get(ny * w + nx) : undefined;
      if (neighbor && neighbor.id <= owner.id) continue;
      const [ax, ay] = corners[i], [bx, by] = corners[(i + 1) % 4];
      yield [x + ax, y + ay, x + bx, y + by];
    }
  }
}

export function drawInfluence(graphics: OutlineGraphics, renderer: MapGeometry, tiles: Footprint, tw: number, th: number) {
  if (!tiles.size) return;
  const { w, h } = renderer.info;
  const vertices = new Map<number, { x: number; y: number }>();
  function vertex(vx: number, vy: number) {
    const key = vy * (w + 1) + vx;
    const cached = vertices.get(key);
    if (cached) return cached;
    let px = 0, py = 0, count = 0;
    // Average the adjoining footprint tiles only. An unseen or water tile supplies no height.
    for (let y = Math.max(0, vy - 1); y < Math.min(h, vy + 1); y++) {
      for (let x = Math.max(0, vx - 1); x < Math.min(w, vx + 1); x++) {
        if (!tiles.has(y * w + x)) continue;
        const top = renderer.tileTop(x, y);
        px += top.x + (vx - x - vy + y) * tw / 2;
        py += top.y + (vx - x + vy - y - 1) * th / 2;
        count++;
      }
    }
    const point = { x: px / count, y: py / count };
    vertices.set(key, point);
    return point;
  }
  const edges = [...influenceEdges(tiles, renderer.info)]
    .map(([ax, ay, bx, by]) => [vertex(ax, ay), vertex(bx, by)]);
  for (const [color, width] of [[0x111726, 4], [0xb8fff2, 2]]) {
    graphics.beginPath();
    for (const [a, b] of edges) graphics.moveTo(a.x, a.y).lineTo(b.x, b.y);
    graphics.stroke({ color, width, cap: 'round' });
  }
}

export function drawMarkers(graphics: MarkerGraphics, renderer: MapGeometry, members: Map<number, Site>, holders: Map<number, Site>) {
  for (const { x, y, band, capital } of members.values()) {
    const p = renderer.tileTop(x, y);
    if (!band.kingdom) continue;
    const color = band.kingdom.color;
    const diamond = [p.x + 10, p.y, p.x, p.y + 5, p.x - 10, p.y, p.x, p.y - 5];
    graphics.beginPath().poly(diamond).stroke({ color: 0x111726, width: 3 });
    graphics.beginPath().poly(diamond).stroke({ color, width: 1.6 });
    if (capital) graphics.beginPath().circle(p.x, p.y, 2).fill(color);
  }
  if (!holders.size) return;
  const points = [...holders.values()].map(({ x, y }) => renderer.tileTop(x, y));
  for (const [color, width] of [[0x111726, 3.5], [0xffdf83, 1.7]]) {
    graphics.beginPath();
    for (const p of points) graphics.circle(p.x, p.y, 6);
    graphics.stroke({ color, width });
  }
}

export function createSpectator({ renderer, tileWidth, tileHeight, decode, catalog, translate: t,
  escape: esc, techName, bandName, year, eventText, getBands, getFeed, openCard }: SpectatorOptions) {
  const names = new Map(catalog.map(([id, name]) => [id, name] as const));
  const nameCounts = new Map<string, number>();
  for (const name of names.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  let mode: LayerMode = 'off';
  let tech = '', task = 0;
  let terrain: Graphics | undefined, markers: Graphics | undefined;
  let map: WorldInfo | undefined, closed: Mask = null;
  let lastSummary: HTMLElement | undefined, lastHTML: string | undefined;
  const enabled = () => mode !== 'off' || !!tech;

  const menuButton = document.createElement('button');
  menuButton.type = 'button';
  menuButton.className = 'btn';
  menuButton.textContent = t('Карта и знания', 'Map layers & technology', 'Karte und Wissen');
  menuButton.onclick = () => openPanel();

  function updateSummary(data: ReturnType<typeof collectSpectator> | null) {
    const summary = document.getElementById('spectatorSummary');
    if (!summary || summary.closest<HTMLElement>('#card')?.hidden) return;
    const label = mode === 'influence'
      ? t('Очертанията показват приблизително влияние около селищата.', 'Outlines show approximate influence near settlements.', 'Die Umrisse zeigen den ungefähren Einfluss um Siedlungen.')
      : mode === 'kingdoms'
        ? t('Ромбовете показват членство в царство. Точката отбелязва столица. Селището показва името на царството.', 'Diamonds mark recorded kingdom membership. A center dot marks a capital. Open a settlement to see its kingdom name.', 'Rauten zeigen die Zugehörigkeit zu einem Königreich. Ein Punkt markiert die Hauptstadt. Der Name des Königreichs steht bei der Siedlung.') : '';
    const neutral = t('Неоцветените места не показват собственост.', 'Unmarked land has no ownership indicated.', 'Unmarkiertes Land zeigt keinen Besitz an.');
    const sampled = data?.sampled ? t('При гъсто заселване част от знаците са пропуснати.', 'Some marks are omitted where settlements are dense.', 'In dicht besiedelten Gebieten fehlen einige Markierungen.') : '';
    let html = label ? `<p class="muted">${label} ${neutral}</p>` : '';
    if (tech && data) {
      const count = data.holderCount;
      const holders = t(`Групи с това знание в този изглед (${count})`, `Groups holding this technology in this view (${count})`, `Gruppen mit diesem Wissen in dieser Ansicht (${count})`);
      const list = data.holderList.map(band => `<li><a class="ref" href="#" data-band="${band.id}">${esc(bandName(band))}</a></li>`).join('');
      const name = names.get(tech);
      const transfers = recordedTransfers(getFeed(), name && nameCounts.get(name) === 1 ? name : null);
      html += `<p>${holders}</p>${count ? `<ul>${list}</ul>` : ''}`;
      if (count > HOLDER_LIST_LIMIT) html += `<p class="muted">${t('Списъкът показва до 12 групи.', 'The list shows up to 12 groups.', 'Die Liste zeigt bis zu 12 Gruppen.')}</p>`;
      html += `<h3>${t('Скорошни предавания в летописа', 'Recent recorded transfers', 'Kürzlich verzeichnete Weitergaben')}</h3>`;
      html += transfers.length ? `<ul>${transfers.map(event => `<li><time>${esc(year(event.year))}</time> · ${esc(eventText(event))}</li>`).join('')}</ul>`
        : `<p class="muted">${t('В скорошния летопис няма потвърдено предаване.', 'No transfer verified in the recent Chronicle.', 'In der jüngsten Chronik ist keine Weitergabe bestätigt.')}</p>`;
    }
    if (sampled) html += `<p class="muted">${sampled}</p>`;
    if (summary !== lastSummary || html !== lastHTML) {
      lastSummary = summary;
      lastHTML = html;
      summary.innerHTML = html;
    }
  }

  function redraw() {
    if (task) cancelAnimationFrame(task);
    task = 0;
    renderer.realmLayer.visible = !enabled();
    if (!enabled() || !renderer.info) {
      terrain?.clear();
      markers?.clear();
      updateSummary(null);
      return;
    }
    if (!terrain || !markers) {
      terrain = new Graphics();
      markers = new Graphics();
      terrain.eventMode = markers.eventMode = 'none';
      renderer.spectatorLayers = [terrain, markers];
      renderer.world.addChildAt(terrain, renderer.world.getChildIndex(renderer.objLayer));
      renderer.world.addChildAt(markers, renderer.world.getChildIndex(renderer.fogLayer));
    }
    if (map !== renderer.info) {
      map = renderer.info;
      closed = map.closed ? decode(map.closed) : null;
    }
    const data = collectSpectator(renderer, closed, getBands(), mode, tech);
    terrain.clear();
    markers.clear();
    drawInfluence(terrain, renderer, data.tiles, tileWidth, tileHeight);
    drawMarkers(markers, renderer, data.members, data.holders);
    updateSummary(data);
  }

  function frameChanged() {
    if (enabled() && !task) task = requestAnimationFrame(redraw);
  }

  function button(id: string | undefined, caption: string) {
    return id !== undefined && names.has(id) ? `<button type="button" class="btn" data-spectator-tech="${esc(id)}">${esc(caption)}</button>` : '';
  }

  function openPanel() {
    const options = [...names].map(([id, name]) => [id, techName(id, name)]).sort((a, b) => a[1].localeCompare(b[1]));
    openCard(`<section aria-labelledby="spectatorTitle"><h2 id="spectatorTitle">${esc(menuButton.textContent)}</h2>
      <label for="spectatorMode">${t('Слой на картата', 'Map layer', 'Kartenebene')}</label>
      <select class="btn ghost" id="spectatorMode"><option value="off">${t('Изключен', 'Off', 'Aus')}</option><option value="influence">${t('Влияние на селищата', 'Settlement influence', 'Einfluss der Siedlungen')}</option><option value="kingdoms">${t('Членство в царство', 'Kingdom membership', 'Königreichszugehörigkeit')}</option></select>
      <label for="spectatorTech">${t('Покажи кой знае', 'Highlight holders of', 'Wissensträger markieren')}</label>
      <select class="btn ghost" id="spectatorTech"><option value="">${t('Без избрано знание', 'No technology selected', 'Kein Wissen ausgewählt')}</option>${options.map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('')}</select>
      <div id="spectatorSummary" aria-live="polite"></div></section>`);
    const modeSelect = document.querySelector<HTMLSelectElement>('#spectatorMode')!;
    const techSelect = document.querySelector<HTMLSelectElement>('#spectatorTech')!;
    modeSelect.value = mode;
    techSelect.value = tech;
    modeSelect.onchange = () => { mode = modeSelect.value as LayerMode; redraw(); };
    techSelect.onchange = () => { tech = techSelect.value; redraw(); };
    redraw();
    modeSelect.focus();
  }

  document.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const id = event.target.closest<HTMLButtonElement>('[data-spectator-tech]')?.dataset.spectatorTech;
    if (!id || !names.has(id)) return;
    tech = id;
    openPanel();
  });

  return { menuButton, frameChanged, button };
}
