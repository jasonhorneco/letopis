import { Application } from 'pixi.js';
import { Atlas, WorldRenderer, iso, TW, TH } from './render';
import { Soundscape } from './sound';
import { Music } from './music';
import { createSpectator } from './spectator';
import { RECAP_LIMIT, recapHighlights, type RecapResponse } from '../shared/recap';

/** quiet music of the age (set up with the sound panel further down) */
const music = new Music();
import {
  BandView, ChronicleEntry, Discovery, FamilyTree, GoneBand, TreeNode, PersonDetail, PersonRow, SnapshotMessage, TASKS, TASK_NAMES, TickMessage, WorldInfo, b64decode,
} from '../shared/types';
import { SECRET_COUNT, SECRET_KINDS, SecretFind, SecretSpot } from '../shared/secrets';
import { FAMOUS, Famous, famousByName, fameRole, famousDeath } from '../shared/famous';
import { ERAS_BG, ERAS_EN, ERA_GATE, TECH_DESC, TECH_LIST } from '../shared/i18n';
import { ERAS_DE, TECH_DESC_DE, bandTextCaseDe } from '../shared/i18n-de';
import { isWoman } from '../shared/people-l10n';
import type { Lang } from '../shared/i18n';
import { hasNews, helpWindowHtml } from './help';
import { initApp } from './app';
import { realPeople, shortNum } from '../shared/people';
import {
  B, BL, CAUSE, CHIEF, DE, DEED, EN, ERA, L3, LANG, LOCALE, GENE, HERO, P, SECRET_KIND, T, TASK, TECH, TECH_ID, TITLE, VILLAGE, fmtYear, monthName, num, refName, setLang, translatePage,
} from './lang';

translatePage();

// ---------- small helpers ----------

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function store<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
function save(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* private mode */
  }
}

/** '/mars' when watching the second world: every question to the server goes there */
const pageRoot = new URL('.', import.meta.url);
const BASE = pageRoot.pathname.endsWith('/mars/') ? '/mars' : '';
const earthRoot = BASE ? new URL('../', pageRoot) : pageRoot;
/** the Earth can grow by whole maps: this page shows the whole world ('all') or one map ('gx,gy') */
let viewMap = BASE ? 'all' : store<string>('letopis.view', 'all');
/** questions about places on the map carry the view, so the server answers in its coordinates */
const viewed = (path: string) => (/^\/api\/(world|map-frame|band\/|person\/)/.test(path) && viewMap !== 'all' ? `${path}${path.includes('?') ? '&' : '?'}map=${viewMap}` : path);
async function api<T>(path: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(new URL(viewed(path).slice(1), pageRoot), { signal });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json() as Promise<T>;
}
interface InitialFrame {
  world: WorldInfo;
  snap: SnapshotMessage;
  recent?: ChronicleEntry[];
}

// Fetch the coherent, resident-free frame while the sprites load.
const early = api<InitialFrame>('/api/map-frame', AbortSignal.timeout(6500))
  .then(frame => frame?.world?.worldId && frame.snap?.peopleDeferred ? frame : null).catch(() => null);

// ---------- state ----------

let kids = store('letopis.kids', false);
let tour = store('letopis.tour', false);
let bands: BandView[] = [];
let people: PersonRow[] = [];
let worldId = '';
let displayedTick = -1;
let worldStartedAt: number;
let info: WorldInfo;
let lastEventId = 0;
let tickMs = 10000;
let lastTickAt = performance.now();
const feed: ChronicleEntry[] = [];

// ---------- pixi ----------

const app = new Application();
await app.init({
  resizeTo: window,
  background: '#0d1424',
  antialias: true,
  preference: 'webgl',
  resolution: Math.min(2, window.devicePixelRatio || 1),
  autoDensity: true,
});
$('#stage').appendChild(app.canvas);
const atlas = await Atlas.load('sprites', __BUILD__);
const r = new WorldRenderer(app, atlas);
r.peopleLayer.sortableChildren = true;
const spectator = createSpectator({
  renderer: r, tileWidth: TW, tileHeight: TH, decode: b64decode,
  catalog: TECH_LIST, translate: T, escape: esc, techName: TECH_ID,
  bandName: (band) => band.settlementName ? VILLAGE(band.settlementName) : B(band.name),
  year: fmtYear, eventText: evText, getBands: () => bands, getFeed: () => feed, openCard,
});

// ---------- camera ----------

const cam = { x: 0, y: 0, zoom: 1, tx: 0, ty: 0, tz: 1 };
let overviewUntilInteraction = false;
let zoomChangedAt = -Infinity;

function noteZoom() {
  overviewUntilInteraction = false;
  zoomChangedAt = performance.now();
}
/** person the camera follows; the card stays beside the selected person */
let follow: number | null = null;
let cardPos: { x: number; y: number } | null = null;
let cardSide: 'left' | 'right' = 'left';
function applyCam() {
  r.world.scale.set(cam.zoom);
  r.world.position.set(app.screen.width / 2 - cam.x * cam.zoom, app.screen.height / 2 - cam.y * cam.zoom);
}
function lookAt(x: number, y: number, zoom?: number, instant = false) {
  if (!instant) overviewUntilInteraction = false;
  const p = r.tileTop(x, y);
  cam.tx = p.x;
  cam.ty = p.y;
  if (zoom) cam.tz = zoom;
  if (instant) { cam.x = cam.tx; cam.y = cam.ty; cam.zoom = cam.tz; }
}

let dragging = false, moved = 0, last = { x: 0, y: 0 };
/** four more 1.4x steps in than before (4): close enough to see faces */
const MAX_ZOOM = 4 * 1.4 ** 4;
const pointers = new Map<number, { x: number; y: number }>();
let pinchDist = 0;
/** after a pinch the map stays put until every finger is up: the last finger must not drag it */
let pinched = false;
const canvas = app.canvas;
canvas.addEventListener('pointerdown', (e) => {
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  canvas.setPointerCapture(e.pointerId);
  dragging = true; moved = 0; last = { x: e.clientX, y: e.clientY };
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    pinched = true;
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const rect = canvas.getBoundingClientRect();
    if (pinchDist > 0) zoomBy(d / pinchDist, (a.x + b.x) / 2 - rect.left, (a.y + b.y) / 2 - rect.top);
    pinchDist = d;
    moved += 10;
    return;
  }
  if (!dragging || pinched) return;
  const dx = e.clientX - last.x, dy = e.clientY - last.y;
  moved += Math.abs(dx) + Math.abs(dy);
  cam.x -= dx / cam.zoom; cam.y -= dy / cam.zoom;
  cam.tx = cam.x; cam.ty = cam.y;
  last = { x: e.clientX, y: e.clientY };
  if (moved > 6) { overviewUntilInteraction = false; stopTour(); follow = null; }
});
/** a quick second tap zooms in there; a single tap still picks, a moment later */
let lastTap = { t: 0, x: 0, y: 0 }, tapTimer = 0;
const tap = (e: PointerEvent) => {
  if (e.pointerType !== 'touch') { pick(e.clientX, e.clientY); return; }
  const now = performance.now();
  if (now - lastTap.t < 300 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
    clearTimeout(tapTimer);
    lastTap.t = 0;
    const rect = canvas.getBoundingClientRect();
    stopTour(); follow = null;
    zoomBy(1.8, e.clientX - rect.left, e.clientY - rect.top);
    return;
  }
  lastTap = { t: now, x: e.clientX, y: e.clientY };
  const { clientX, clientY } = e;
  tapTimer = window.setTimeout(() => pick(clientX, clientY), 260);
};
const endPointer = (e: PointerEvent) => {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchDist = 0;
  if (dragging && moved < 6 && pointers.size === 0 && !pinched) tap(e);
  if (pointers.size === 0) { dragging = false; pinched = false; }
};
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX - rect.left, e.clientY - rect.top);
}, { passive: false });
/** zoom keeping the point under the cursor (or between the fingers) in place */
function zoomBy(f: number, sx = app.screen.width / 2, sy = app.screen.height / 2) {
  noteZoom();
  const z0 = cam.zoom;
  const z1 = Math.max(0.18, Math.min(MAX_ZOOM, z0 * f));
  const W = app.screen.width, H = app.screen.height;
  if (follow === null) {
    const wx = cam.x + (sx - W / 2) / z0, wy = cam.y + (sy - H / 2) / z0;
    cam.x = cam.tx = wx - (sx - W / 2) / z1;
    cam.y = cam.ty = wy - (sy - H / 2) / z1;
  }
  cam.zoom = cam.tz = z1;
}
$('#zoomIn').onclick = () => { noteZoom(); cam.tz = Math.min(MAX_ZOOM, cam.tz * 1.4); };
$('#zoomOut').onclick = () => { noteZoom(); cam.tz = Math.max(0.18, cam.tz / 1.4); };

function pick(sx: number, sy: number) {
  const wx = (sx - r.world.x) / cam.zoom, wy = (sy - r.world.y) / cam.zoom;
  // nearest person
  let best: number | null = null, bd = 14 / Math.max(0.6, cam.zoom) + 6;
  if (cam.zoom > 0.45) {
    for (const [id, p] of r.people) {
      const d = Math.hypot(p.c.x - wx, p.c.y - 5 - wy);
      if (d < bd) { bd = d; best = id; }
    }
  }
  if (best !== null) return showPerson(best);
  const secret = r.pickSecret(wx, wy);
  if (secret) return showSecret(secret);
  // a click on the map next to nobody closes the person card
  if (r.selectedId !== null) return closeCard();
  let bestBand: BandView | null = null, bb = 40;
  for (const b of bands) {
    const p = r.tileTop(b.x, b.y);
    const d = Math.hypot(p.x - wx, p.y - wy);
    if (d < bb) { bb = d; bestBand = b; }
  }
  if (bestBand) showBand(bestBand);
  else closeCard();
}

// ---------- network ----------

function bandColors(): Map<number, number> {
  return new Map(bands.map((b) => [b.id, b.color]));
}

/** the number of the real world in that year; every village shows its share of it */
let realNums = store('letopis.realNums', false);
function setScale(year: number, population: number) {
  r.popScale = BASE || !population || !realNums ? 1 : realPeople(year) / population;
}

function applyTime(t: TickMessage['time'], population: number) {
  tickMs = t.tickMs;
  lastTickAt = performance.now();
  r.month = t.month;
  r.secretTime(t.year, t.month);
  r.fauna.year = t.year;
  $('#year').textContent = fmtYear(t.year);
  $('#month').textContent = monthName(t.month);
  $('#era').textContent = ERA(t.eraName);
  music.setEra(t.era, !!BASE);
  const gate = TECH_LIST.find(([id]) => id === ERA_GATE[t.era + 1]);
  $('#nextEra').textContent = gate ? `${T('следва', 'next', 'als Nächstes')}: ${TECH_ID(gate[0], gate[1])}` : '';
  $('#pop').textContent = r.popScale === 1 ? num(population) : shortNum(population * r.popScale, LANG);
  $('#bandsCount').textContent = String(bands.length);
  const days = (Date.now() - t.startedAt) / 86400000;
  $('#age').textContent = days < 1 ? `${Math.round(days * 24)} ${T('ч.', 'h', 'Std.')}` : `${Math.floor(days)} ${T('дни', 'days', 'Tage')}`;
}

function onSnapshot(m: SnapshotMessage) {
  displayedTick = m.time.tick;
  bands = m.bands;
  if (!m.peopleDeferred) people = m.people;
  if (m.trees) r.setTrees(m.trees);
  if (m.roads) r.setRoads(m.roads);
  r.setExplored(b64decode(m.explored));
  setScale(m.time.year, m.population);
  r.updateBands(bands, kids);
  r.updatePeople(people, bandColors(), 400);
  r.fleet.updateSeas(m.seas ?? [], 400);
  applyTime(m.time, m.population);
  $('#born').textContent = num(m.totalBorn);
  $('#died').textContent = num(m.totalDied);
  renderSide();
  spectator.frameChanged();
}

function onTick(m: TickMessage) {
  displayedTick = m.time.tick;
  bands = m.bands;
  const currentPeople = m.peopleRevision === viewportRevision;
  if (currentPeople) people = m.people;
  if (m.explored) r.setExplored(b64decode(m.explored));
  if (m.trees) r.updateTrees(m.trees);
  if (m.roads) r.updateRoads(m.roads);
  setScale(m.time.year, m.population);
  r.updateBands(bands, kids);
  if (currentPeople) r.updatePeople(people, bandColors(), m.time.tickMs);
  r.fleet.updateSeas(m.seas ?? [], m.time.tickMs);
  applyTime(m.time, m.population);
  for (const e of m.events) addEvent(e, true);
  spectator.frameChanged();
  // the open card keeps the age current while the years pass
  const ageEl = document.getElementById('pAge');
  if (ageEl && r.selectedId !== null) {
    const row = people.find((p) => p[0] === r.selectedId);
    if (row) ageEl.textContent = String(row[5]);
  }
  if (activeTab === 'bands' || activeTab === 'kingdoms' || activeTab === 'stats') renderSide();
}

/** reload the page when the server runs a newer build (after an update of the container) */
async function checkVersion() {
  try {
    const v = await fetch('version.json', { cache: 'no-store' }).then((r) => r.json());
    if (v.build && v.build !== __BUILD__) location.reload();
  } catch { /* offline: try again later */ }
}
setInterval(() => void checkVersion(), 60_000);
// the version, so it is easy to see that an update arrived; the tooltip says when it was built
{
  $('#build').textContent = `ver. ${__VERSION__}`;
  const t = new Date(parseInt(__BUILD__, 36));
  if (!Number.isNaN(t.getTime())) $('#build').title = `${T('от', 'built', 'Stand:')} ${t.toLocaleString(LOCALE)}`;
}

let activeSocket: WebSocket | undefined;
let viewportRevision = 0;
let viewportKey = '';
let viewportAt = -Infinity;

function sendViewport(now: number) {
  if (activeSocket?.readyState !== WebSocket.OPEN || now - viewportAt < 200 || now - zoomChangedAt < 120) return;
  viewportAt = now;
  const focus = follow ?? r.selectedId ?? undefined;
  let region: { left: number; top: number; right: number; bottom: number; focus?: number }
    | { focus: number } | null = focus === undefined ? null : { focus };
  // Use the camera destination so one zoom click does not subscribe to every easing frame.
  if (cam.tz > 0.4 && !overviewUntilInteraction) {
    const [x, y] = camTile(cam.tx, cam.ty);
    const radius = (app.screen.width / TW + app.screen.height / TH) / (2 * cam.tz) + 12;
    const low = (p: number) => Math.floor((p - radius) / 8) * 8;
    const high = (p: number) => Math.ceil((p + radius) / 8) * 8;
    region = { left: low(x), top: low(y), right: high(x), bottom: high(y), focus };
  }
  const key = JSON.stringify(region);
  if (key === viewportKey) return;
  viewportKey = key;
  activeSocket.send(JSON.stringify({ t: 'viewport', revision: ++viewportRevision, region }));
}

function connect() {
  const socketUrl = new URL('ws', pageRoot);
  socketUrl.searchParams.set('overview', '1');
  socketUrl.searchParams.set('world', worldId);
  socketUrl.searchParams.set('terrain', JSON.stringify(info.grid?.open ?? []));
  if (viewMap !== 'all') socketUrl.searchParams.set('map', viewMap);
  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(socketUrl);
  activeSocket = ws;
  viewportRevision = 0;
  viewportKey = people.length ? '' : 'null';
  viewportAt = -Infinity;
  ws.onmessage = (ev) => {
    if (activeSocket !== ws) return;
    const m = JSON.parse(ev.data);
    if (m.t === 'snapshot' || m.t === 'tick') {
      if (m.time.startedAt !== worldStartedAt) { location.reload(); return; }
      if (m.time.tick < displayedTick) return;
      if (m.t === 'snapshot') onSnapshot(m);
      else onTick(m);
    } else if (m.t === 'people' && m.revision === viewportRevision) {
      people = m.people;
      r.updatePeople(people, bandColors(), 400);
      const age = document.getElementById('pAge');
      const selected = people.find(row => row[0] === r.selectedId);
      if (age && selected) age.textContent = String(selected[5]);
    } else if (m.t === 'newworld') location.reload();
    // a ship opened a new map: load the world again, looking at the same place
    else if (m.t === 'grew') {
      const [x, y] = camTile();
      goView(viewMap, viewMap === 'all' ? { x: x + m.dx, y: y + m.dy } : { x, y });
    }
  };
  ws.onopen = () => { $('#conn').classList.remove('off'); void checkVersion(); };
  ws.onclose = () => {
    if (activeSocket !== ws) return;
    activeSocket = undefined;
    $('#conn').classList.add('off');
    setTimeout(connect, 3000);
  };
}

// ---------- chronicle ----------

/** "поет, 1850 – 1921" in the language of the page; "ок." for dates that are only known roughly */
function FAME_LINE(f: Famous): string {
  const role = fameRole(f, EN ? 'en' : DE ? 'de' : 'bg');
  const c = f.approx ? T('ок. ', 'c. ', 'um ') : '';
  return `${role[0].toUpperCase()}${role.slice(1)} · ${c}${fmtYear(f.born)} – ${c}${fmtYear(f.died)}`;
}

function evText(e: ChronicleEntry): string {
  const src = (EN && e.en) || (DE && (e.de ?? e.en)) || e;
  return kids && src.kids ? src.kids : src.text;
}

/** the text with the names of people and bands as blue links */
function linkedText(e: ChronicleEntry): string {
  const text = evText(e);
  // English entries name people and bands in English
  // English and German entries name people and bands in their own language; an old entry without German is shown in English
  const lang = EN && e.en ? 'en' : DE && e.de ? 'de' : DE && e.en ? 'en' : 'bg';
  const refs = (e.refs ?? []).map((r0) => (lang !== 'bg' ? { ...r0, n: refName(r0.n, !!r0.p, lang) } : r0)).sort((a, b) => b.n.length - a.n.length);
  // longest names first, never two links over the same letters
  const taken: { a: number; z: number; r: (typeof refs)[number] }[] = [];
  for (const r of refs) {
    let from = 0;
    for (;;) {
      const a = text.indexOf(r.n, from);
      if (a < 0) break;
      const z = a + r.n.length;
      if (!taken.some((t) => a < t.z && z > t.a)) taken.push({ a, z, r });
      from = z;
    }
  }
  taken.sort((x, y) => x.a - y.a);
  let out = '', at = 0;
  for (const t of taken) {
    out += esc(text.slice(at, t.a));
    const attr = t.r.p ? `data-person="${t.r.p}"` : `data-band="${t.r.b}"`;
    out += `<a href="#" class="ref" ${attr}>${esc(text.slice(t.a, t.z))}</a>`;
    at = t.z;
  }
  return (out + esc(text.slice(at))).replace(/★/g, '<span class="fame-star">★</span>');
}

function eventHtml(e: ChronicleEntry, body = linkedText(e)): string {
  const icon: Record<string, string> = {
    famous: '🌟', discovery: '💡', rediscovery: '🔁', settle: '🏘️', colony: '🏘️', split: '🚶', death: '🕯️', twins: '👶', hunt: '🦣',
    winter: '❄️', secret: '✨', culture: '🧭', drought: '☀️', extinct: '🌑', lost: '📜', meet: '🤝', learn: '📚', era: '⭐', milestone: '👥', genesis: '🌅', merge: '🔗', marriage: '💞', end: '🌑', kingdom: '👑', spring: '🌸', flood: '🌊', epidemic: '🦠', murrain: '🐄', ship: '🚀', sail: '⛵', newland: '🗺️', storm: '🌪️', locusts: '🦗', harvest: '🌾', feast: '🎉', wedding: '💍',
  };
  return `<li class="ev imp${e.importance}">
    <span class="ev-icon">${icon[e.kind] ?? '•'}</span>
    <div><div class="ev-year">${fmtYear(e.year)}</div><div class="ev-text">${body}</div></div></li>`;
}

function addEvent(e: ChronicleEntry, live: boolean) {
  if (feed.some((f) => f.id === e.id)) return;
  feed.unshift(e);
  if (feed.length > 300) feed.pop();
  lastEventId = Math.max(lastEventId, e.id);
  save(`letopis.seen.${worldId}`, lastEventId);
  if (live && e.importance >= 2 && feedFilter({ ...e, importance: 2 })) toast(e);
  if (live && tour && e.importance >= 2 && e.bandId) {
    const b = bands.find((x) => x.id === e.bandId);
    if (b) { lookAt(b.x, b.y, Math.max(cam.tz, 1.4)); tourHold = performance.now() + 20000; }
  }
  if (activeTab === 'chronicle') {
    const list = $('#chronicleList');
    if (feedFilter(e)) list.insertAdjacentHTML('afterbegin', eventHtml(e));
    while (list.children.length > 300) list.lastElementChild?.remove();
  }
}

let onlyBig = store('letopis.onlyBig', false);
// with the real world's numbers on, "there are now N people" would only contradict them
const feedFilter = (e: ChronicleEntry) => (!onlyBig || e.importance >= 2) && !(realNums && e.kind === 'milestone');

function toast(e: ChronicleEntry) {
  const t = document.createElement('div');
  t.className = `toast imp${e.importance}`;
  t.innerHTML = `<div class="ev-year">${fmtYear(e.year)}</div>${linkedText(e)}`;
  t.onclick = (ev) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-person],[data-band]');
    if (el) { ev.preventDefault(); openRef(el); }
  };
  $('#toasts').prepend(t);
  setTimeout(() => t.classList.add('out'), 9000);
  setTimeout(() => t.remove(), 10000);
  while ($('#toasts').children.length > 3) $('#toasts').lastElementChild?.remove();
}

// ---------- side panel ----------

let activeTab = store('letopis.tab', 'chronicle');

function renderSide() {
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === activeTab)));
  const body = $('#sideBody');
  if (activeTab === 'chronicle') {
    body.innerHTML = `<label class="chk"><input type="checkbox" id="onlyBig" ${onlyBig ? 'checked' : ''}> ${T('Само важните събития', 'Only important events', 'Nur wichtige Ereignisse')}</label>
      <ul id="chronicleList" class="events">${feed.filter(feedFilter).map((event) => eventHtml(event)).join('')}</ul>
      <button id="more" class="btn ghost">${T('По-стари записи', 'Older entries', 'Ältere Einträge')}</button>`;
    $('#onlyBig').onchange = (e) => { onlyBig = (e.target as HTMLInputElement).checked; save('letopis.onlyBig', onlyBig); renderSide(); };
    $('#more').onclick = loadOlder;
  } else if (activeTab === 'discoveries') {
    body.innerHTML = `<p class="muted">${T('Зареждам...', 'Loading...', 'Wird geladen …')}</p>`;
    api<Discovery[]>('/api/discoveries').then((ds) => {
      if (activeTab !== 'discoveries') return;
      const known = new Set(ds.map((d) => d.tech));
      // German has no "discovered by" here: the name would have to change its case ("von Johann dem Starken")
      const done = (d: Discovery) => {
        const who = d.pid ? `<a href="#" class="ref" data-person="${d.pid}">${esc(P(d.who))}</a>` : esc(P(d.who));
        const band = d.band ? ` <span class="muted">(${esc(BL(d.band.replace(/^рода/, 'Родът').replace(/^селото/, 'Селото').replace(/^града/, 'Градът')))})</span>` : '';
        const yr = `<span class="yr">${fmtYear(d.year)}</span>`;
        return `<li><b>${esc(TECH_ID(d.tech, d.name))}</b> - ${DE ? `${who}${band}, ${yr}` : `${T('открито от', 'discovered by', '')} ${who}${band} ${T('през', 'in', '')} ${yr}`} ${spectator.button(d.tech, T('На картата', 'Show holders', 'Wissensträger zeigen'))}</li>`;
      };
      const byId = new Map(ds.map((d) => [d.tech, d]));
      // every age with all its discoveries, like the secrets: the ones still to come are grey and only described
      const eras = [...new Set(TECH_LIST.map(([, , e]) => e))];
      const todo = ([id, bg]: [string, string, number]) => `<li class="todo"><b>${esc(TECH_ID(id, bg))}</b> - ${esc((DE ? TECH_DESC_DE[id] : TECH_DESC[id]?.[EN ? 1 : 0]) ?? T('още не е открито', 'not discovered yet', 'noch nicht entdeckt'))}</li>`;
      body.innerHTML = `<p class="muted">${T(`Открити ${known.size} от ${TECH_LIST.length} знания. Всяко е открито за първи път от някого в този свят.`, `${known.size} of ${TECH_LIST.length} discoveries made. Each one was first found by someone in this world.`,
        `${known.size} von ${TECH_LIST.length} Entdeckungen gemacht. Jede wurde in dieser Welt von jemandem zum ersten Mal gefunden.`)}</p>
        ${eras.map((e) => {
          const list = TECH_LIST.filter(([, , x]) => x === e);
          const n = list.filter(([id]) => byId.has(id)).length;
          return `<section class="tech-age"><h3 class="tech-era">${esc(L3(ERAS_BG, ERAS_EN, ERAS_DE)[e])} <span>${n}/${list.length}</span></h3>
            <ul class="discoveries">${list.map((t) => (byId.has(t[0]) ? done(byId.get(t[0])!) : todo(t))).join('')}</ul></section>`;
        }).join('')}`;
    });
  } else if (activeTab === 'bands') {
    const sorted = [...bands].sort((a, b) => b.size - a.size);
    body.innerHTML = `<ul class="bands">${sorted.map((b) => `
      <li data-band="${b.id}"><span class="dot" style="background:#${b.color.toString(16).padStart(6, '0')}"></span>
      <div><b>${esc(b.settlementName ? VILLAGE(b.settlementName) : B(b.name))}</b>${b.settlementName ? `<small> · ${esc(B(b.name))}</small>` : ''}
      <div class="muted">${shortNum(b.size * r.popScale, LANG)} ${T('души', 'people', 'Menschen')} · ${b.settled ? T('село', 'village', 'Dorf') : T('скитат', 'nomads', 'Nomaden')} · ${T('знания', 'knowledge', 'Wissen')}: ${b.techs.length}</div></div></li>`).join('')}</ul>`;
  } else if (activeTab === 'kingdoms') {
    body.innerHTML = kingdomsHtml();
  } else if (activeTab === 'heroes') {
    body.innerHTML = `<p class="muted">${T('Зареждам...', 'Loading...', 'Wird geladen …')}</p>`;
    api<{ id: number; name: string; age: number; band: string; deeds: string[] }[]>('/api/heroes').then((hs) => {
      if (activeTab !== 'heroes') return;
      body.innerHTML = hs.length ? `<ul class="heroes">${hs.map((h) => `<li data-person="${h.id}"><b>${esc(P(h.name))}</b>
        <span class="muted">${h.age} ${T('г.', 'y', 'J.')} · ${esc(BL(h.band))}</span>${h.deeds.length ? `<div>${h.deeds.map((x) => esc(DEED(x))).join('<br>')}</div>` : ''}</li>`).join('')}</ul>`
        : `<p class="muted">${T('Още никой не е направил нещо велико. Търпение.', 'Nobody has done anything great yet. Patience.', 'Noch hat niemand etwas Großes vollbracht. Geduld.')}</p>`;
    }).catch(() => {
      if (activeTab === 'heroes') body.innerHTML = `<p class="muted">${T('Не успях да заредя личностите. Опитай пак след малко.', 'Could not load the people. Try again in a moment.', 'Die Personen konnten nicht geladen werden. Versuch es gleich noch einmal.')}</p>`;
    });
  } else if (activeTab === 'famous') {
    api<{ i: number; id: number; band: string; died?: number }[]>('/api/famous').then((born) => {
      if (activeTab !== 'famous') return;
      const at = new Map(born.map((b) => [b.i, b]));
      // like the secrets: a name shows only once the person is born in this world
      body.innerHTML = `<p class="muted">${T(`Родени ${born.length} от ${FAMOUS.length}. Известни хора от истинската история идват на света в годината, в която са се родили, и си отиват на годините, на които са починали. Отбелязани са с червена звезда.`,
        `Born ${born.length} of ${FAMOUS.length}. Famous people of the real world come into it in the year they were born and leave at the age they died. A red star marks them.`,
        `${born.length} von ${FAMOUS.length} geboren. Berühmte Menschen aus der echten Welt kommen im Jahr ihrer Geburt zur Welt und gehen in dem Alter, in dem sie gestorben sind. Ein roter Stern zeigt sie.`)}</p>
        <ol class="secrets famous">${FAMOUS.map((f, k) => [f, k] as const).sort((a, b) => a[0].born - b[0].born).map(([f, k]) => {
          const b = at.get(k);
          if (!b) return `<li>${T('Предстои', 'Yet to come', 'Kommt noch')}</li>`;
          return `<li class="found" data-person="${b.id}"><span class="fame-star">★</span> <b>${esc(P(f.bg))}</b>${b.died === undefined ? ` <span class="alive">${T('жив', 'alive', 'lebt')}</span>` : ''}
            <div class="muted">${esc(FAME_LINE(f))} · ${esc(BL(b.band))}</div></li>`;
        }).join('')}</ol>`;
    }).catch(() => {
      if (activeTab === 'famous') body.innerHTML = `<p class="muted">${T('Не успях да заредя личностите. Опитай пак след малко.', 'Could not load the people. Try again in a moment.', 'Die Personen konnten nicht geladen werden. Versuch es gleich noch einmal.')}</p>`;
    });
  } else if (activeTab === 'stats') {
    renderStats(body);
  } else if (activeTab === 'secrets') {
    api<{ found: SecretFind[] }>('/api/secrets').then(({ found }) => {
      if (activeTab !== 'secrets') return;
      const at = new Map(found.map((f) => [f.k, f.at]));
      const when = (ms: number) => {
        if (!ms) return '';
        const d = new Date(ms), two = (n: number) => String(n).padStart(2, '0');
        if (DE) return ` – Gefunden am ${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} um ${two(d.getHours())}:${two(d.getMinutes())} Uhr`;
        return EN ? ` - Found on ${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} at ${two(d.getHours())}:${two(d.getMinutes())}`
          : ` - Открит на ${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} в ${two(d.getHours())}:${two(d.getMinutes())}ч.`;
      };
      body.innerHTML = `<p class="muted">${T(`Намерени ${found.length} от ${SECRET_COUNT}. Тайните са мънички и се крият из проучената земя. Зимата ги затрупва със сняг, а всеки май се местят.`,
        `Found ${found.length} of ${SECRET_COUNT}. The secrets are tiny and hide in the explored land. Winter buries them in snow, and every May they move.`,
        `${found.length} von ${SECRET_COUNT} gefunden. Die Geheimnisse sind winzig und verstecken sich im erkundeten Land. Im Winter liegen sie unter dem Schnee, und jeden Mai ziehen sie um.`)}</p>
        <ol class="secrets">${Array.from({ length: SECRET_COUNT }, (_, k) => at.has(k)
          ? `<li class="found">${secretIcon(k)}<b>${esc(HERO(k))}</b>${when(at.get(k)!)}</li>`
          : `<li>${T('Намери ме', 'Find me', 'Finde mich')}</li>`).join('')}</ol>`;
    });
  }
}

/** the little picture of secret k for the list */
const secretIcon = (k: number, size = 22) => atlas.html(atlas.has(`hero${k}`) ? `hero${k}` : `sec_${SECRET_KINDS[k % SECRET_KINDS.length].id}0`, size, 'secret-ico');

let statsAt = 0;
/** the last year of the thousand years shown; null: the newest thousand, following the time */
let statsTo: number | null = null;
interface StatRow { year: number; population: number; bands: number; era: number; techs: number; villages?: number; born?: number; died?: number; kingdoms?: number; disaster?: number }
interface Series { label: string; color: string; values: (number | null)[]; bars?: boolean }
const CHART_COLORS = ['#e0a84f', '#6fb1e0', '#d9675b', '#7fc77a', '#b58be0'];
const STATS_SPAN = 1000;

async function renderStats(body: HTMLElement, force = false) {
  // an older window does not change; the newest one is drawn again every 15 seconds
  if (!force && body.querySelector('canvas') && (statsTo !== null || performance.now() - statsAt < 15000)) return;
  statsAt = performance.now();
  const q = statsTo === null ? `?span=${STATS_SPAN}` : `?from=${statsTo - STATS_SPAN}&to=${statsTo}`;
  const [st, found] = await Promise.all([api<{ first: number; last: number; rows: StatRow[] }>(`/api/stats${q}`), api<Discovery[]>('/api/discoveries').catch(() => [] as Discovery[])]);
  if (activeTab !== 'stats') return;
  const to = statsTo ?? st.last, from = to - STATS_SPAN;
  const rows = st.rows;
  const techsKnown = new Set(bands.flatMap((b) => b.techs));
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || CHART_COLORS[0];
  // per year from two running totals (older rows have none)
  const perYear = (k: 'born' | 'died' | 'disaster') => rows.map((r2, i) => {
    const a = rows[i - 1];
    if (!a || a[k] == null || r2[k] == null) return null;
    return Math.max(0, (r2[k]! - a[k]!) / Math.max(1, r2.year - a.year));
  });
  const charts: [string, Series[]][] = [
    [T('Население', 'Population', 'Bevölkerung'), [{ label: '', color: accent, values: rows.map((r2) => (BASE || !realNums ? r2.population : realPeople(r2.year))) }]],
    [T('Родени и починали на година', 'Born and died per year', 'Geburten und Todesfälle pro Jahr'), [
      { label: T('родени', 'born', 'geboren'), color: CHART_COLORS[3], values: perYear('born') },
      { label: T('починали', 'died', 'gestorben'), color: CHART_COLORS[2], values: perYear('died') }]],
    [T('Родове, села и царства', 'Clans, villages and kingdoms', 'Clans, Dörfer und Königreiche'), [
      { label: T('родове', 'clans', 'Clans'), color: CHART_COLORS[1], values: rows.map((r2) => r2.bands) },
      { label: T('села', 'villages', 'Dörfer'), color: accent, values: rows.map((r2) => r2.villages ?? null) },
      { label: T('царства', 'kingdoms', 'Königreiche'), color: CHART_COLORS[4], values: rows.map((r2) => r2.kingdoms ?? null) }]],
    [T('Открития', 'Discoveries', 'Entdeckungen'), [{ label: '', color: CHART_COLORS[3], values: rows.map((r2) => r2.techs) }]],
    [T('Жертви на бедствия на година', 'Disaster deaths per year', 'Todesopfer von Katastrophen pro Jahr'), [
      { label: '', color: CHART_COLORS[2], values: perYear('disaster'), bars: true }]],
  ];
  const canBack = from > st.first, canFwd = statsTo !== null;
  body.innerHTML = `
    <div class="kpis">
      <div><span>${T('Родени', 'Born', 'Geboren')}</span><b id="born2">${$('#born').textContent}</b></div>
      <div><span>${T('Починали', 'Died', 'Gestorben')}</span><b>${$('#died').textContent}</b></div>
      <div><span>${T('Знания', 'Knowledge', 'Wissen')}</span><b>${techsKnown.size}</b></div>
    </div>
    <div class="stats-nav">
      <button class="btn round" id="statsBack" ${canBack ? '' : 'disabled'} title="${T('1000 години назад', '1000 years back', '1000 Jahre zurück')}">◀</button>
      <span>${esc(fmtYear(Math.max(from, st.first)))} – ${esc(fmtYear(to))}</span>
      <button class="btn round" id="statsFwd" ${canFwd ? '' : 'disabled'} title="${T('1000 години напред', '1000 years forward', '1000 Jahre vor')}">▶</button>
    </div>
    ${charts.map(([title, series], k) => `<h3>${esc(title)}</h3>${series.length > 1 ? `<div class="legend">${series.map((x) => `<span><i style="background:${x.color}"></i>${esc(x.label)}</span>`).join('')}</div>` : ''}<div class="chart-wrap"><canvas class="chart" id="chart${k}" height="140"></canvas><div class="chart-tip" hidden></div></div>`).join('')}
    <h3>${T('Какво знаят хората', 'What people know', 'Was die Menschen wissen')}</h3><div class="techs">${[...techsKnown].map((t) => `<span class="pill">${esc(TECH(t))}</span>`).join('') || `<span class="muted">${T('Нищо още', 'Nothing yet', 'Noch nichts')}</span>`}</div>`;
  const go = (t: number | null) => { statsTo = t !== null && t >= st.last ? null : t; void renderStats(body, true); };
  $('#statsBack').onclick = () => go(to - STATS_SPAN);
  $('#statsFwd').onclick = () => go(to + STATS_SPAN);
  if (rows.length < 2) return;
  const years = rows.map((r2) => r2.year);
  // discoveries: the whole flat stretch belongs to the last step up, and to what was found there
  const techs = charts[3][1][0].values;
  const step = (i: number) => { while (i > 0 && (techs[i - 1] ?? 0) >= (techs[i] ?? 0)) i--; return i; };
  const stepInfo = (i: number) => {
    const j = step(i);
    let list = found.filter((d) => d.year <= years[j] && (j === 0 || d.year > years[j - 1]));
    if (!list.length) { const last = found.filter((d) => d.year <= years[i]).sort((a, b) => b.year - a.year)[0]; list = last ? [last] : []; }
    list.sort((a, b) => a.year - b.year);
    return { year: list.length ? list[list.length - 1].year : years[j], names: list.map((d) => TECH_ID(d.tech, d.name)) };
  };
  chartGroup(charts.map(([, series], k) => ({ c: $(`#chart${k}`) as HTMLCanvasElement, series, steps: k === 3 ? stepInfo : undefined })), years);
}

/** the charts, and on hover (or a touch) over any of them a dashed line through all of them at the same year,
 *  each with its exact numbers; `steps` names the last discovery of a flat stretch and its year */
function chartGroup(list: { c: HTMLCanvasElement; series: Series[]; steps?: (i: number) => { year: number; names: string[] } }[], years: number[]) {
  const n = years.length;
  for (const { c, series } of list) drawChart(c, years, series);
  let shown = -1;
  const show = (ev: PointerEvent) => {
    const r0 = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    const fx = Math.max(0, Math.min(1, (ev.clientX - r0.left) / r0.width));
    const i = Math.round(fx * (n - 1));
    const redraw = i !== shown;
    shown = i;
    for (const { c, series, steps } of list) {
      const tip = c.nextElementSibling as HTMLElement;
      if (redraw || tip.hidden) drawChart(c, years, series, i);
      const st = steps?.(i);
      const vals = series.filter((sr) => sr.values[i] != null).map((sr) => `<div><i style="background:${sr.color}"></i>${sr.label ? `${esc(sr.label)}: ` : ''}<b>${num(Math.round(sr.values[i]!))}</b></div>`);
      const names = st?.names ?? [];
      tip.innerHTML = `<div class="muted">${esc(fmtYear(st ? st.year : years[i]))}</div>${vals.join('')}${names.length ? `<div class="chart-found">${names.slice(0, 6).map(esc).join(', ')}${names.length > 6 ? ` +${names.length - 6}` : ''}</div>` : ''}`;
      tip.hidden = false;
      // beside the line, never over the mouse: on the side with more room
      const w = c.getBoundingClientRect().width, mx = fx * w, tw = tip.offsetWidth;
      tip.style.left = `${mx > w / 2 ? Math.max(0, mx - tw - 16) : Math.min(w - tw, mx + 16)}px`;
    }
  };
  const hide = () => {
    shown = -1;
    for (const { c, series } of list) { (c.nextElementSibling as HTMLElement).hidden = true; drawChart(c, years, series); }
  };
  for (const { c } of list) {
    c.onpointermove = show;
    c.onpointerdown = show;
    c.onpointerleave = hide;
  }
}

/** a small line (or bar) chart: first and last year below, the highest value in the corner */
function drawChart(c: HTMLCanvasElement, years: number[], series: Series[], hover?: number) {
  const w = (c.width = c.clientWidth * 2), h = (c.height = 280), top = 34, foot = 34;
  const g = c.getContext('2d')!;
  const all = series.flatMap((x) => x.values.filter((v): v is number => v != null));
  const max = Math.max(1, ...all) * 1.08;
  const n = years.length;
  const X = (i: number) => (i / (n - 1)) * w, Y = (v: number) => h - foot - (v / max) * (h - top - foot);
  const muted = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() || '#888';
  for (const sr of series) {
    g.strokeStyle = sr.color;
    g.fillStyle = sr.color + (series.length > 1 ? '22' : '33');
    g.lineWidth = 4;
    if (sr.bars) {
      g.fillStyle = sr.color;
      const bw = Math.max(2, w / n - 1);
      sr.values.forEach((v, i) => { if (v) g.fillRect(X(i) - bw / 2, Y(v), bw, h - foot - Y(v)); });
      continue;
    }
    g.beginPath();
    let first = -1, last = -1;
    sr.values.forEach((v, i) => {
      if (v == null) return;
      if (first < 0) { first = i; g.moveTo(X(i), Y(v)); } else g.lineTo(X(i), Y(v));
      last = i;
    });
    if (first < 0) continue;
    g.stroke();
    if (series.length === 1) { g.lineTo(X(last), h - foot); g.lineTo(X(first), h - foot); g.closePath(); g.fill(); }
  }
  g.fillStyle = muted;
  g.font = '22px system-ui';
  g.fillText(fmtYear(years[0]), 8, h - 8);
  const endLabel = fmtYear(years[n - 1]);
  g.fillText(endLabel, w - g.measureText(endLabel).width - 8, h - 8);
  const top1 = Math.round(max / 1.08);
  g.fillText(`${T('макс.', 'max', 'max.')} ${num(top1)}`, 8, 24);
  if (hover == null) return;
  // the year under the mouse: a dashed line and a dot on every series
  g.strokeStyle = muted;
  g.lineWidth = 2;
  g.setLineDash([6, 6]);
  g.beginPath(); g.moveTo(X(hover), top - 6); g.lineTo(X(hover), h - foot); g.stroke();
  g.setLineDash([]);
  for (const sr of series) {
    const v = sr.values[hover];
    if (v == null) continue;
    g.fillStyle = sr.color;
    g.beginPath(); g.arc(X(hover), Y(v), 7, 0, Math.PI * 2); g.fill();
  }
}

async function loadOlder() {
  const last = feed[feed.length - 1];
  const before = last ? `&before=${last.id}` : '';
  let more: ChronicleEntry[];
  if (onlyBig && last) {
    // only the big events: a hundred years back at a time, fifty when they come thick
    more = await api<ChronicleEntry[]>(`/api/chronicle?min=2&limit=500${before}&fromYear=${Math.floor(last.year) - 100}`);
    if (more.length > 60) more = more.filter((e) => e.year >= last.year - 50);
    // nothing important in all those years: just the next few
    if (!more.length) more = await api<ChronicleEntry[]>(`/api/chronicle?min=2&limit=20${before}`);
  } else more = await api<ChronicleEntry[]>(`/api/chronicle?limit=80${before}`);
  for (const e of more) if (!feed.some((f) => f.id === e.id)) feed.push(e);
  renderSide();
}

document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) => {
  b.onclick = () => { activeTab = b.dataset.tab!; save('letopis.tab', activeTab); statsAt = 0; renderSide(); };
});
$('#sideBody').addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-person],[data-band]');
  if (!el) return;
  e.preventDefault();
  openRef(el);
});

/** a name was clicked: go there if it still lives, otherwise just tell about it */
function openRef(el: HTMLElement) {
  const pid = Number(el.dataset.person), bid = Number(el.dataset.band);
  if (pid) showPerson(pid);
  else if (bid) {
    const b = bands.find((x) => x.id === bid);
    if (b) { stopTour(); lookAt(b.x, b.y, 1.6); showBand(b); }
    else showGoneBand(bid);
  }
}

/** the way of life a clan's culture learned */
const WAYS: Record<string, [string, string, string]> = {
  farm: ['земеделци', 'farmers', 'Bauern'], herd: ['скотовъдци', 'herders', 'Viehzüchter'], fish: ['рибари', 'fishers', 'Fischer'],
  craft: ['занаятчии', 'craftspeople', 'Handwerker'], build: ['строители', 'builders', 'Baumeister'], forage: ['ловци и събирачи', 'hunters and gatherers', 'Jäger und Sammler'],
  mixed: ['от всичко по малко', 'a bit of everything', 'von allem etwas'],
};

/** "Основан от X, дошъл от Y" for a band card; the first bands came with the world */
function originHtml(founder?: { id: number; name: string } | null, from?: { id: number; name: string } | null): string {
  if (!founder && !from) return `<div class="muted">${T('Един от първите родове на света.', 'One of the first clans of the world.', 'Einer der ersten Clans der Welt.')}</div>`;
  const who = founder ? `<a href="#" data-person="${founder.id}">${esc(P(founder.name))}</a>` : T('неизвестен', 'unknown', 'unbekannt');
  const fromLink = (label: string) => `<a href="#" data-band="${from!.id}">${esc(label)}</a>`;
  if (DE) {
    // "Gründer: Johann der Starke · hervorgegangen aus dem Clan Wolfszahn"
    const src2 = from ? ` · hervorgegangen aus ${fromLink(bandTextCaseDe(from.name, 'dat'))}` : '';
    return `<div>${founder && isWoman(founder.name) ? 'Gründerin' : 'Gründer'}: ${who}${src2}</div>`;
  }
  const src = from ? ` · ${T('дошли от', 'came from', '')} ${fromLink(BL(from.name))}` : '';
  return `<div>${T('Основан от', 'Founded by', '')} ${who}${src}</div>`;
}

async function showGoneBand(id: number) {
  const r2 = await api<{ live?: BandView; gone?: GoneBand }>(`/api/band/${id}`).catch(() => null);
  const away = (r2 as { map?: [number, number] } | null)?.map;
  if (r2?.live && away && info.grid) {
    // on another map: go there and open it
    const S = info.grid.size;
    goView(`${away[0]},${away[1]}`, { x: r2.live.x - (away[0] - info.grid.gx0) * S, y: r2.live.y - (away[1] - info.grid.gy0) * S, band: id });
    return;
  }
  if (r2?.live) { const b = r2.live; stopTour(); lookAt(b.x, b.y, 1.6); showBand(b); return; }
  const g = r2?.gone;
  if (!g) { openCard(`<h2>${T('Изгубен в мъглата на времето', 'Lost in the mists of time', 'Im Nebel der Zeit verloren')}</h2><p class="muted">${T('Летописът не помни повече за този род.', 'The chronicle remembers nothing more of this clan.', 'Die Chronik weiß nichts mehr über diesen Clan.')}</p>`); return; }
  openCard(`
    <h2><span class="dot" style="background:#${g.color.toString(16).padStart(6, '0')}"></span> ${esc(g.settlementName ? VILLAGE(g.settlementName) : B(g.name))}</h2>
    <div class="muted">${g.settlementName ? `${esc(B(g.name))} · ` : ''}${fmtYear(g.foundedYear)} – ${fmtYear(g.endedYear)}</div>
    ${originHtml(g.founder, g.from)}
    <p>${g.end === 'extinct' ? T('Този род угасна. Няма останали хора от него.', 'This clan died out. No one from it is left.', 'Dieser Clan ist erloschen. Von ihm ist niemand mehr übrig.')
      : DE ? `Die Letzten dieses Clans schlossen sich ${esc(bandTextCaseDe(g.end, 'dat'))} an.`
      : EN ? `The last of this clan joined ${esc(BL(g.end.replace(/^Родът/, 'рода').replace(/^Селото/, 'селото').replace(/^Градът/, 'града')))}.`
      : `Последните от този род се присъединиха към ${esc(g.end.replace(/^Родът/, 'рода').replace(/^Селото/, 'селото').replace(/^Градът/, 'града'))}.`}</p>
    <h3>${T('Какво знаеха', 'What they knew', 'Was sie wussten')}</h3><div class="techs">${g.techs.map((t) => `<span class="pill">${esc(TECH(t))}</span>`).join('') || `<span class="muted">${T('Нищо', 'Nothing', 'Nichts')}</span>`}</div>`);
}

// ---------- cards ----------

function openCard(html: string, beside = false, extra = '') {
  $('#cardBody').innerHTML = html;
  $('#card').hidden = false;
  $('#card').classList.toggle('beside', beside);
  $('#card').classList.toggle('wide', extra === 'wide');
  $('#card').classList.toggle('helpcard', extra === 'help');
  if (!beside) { follow = null; r.select(null); ($('#card') as HTMLElement).style.cssText = ''; }
}
function closeCard() {
  $('#card').hidden = true;
  follow = null;
  r.select(null);
}
$('#cardClose').onclick = closeCard;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCard(); });
$('#card').addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-person],[data-tree],[data-band]');
  if (!el) return;
  e.preventDefault();
  if (el.dataset.tree) showTree(Number(el.dataset.tree));
  else openRef(el);
});

async function showPerson(id: number) {
  const d = await api<PersonDetail>(`/api/person/${id}?position=1`).catch(() => null);
  if (!d) return;
  // the first people have no parents: the world starts with them
  const link = (p: { id: number; name: string } | null) => (p ? `<a href="#" data-person="${p.id}">${esc(P(p.name))}</a>` : `<span class="muted">${d.generation <= 1 ? T('от първите хора', 'one of the first people', 'aus der ersten Generation') : T('неизвестен', 'unknown', 'unbekannt')}</span>`);
  const fam = famousByName(d.name);
  const genes = Object.entries(d.genes).map(([k, v]) => `<div class="gene"><span>${esc(GENE(k))}</span><div class="bar"><i style="width:${v}%"></i></div></div>`).join('');
  const alive = d.diedYear === null;
  if (alive && d.position && !people.some(row => row[0] === id)) {
    overviewUntilInteraction = false;
    people = [d.position, ...people];
    r.updatePeople(people, bandColors(), 400);
  }
  // someone at home (not drawn) steps out to be followed
  if (alive && !r.people.has(id) && people.some((p) => p[0] === id)) r.select(id);
  const live = r.people.get(id);
  const beside = !!(live && alive) && window.innerWidth > 760;
  if (live && alive) { stopTour(); follow = id; r.select(id); cam.tz = Math.max(cam.tz, 2); }
  openCard(`
    <div class="person-head"><div class="avatar ${d.sex ? 'f' : 'm'}">${d.sex ? '👩' : '👨'}</div>
      <div><h2>${fam ? '<span class="fame-star">★</span> ' : ''}${esc(P(d.name))}</h2>
      ${fam ? `<div class="title">${esc(FAME_LINE(fam))}</div>` : ''}
      <div class="muted">${alive ? `<span id="pAge">${d.age}</span> ${T('години', 'years', 'Jahre')} · ${esc(BL(d.bandName))}` : fam ? esc(CAUSE(famousDeath(fam, d.age), d.age)) : `${fmtYear(d.bornYear)} – ${fmtYear(d.diedYear!)}, ${esc(CAUSE(d.cause ?? '', d.age))}`}</div>
      ${d.title ? `<div class="title">${esc(TITLE(d.title, d.sex === 1))}</div>` : ''}
      ${alive && d.task ? `<div>${T('Сега', 'Now', 'Gerade:')} ${esc(TASK(r.nightTask(id) ?? d.task))}</div>` : ''}<div class="muted">${T(`${d.generation}-о поколение`, `generation ${d.generation}`, `${d.generation}. Generation`)}</div></div></div>
    ${fam ? '<div id="famBio" class="fam-bio"></div>' : ''}
    <div class="genes">${genes}</div>
    <dl class="family">
      <dt>${T('Майка', 'Mother', 'Mutter')}</dt><dd>${link(d.mother)}</dd><dt>${T('Баща', 'Father', 'Vater')}</dt><dd>${link(d.father)}</dd>
      <dt>${T('Партньор', 'Partner', d.partner && isWoman(d.partner.name) ? 'Partnerin' : 'Partner')}</dt><dd>${link(d.partner)}</dd>
      <dt>${T('Деца', 'Children', 'Kinder')}</dt><dd>${d.children.length ? d.children.map((c) => `<a href="#" data-person="${c.id}" class="${c.alive ? '' : 'dead'}">${esc(P(c.name))}</a>`).join(', ') : `<span class="muted">${T('няма', 'none', 'keine')}</span>`}</dd>
    </dl>
    <button class="btn tree-btn" data-tree="${d.id}">${T('Родословие', 'Family tree', 'Stammbaum')}</button>
    ${d.deeds.length ? `<h3>${T('Дела', 'Deeds', 'Taten')}</h3><ul class="deeds">${d.deeds.map((x) => `<li>${esc(DEED(x))}</li>`).join('')}</ul>` : ''}`, beside);
  if (live && alive) { follow = id; r.select(id); }
  // who this person was in the real world: a few lines and something curious
  if (fam) api<{ text: string; facts: string[] }>(`/api/bio?name=${encodeURIComponent(fam.bg)}&lang=${LANG}`).then((b) => {
    const el = document.getElementById('famBio');
    if (!el) return;
    el.innerHTML = `<p>${esc(b.text)}</p>${b.facts.length ? `<div class="muted">${T('Любопитно', 'Did you know?', 'Wusstest du?')}</div><ul>${b.facts.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}`;
  }).catch(() => {});
}

/** follow the chosen person and keep the card next to them */
function followStep() {
  const id = r.selectedId;
  if (id === null) return;
  const p = r.people.get(id);
  if (!p) { r.select(null); follow = null; $('#card').classList.remove('beside'); ($('#card') as HTMLElement).style.cssText = ''; return; }
  // follow the smooth walking line, never the hops and the idle wiggle, so nothing shakes
  if (follow === id) { cam.tx = p.pos.x; cam.ty = p.pos.y - 6; }
  const card = $('#card') as HTMLElement;
  if (card.hidden || !card.classList.contains('beside')) { cardPos = null; return; }
  // while the camera follows, the person stays in the middle, so the card holds still beside them
  const ax = follow === id ? cam.x : p.pos.x, ay = follow === id ? cam.y : p.pos.y - 6;
  const sx = r.world.x + ax * cam.zoom, sy = r.world.y + ay * cam.zoom;
  const w = card.offsetWidth, h = card.offsetHeight;
  const W = app.screen.width, H = app.screen.height;
  const gap = 28 + 8 * cam.zoom;
  const side = document.body.classList.contains('side-hidden') ? 0 : ($('.side') as HTMLElement).offsetWidth + 16;
  // stay on the same side while it fits, so the card does not swap back and forth
  const leftFits = sx - gap - w >= 12, rightFits = sx + gap + w <= W - side - 12;
  if (cardSide === 'left' ? !leftFits && rightFits : !rightFits && leftFits) cardSide = cardSide === 'left' ? 'right' : 'left';
  const left = cardSide === 'left' ? Math.max(12, sx - gap - w) : Math.min(sx + gap, W - side - w - 12);
  const top = Math.max(12, Math.min(H - h - 12, sy - h / 2));
  // move with the person; a soft catch-up only smooths a switch of side
  if (!cardPos) cardPos = { x: left, y: top };
  cardPos.x += (left - cardPos.x) * 0.25;
  cardPos.y += (top - cardPos.y) * 0.25;
  card.style.transform = `translate3d(${cardPos.x.toFixed(1)}px, ${cardPos.y.toFixed(1)}px, 0)`;
}

async function showSecret(spot: SecretSpot) {
  const kind = SECRET_KIND(spot.kind);
  const res = await fetch(new URL(`api/secret/${spot.k}`, pageRoot), { method: 'POST' }).then((x) => x.json()).catch(() => null) as { first: boolean; found: number } | null;
  r.markSecret(spot.k);
  if (activeTab === 'secrets') renderSide();
  openCard(`
    <h2>${secretIcon(spot.k, 40)} ${T('№', '#', 'Nr. ')}${spot.k + 1} ${esc(HERO(spot.k))}</h2>
    ${atlas.has(`hero${spot.k}`) ? `<p>${esc(T(`Тук се криеше ${HERO(spot.k)}.`, `${HERO(spot.k)} was hiding here.`, `${HERO(spot.k)} hatte sich hier versteckt.`))}</p>`
    : `<div class="muted">${esc(kind.name[0].toUpperCase() + kind.name.slice(1))}</div><p>${esc(kind.text)}</p>`}
    <div class="muted">${res ? `${res.first ? T('Ти си първият, който я откри!', 'You are the first to find it!', 'Niemand war vor dir hier: Du hast es zuerst gefunden!') : T('Някой вече я е открил преди теб.', 'Someone found it before you.', 'Jemand hat es schon vor dir gefunden.')} ${T('Намерени тайни', 'Secrets found', 'Gefundene Geheimnisse')}: ${res.found} ${T('от', 'of', 'von')} ${SECRET_COUNT}.` : ''}</div>`);
}

/** family tree: three generations of ancestors, and the straight lines back to the first people */
async function showTree(id: number) {
  const t = await api<FamilyTree>(`/api/tree/${id}`).catch(() => null);
  if (!t) return;
  // "11 785 – 11 708 г. пр.н.е.": the era is written once when both years share it
  const years = (n: TreeNode) => {
    const a = fmtYear(n.bornYear);
    if (n.diedYear === null) return `${T('от', 'since', 'seit')} ${a}`;
    const b = fmtYear(n.diedYear);
    const tail = a.match(L3(/ г\..*$/, / BC$/, / v\. Chr\.$/))?.[0] ?? '';
    return tail && b.endsWith(tail) ? `${a.slice(0, -tail.length)} – ${b}` : `${a} – ${b}`;
  };
  // kings and queens wear a crown; a king's children are princes and princesses
  const royal = (n: TreeNode) => n.royal === 'king' ? T('цар', 'king', 'König') : n.royal === 'queen' ? T('царица', 'queen', 'Königin')
    : n.royal === 'heir' ? (n.sex ? T('принцеса', 'princess', 'Prinzessin') : T('принц', 'prince', 'Prinz')) : '';
  const card = (n: TreeNode) => `<div class="tbox ${n.sex ? 'f' : 'm'}${n.diedYear !== null ? ' dead' : ''}${n.royal ? ' royal' : ''}" data-tree="${n.id}" title="${T('Покажи неговото родословие', 'Show their family tree', 'Stammbaum anzeigen')}">
      <b>${n.royal === 'king' || n.royal === 'queen' ? '👑 ' : ''}${esc(P(n.name))}</b><small>${n.royal ? `${royal(n)} · ` : ''}${years(n)}</small></div>`;
  const box = (n: TreeNode | null | undefined, gen: number): string => {
    if (!n) return `<div class="tbox empty">${gen <= 1 ? T('от първите хора', 'one of the first people', 'aus der ersten Generation') : T('неизвестен', 'unknown', 'unbekannt')}</div>`;
    const parents = n.mother !== undefined || n.father !== undefined
      ? `<div class="tpar">${box(n.father, n.generation - 1)}${box(n.mother, n.generation - 1)}</div>` : '';
    return `<div class="tn">${card(n)}${parents}</div>`;
  };
  const line = (title: string, l: TreeNode[]) => l.length
    ? `<details class="tline"><summary>${title}: ${T(`${l.length} поколения назад, до`, `${l.length} generations back, to`, `${l.length} Generationen zurück:`)} ${esc(P(l[l.length - 1].name))}</summary><ol>${l.map((n) => `<li><a href="#" data-tree="${n.id}">${esc(P(n.name))}</a> <span class="muted">${years(n)}</span></li>`).join('')}</ol></details>`
    : '';
  const root = t.root;
  openCard(`
    <h2>${T('Родословие', 'Family tree', 'Stammbaum')}</h2>
    <div class="muted"><a href="#" data-person="${root.id}">${esc(P(root.name))}</a> · ${T(`${root.generation}-о поколение · цъкни някого, за да видиш неговите предци`, `generation ${root.generation} · click someone to see their ancestors`, `${root.generation}. Generation · klicke auf jemanden, um seine Vorfahren zu sehen`)}</div>
    <div class="tree">${box(root, root.generation)}</div>
    ${root.partner || root.children?.length ? `<h3>${T('Семейство', 'Family', 'Familie')}</h3><div class="tfam">
      ${root.partner ? `<div class="trow"><span class="muted">${T(root.sex ? 'Съпруг' : 'Съпруга', root.sex ? 'Husband' : 'Wife', root.sex ? 'Ehemann' : 'Ehefrau')}</span>${card(root.partner)}</div>` : ''}
      ${(root.children ?? []).map((c) => `<div class="trow"><span class="muted">${T(c.sex ? 'Дъщеря' : 'Син', c.sex ? 'Daughter' : 'Son', c.sex ? 'Tochter' : 'Sohn')}</span>${card(c)}${c.children?.length
        ? `<div class="tkids">${c.children.map((g) => `<a href="#" data-tree="${g.id}">${esc(P(g.name))}</a>`).join(', ')}</div>` : ''}</div>`).join('')}
    </div>` : ''}
    ${line(T('По майчина линия', 'Mother\'s line', 'Mütterliche Linie'), t.motherLine)}
    ${line(T('По бащина линия', 'Father\'s line', 'Väterliche Linie'), t.fatherLine)}`, false, 'wide');
}


/** the Kingdoms tab: every realm with its king, capital and towns, biggest first */
function kingdomsHtml(): string {
  const realms = new Map<number, BandView[]>();
  for (const b of bands) if (b.kingdom) (realms.get(b.kingdom.id) ?? realms.set(b.kingdom.id, []).get(b.kingdom.id)!).push(b);
  if (!realms.size) {
    return `<p class="muted">${T('Още няма царства. Те се появяват в желязната епоха, когато голям град със стени открие „Царство“ и покани съседите си.',
      'There are no kingdoms yet. They come in the Iron Age, when a big walled town discovers “Kingdom” and invites its neighbours.',
      'Noch gibt es keine Königreiche. Sie entstehen in der Eisenzeit, wenn eine große Stadt mit Mauern das „Königreich“ entdeckt und ihre Nachbarn einlädt.')}</p>`;
  }
  const town = (b: BandView) => `<a href="#" data-band="${b.id}">${esc(VILLAGE(b.settlementName ?? b.name))}</a>`;
  const list = [...realms.values()].map((m) => ({ m, cap: m.find((b) => b.kingdom!.capital) ?? m[0], people: m.reduce((a, b) => a + b.size, 0) }))
    .sort((a, b) => b.people - a.people);
  return `<p class="muted">${T(`${list.length} царства. Селата влизат в тях мирно, по покана на царя.`, `${list.length} kingdoms. Villages join them peacefully, invited by the king.`,
    `${list.length} Königreiche. Die Dörfer treten ihnen friedlich bei, auf Einladung des Königs.`)}</p>
    <ul class="kingdoms">${list.map(({ m, cap, people }) => {
      const k = cap.kingdom!;
      const v = VILLAGE(k.place);
      const king = cap.chief ? `<a href="#" data-person="${cap.chief.id}">${esc(P(cap.chief.name))}</a>` : T('няма', 'none', 'keiner');
      const others = m.filter((b) => b !== cap).sort((a, b) => b.size - a.size);
      return `<li><span class="dot" style="background:#${k.color.toString(16).padStart(6, '0')}"></span><div>
        <b>👑 ${esc(T(`Царство ${v}`, `Kingdom of ${v}`, `Königreich ${v}`))}</b>
        <div class="muted">${T('от', 'since', 'seit')} ${fmtYear(k.founded)} · ${m.length} ${T(m.length === 1 ? 'село' : 'села', m.length === 1 ? 'village' : 'villages', m.length === 1 ? 'Dorf' : 'Dörfer')} · ${shortNum(people * r.popScale, LANG)} ${T('души', 'people', 'Menschen')}</div>
        <div>${T('Цар', 'King', 'König')}: ${king} · ${T('Столица', 'Capital', 'Hauptstadt')}: ${town(cap)}</div>
        ${others.length ? `<div class="muted">${others.map(town).join(', ')}</div>` : ''}
        ${k.allies?.length ? `<div>🤝 ${T('Съюзници', 'Allies', 'Verbündete')}: ${k.allies.map((x) => esc(VILLAGE(x))).join(', ')}</div>` : ''}
        ${(k.kings?.length ?? 0) > 1 ? `<details class="kings"><summary>${T(`Царе (${k.kings!.length})`, `Kings (${k.kings!.length})`, `Könige (${k.kings!.length})`)}</summary><ol>${k.kings!.map((x) =>
          `<li><a href="#" data-tree="${x.id}">${esc(P(x.name))}</a> <span class="muted">${fmtYear(x.from)}${x.to !== null ? ` – ${fmtYear(x.to)}` : ''}</span></li>`).join('')}</ol></details>` : ''}</div></li>`;
    }).join('')}</ul>`;
}

/** iron age: "Capital of the Kingdom of Whiteford (5 villages)" */
function kingdomHtml(k: BandView['kingdom']): string {
  if (!k) return '';
  const n = k.members;
  const v = VILLAGE(k.place);
  return `<div>${esc(k.capital
    ? T(`Столица на царство ${v}`, `Capital of the Kingdom of ${v}`, `Hauptstadt des Königreichs ${v}`)
    : T(`Част от царство ${v}`, `Part of the Kingdom of ${v}`, `Teil des Königreichs ${v}`))} (${n} ${T(n === 1 ? 'село' : 'села', n === 1 ? 'village' : 'villages', n === 1 ? 'Dorf' : 'Dörfer')})</div>${k.allies?.length ? `<div class="muted">🤝 ${T('Съюзници', 'Allies', 'Verbündete')}: ${k.allies.map((x) => esc(VILLAGE(x))).join(', ')}</div>` : ''}`;
}
function showBand(b: BandView) {
  const members = people.filter((p) => p[4] === b.id);
  const kidsN = members.filter((p) => p[5] < 12).length;
  const sampled = members.length < b.size;
  const tasks = new Map<string, number>();
  for (const p of members) {
    const t = TASK(r.nightTask(p[0], p[3]) ?? TASK_NAMES[TASKS[p[3]]]);
    tasks.set(t, (tasks.get(t) ?? 0) + 1);
  }
  openCard(`
    <h2><span class="dot" style="background:#${b.color.toString(16).padStart(6, '0')}"></span> ${esc(b.settlementName ? VILLAGE(b.settlementName) : B(b.name))}</h2>
    <div class="muted">${b.settlementName ? `${esc(B(b.name))} · ` : ''}${T('от', 'since', 'seit')} ${fmtYear(b.founded)} · ${b.settled ? T('уседнали', 'settled', 'sesshaft') : T('скитат по земята', 'wandering the land', 'ziehen durchs Land')}</div>
    ${b.chief ? `<div>${esc(CHIEF(b.chief.title, isWoman(b.chief.name)))}: <a href="#" data-person="${b.chief.id}">${esc(P(b.chief.name))}</a></div>` : ''}
    ${kingdomHtml(b.kingdom)}
    ${originHtml(b.founder, b.from)}
    ${b.style && WAYS[b.style] ? `<div>${T('Начин на живот', 'Way of life', 'Lebensweise')}: ${esc(L3(...WAYS[b.style]))}</div>` : ''}
    <div class="kpis"><div><span>${T('Хора', 'People', 'Menschen')}</span><b>${shortNum(b.size * r.popScale, LANG)}</b></div>${sampled ? '' : `<div><span>${T('Деца', 'Children', 'Kinder')}</span><b>${shortNum(kidsN * r.popScale, LANG)}</b></div>`}<div><span>${T('Запаси', 'Food', 'Vorräte')}</span><b>${b.food}</b></div></div>
    <h3>${sampled ? T('Дейности на видимите жители', 'Visible residents’ activities', 'Tätigkeiten sichtbarer Bewohner') : T('Какво правят сега', 'What they are doing', 'Was sie gerade tun')}</h3><ul class="deeds">${[...tasks].sort((a, c) => c[1] - a[1]).map(([t, n]) => `<li>${n} ${esc(t)}</li>`).join('')}</ul>
    <h3>${T('Какво знаят', 'What they know', 'Was sie wissen')}</h3><div class="techs">${b.techs.map((t, i) => spectator.button(b.techIds[i], TECH(t)) || `<span class="pill">${esc(TECH(t))}</span>`).join('') || `<span class="muted">${T('Още нищо', 'Nothing yet', 'Noch nichts')}</span>`}</div>
    <h3>${T('Хората', 'The people', 'Die Menschen')}</h3><div class="names">${members.slice(0, 50).map((p) => `<a href="#" data-person="${p[0]}">…</a>`).join(', ')}${(() => {
      // a few dozen by name, the rest only as the number of the real world
      const more = Math.round(b.size * r.popScale) - Math.min(50, members.length);
      return more > 0 ? ` ${T(`и още ${shortNum(more, LANG)}`, `and ${shortNum(more, LANG)} more`, `und ${shortNum(more, LANG)} weitere`)}` : '';
    })()}</div>`);
  // names come from the server one by one; fill them in lazily
  const links = [...document.querySelectorAll<HTMLAnchorElement>('#cardBody .names a')];
  links.forEach(async (a) => {
    const d = await api<PersonDetail>(`/api/person/${a.dataset.person}`).catch(() => null);
    if (d) a.textContent = P(d.name);
  });
  keepInSight(b.x, b.y);
}

/** turn the camera so the village is not hidden behind its own card: to the left of it, or above it on a phone */
function keepInSight(x: number, y: number) {
  const card = ($('#card') as HTMLElement).getBoundingClientRect();
  const p = r.tileTop(x, y), z = cam.tz;
  if (card.left > 140) { cam.tx = p.x - (card.left / 2 - app.screen.width / 2) / z; cam.ty = p.y; }
  else if (card.top > 110) { cam.tx = p.x; cam.ty = p.y - (card.top / 2 - app.screen.height / 2) / z; }
}

// ---------- while you were away ----------

async function whileAway(seen: number) {
  if (!Number.isSafeInteger(seen) || seen < 1) return;
  const world = worldId;
  const query = new URLSearchParams({ after: String(seen), recap: '1', world });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const result = await api<RecapResponse>(`/api/since?${query}`, controller.signal)
    .catch(() => null).finally(() => clearTimeout(timeout));
  if (result?.world !== world || worldId !== world || !result.events?.length || !$('#card').hidden) return;

  const outcomes = recapHighlights(result.events, seen).map((event) => {
    const band = event.bandId !== undefined && Number.isSafeInteger(event.bandId) && event.bandId > 0
      ? bands.find((b) => b.id === event.bandId && Number.isFinite(b.x) && Number.isFinite(b.y)) : null;
    const jump = band
      ? ` <button type="button" class="btn" data-band="${band.id}">${T('На картата', 'Show on map', 'Auf der Karte zeigen')}</button>` : '';
    return eventHtml(event, esc(evText(event)) + jump);
  });
  const empty = result.truncated
    ? T('Нищо значимо в проверените записи.', 'Nothing major in the entries checked.', 'In den geprüften Einträgen steht nichts Bedeutendes.')
    : T('Няма значими събития за обобщението.', 'Nothing major to recap.', 'Nichts Bedeutendes für den Rückblick.');
  const truncated = T(`Проверени са само последните ${RECAP_LIMIT} нови записа. По-старите са в летописа.`,
    `Only the ${RECAP_LIMIT} newest unseen entries were checked. Older entries are in the Chronicle.`,
    `Nur die ${RECAP_LIMIT} neuesten ungelesenen Einträge wurden geprüft. Ältere stehen in der Chronik.`);
  openCard(`<h2>${T('Докато те нямаше', 'While you were away', 'Während du weg warst')}</h2>
    ${outcomes.length ? `<ul class="events">${outcomes.join('')}</ul>` : `<p class="muted">${empty}</p>`}
    ${result.truncated ? `<p class="muted">${truncated}</p>` : ''}`);
}

// ---------- tour mode: the camera wanders by itself ----------

let tourHold = 0;
function stopTour() {
  if (!tour) return;
  tour = false;
  save('letopis.tour', false);
  $('#tourBtn').setAttribute('aria-pressed', 'false');
}
$('#tourBtn').onclick = () => {
  tour = !tour;
  save('letopis.tour', tour);
  $('#tourBtn').setAttribute('aria-pressed', String(tour));
  tourHold = 0;
};
$('#tourBtn').setAttribute('aria-pressed', String(tour));
function tourStep(now: number) {
  if (!tour || now < tourHold || !bands.length) return;
  const b = bands[Math.floor(Math.random() * bands.length)];
  lookAt(b.x, b.y, 1.1 + Math.random() * 0.9);
  tourHold = now + 15000;
}

$('#kidsBtn').onclick = () => {
  kids = !kids;
  save('letopis.kids', kids);
  document.body.classList.toggle('kids', kids);
  $('#kidsBtn').setAttribute('aria-pressed', String(kids));
  r.updateBands(bands, kids);
  renderSide();
};
document.body.classList.toggle('kids', kids);
// inside the Android app: what the phone should tell you about
initApp(() => kids);
setupMenu(!!(window as unknown as { LetopisApp?: unknown }).LetopisApp);
$('#kidsBtn').setAttribute('aria-pressed', String(kids));
// the people as many as live in the game, or as many as lived in the real world that year
const realBtn = $('#realBtn') as HTMLButtonElement;
realBtn.hidden = !!BASE;
realBtn.textContent = T('Истински числа', 'Real numbers', 'Echte Zahlen');
realBtn.title = T('Колко души е имало в истинския свят в тази година', 'How many people lived in the real world that year', 'Wie viele Menschen in jenem Jahr in der echten Welt lebten');
realBtn.setAttribute('aria-pressed', String(realNums));
realBtn.onclick = () => {
  realNums = !realNums;
  save('letopis.realNums', realNums);
  realBtn.setAttribute('aria-pressed', String(realNums));
  location.reload();
};
let night = store('letopis.night', true);
r.night = night;
$('#nightBtn').setAttribute('aria-pressed', String(night));
$('#nightBtn').onclick = () => {
  night = !night;
  r.night = night;
  save('letopis.night', night);
  $('#nightBtn').setAttribute('aria-pressed', String(night));
};
// sounds of the place under the camera; browsers let them start only after a click or a tap
const sound = new Soundscape(r);
// and quiet music of the age; the "Sound" button opens a small panel: each on or off, each with its own volume
let soundOn = store('letopis.sound', true);
let musicOn = store('letopis.music', true);
sound.volume = store('letopis.soundVol', 70) / 100;
music.volume = store('letopis.musicVol', 60) / 100;
($('#sfxVol') as HTMLInputElement).value = String(Math.round(sound.volume * 100));
($('#musicVol') as HTMLInputElement).value = String(Math.round(music.volume * 100));
const showSound = () => {
  $('#sfxToggle').setAttribute('aria-pressed', String(soundOn));
  $('#musicToggle').setAttribute('aria-pressed', String(musicOn));
  $('#soundBtn').setAttribute('aria-pressed', String(soundOn || musicOn));
};
showSound();
const wake = () => {
  if (soundOn) { sound.on = true; sound.start(); }
  if (musicOn) music.start();
};
window.addEventListener('pointerdown', wake, { once: true });
window.addEventListener('keydown', wake, { once: true });
const soundPanel = $('#soundPanel');
$('#soundBtn').onclick = (ev) => {
  ev.stopPropagation();
  soundPanel.hidden = !soundPanel.hidden;
  $('#soundBtn').setAttribute('aria-expanded', String(!soundPanel.hidden));
};
soundPanel.onclick = (ev) => ev.stopPropagation();
document.addEventListener('pointerdown', (ev) => {
  if (!soundPanel.hidden && !(ev.target as HTMLElement).closest('.sound-wrap')) { soundPanel.hidden = true; $('#soundBtn').setAttribute('aria-expanded', 'false'); }
});
$('#sfxToggle').onclick = () => {
  soundOn = !soundOn;
  save('letopis.sound', soundOn);
  sound.on = soundOn;
  if (soundOn) sound.start(); else sound.stop();
  showSound();
};
$('#musicToggle').onclick = () => {
  musicOn = !musicOn;
  save('letopis.music', musicOn);
  if (musicOn) music.start(); else music.stop();
  showSound();
};
($('#sfxVol') as HTMLInputElement).oninput = (ev) => {
  const v = Number((ev.target as HTMLInputElement).value);
  sound.volume = v / 100;
  save('letopis.soundVol', v);
};
($('#musicVol') as HTMLInputElement).oninput = (ev) => {
  const v = Number((ev.target as HTMLInputElement).value);
  music.setVolume(v / 100);
  save('letopis.musicVol', v);
};
// in the Android app nothing plays while the app is in the background
// (the app calls letopisHold itself, the web view does not always say the page is hidden)
const hold = (hidden: boolean) => {
  music.hold(hidden);
  if (hidden) sound.stop();
  else if (soundOn) sound.start();
};
if ((window as unknown as { LetopisApp?: unknown }).LetopisApp) {
  (window as unknown as { letopisHold: typeof hold }).letopisHold = hold;
  document.addEventListener('visibilitychange', () => hold(document.hidden));
}
// the other world: a button to Mars once the first ship has landed there, and back to the Earth
const planetBtn = $('#planetBtn') as HTMLButtonElement;
document.body.classList.toggle('mars', !!BASE);
if (BASE) $('.brand').insertAdjacentHTML('beforeend', ` <span class="planet">· ${T('Марс', 'Mars', 'Mars')}</span>`);
const showPlanet = () => fetch(new URL('api/planets', earthRoot)).then((x) => x.json()).then((pl: { mars: boolean }) => {
  planetBtn.hidden = !BASE && !pl.mars;
  planetBtn.textContent = BASE ? T('Земя', 'Earth', 'Erde') : T('Марс', 'Mars', 'Mars');
  planetBtn.title = BASE ? T('Обратно към Земята', 'Back to the Earth', 'Zurück zur Erde') : T('Колонията на Марс', 'The colony on Mars', 'Die Kolonie auf dem Mars');
}).catch(() => undefined);
void showPlanet();
setInterval(showPlanet, 60_000);
planetBtn.onclick = () => { location.href = new URL(BASE ? './' : 'mars/', earthRoot).href; };
// ---------- more maps: the whole world or one map at a time ----------

/** the tile in the middle of the screen */
function camTile(x = cam.x, y = cam.y): [number, number] {
  const a = x / (TW / 2), b = y / (TH / 2);
  return [(a + b) / 2, (b - a) / 2];
}

/** show another view (the page loads again), looking at `at` in that view's tiles */
function goView(map: string, at: { x: number; y: number; band?: number }) {
  save('letopis.view', map);
  try { sessionStorage.setItem('letopis.focus', JSON.stringify({ ...at, zoom: cam.zoom })); } catch { /* private mode */ }
  location.reload();
}

/** the "Maps" window: a small picture of every map, made on the server every five minutes; a click goes there */
function setupMaps() {
  const g = info.grid;
  const wrap = $('.maps-wrap') as HTMLElement, btn = $('#mapBtn') as HTMLButtonElement, panel = $('#mapsPanel');
  if (BASE) return;
  if (!g || !info.view || g.open.length < 2) {
    // no other land yet: the button says when the maps come and what it takes
    wrap.hidden = false;
    btn.textContent = T('Карти', 'Maps', 'Karten');
    btn.title = T('Картите се отключват, когато хората тръгнат да плават', 'The maps unlock once people set sail', 'Die Karten werden freigeschaltet, sobald die Menschen in See stechen');
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const sail = TECH_ID('sailing', 'Платно');
      const has = bands.some((b) => b.techs.includes('sailing'));
      panel.innerHTML = `<div class="maps-locked"><b>🗺️ ${T('Картите още са заключени', 'The maps are still locked', 'Die Karten sind noch gesperrt')}</b><p>${has
        ? T(`Хората вече знаят „${sail}“. Щом голямо село прати кораб и той намери нова земя, тук ще се появят картите.`, `People already know “${sail}”. As soon as a big village sends a ship and it finds new land, the maps will appear here.`, `Die Menschen kennen schon „${sail}“. Sobald ein großes Dorf ein Schiff schickt und es neues Land findet, erscheinen hier die Karten.`)
        : T(`Ще се отключат, когато хората тръгнат да плават из света. Нужно е откритието „${sail}“, около ${fmtYear(-3100)}.`, `They unlock once people set sail across the world. It takes the discovery “${sail}”, around ${fmtYear(-3100)}.`, `Sie werden freigeschaltet, sobald die Menschen über die Welt segeln. Dafür braucht es die Entdeckung „${sail}“, etwa ${fmtYear(-3100)}.`)}</p></div>`;
      panel.hidden = !panel.hidden;
      btn.setAttribute('aria-expanded', String(!panel.hidden));
    };
    panel.onclick = (ev) => { ev.stopPropagation(); panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
    document.addEventListener('click', () => { if (!panel.hidden) { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); } });
    return;
  }
  const S = g.size;
  const open = (gx: number, gy: number) => g.open.includes(`${gx},${gy}`);
  const [hx, hy] = info.view;
  wrap.hidden = false;
  btn.textContent = T('Карти', 'Maps', 'Karten');
  btn.title = T('Всички открити карти: избери къде да гледаш', 'All the maps found so far: pick where to look', 'Alle bisher entdeckten Karten: wähle, wohin du schaust');
  const draw = () => {
    const stamp = Math.floor(Date.now() / 300_000);
    let html = '<div class="maps-grid">';
    for (let gy = -2; gy <= 2; gy++) for (let gx = -2; gx <= 2; gx++) {
      const i = gx + 2, j = gy + 2;
      const pos = `left:calc(var(--cw) * ${(i - j + 4) / 2});top:calc(var(--ch) * ${(i + j) / 2})`;
      if (!open(gx, gy)) { html += `<div class="closed" style="${pos}"></div>`; continue; }
      html += `<img src="api/minimap?map=${gx},${gy}&t=${stamp}" data-map="${gx},${gy}" style="${pos}" alt="" draggable="false">`;
      if (gx === hx && gy === hy) html += `<div class="maps-ring" style="${pos}"><svg viewBox="0 0 100 50" preserveAspectRatio="none"><polygon points="50,1 99,25 50,49 1,25" fill="none" stroke="#fff" stroke-width="2" vector-effect="non-scaling-stroke"/></svg></div>`;
    }
    panel.innerHTML = `${html}</div><div class="maps-note">${T('Картинките се обновяват на 5 минути', 'The pictures are renewed every 5 minutes', 'Die Bilder werden alle 5 Minuten erneuert')}</div>`;
  };
  btn.onclick = (ev) => {
    ev.stopPropagation();
    panel.hidden = !panel.hidden;
    btn.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) draw();
  };
  panel.onclick = (ev) => {
    ev.stopPropagation();
    const m = (ev.target as HTMLElement).closest('img')?.dataset.map;
    if (!m) return;
    if (m === `${hx},${hy}`) { panel.hidden = true; return; }
    goView(m, { x: S / 2, y: S / 2 });
  };
  document.addEventListener('click', () => { if (!panel.hidden) { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); } });
  const [gx, gy] = [hx, hy];
  const dirs: [string, number, number, string][] = [['mapN', 0, -1, '▲'], ['mapS', 0, 1, '▼'], ['mapW', -1, 0, '◀'], ['mapE', 1, 0, '▶']];
  for (const [id, dx, dy, ch] of dirs) {
    if (!open(gx + dx, gy + dy)) continue;
    const a = document.createElement('button');
    a.id = id;
    a.className = 'btn round map-arrow';
    a.textContent = ch;
    a.onclick = () => {
      const [x, y] = camTile();
      goView(`${gx + dx},${gy + dy}`, { x: dx ? (dx > 0 ? 3 : S - 4) : Math.max(2, Math.min(S - 3, x)), y: dy ? (dy > 0 ? 3 : S - 4) : Math.max(2, Math.min(S - 3, y)) });
    };
    document.body.appendChild(a);
  }
}

// ---------- inside the Android app: everything in a ☰ menu, only the zoom on the map ----------

/**
 * The menu ☰: the buttons in groups. In the app the map keeps only the zoom rail;
 * on the big screen +, −, Maps and Panel stay in the row and the rest goes in the menu.
 */
function setupMenu(inApp: boolean) {
  const ctl = $('.controls') as HTMLElement;
  const wraps = [...ctl.querySelectorAll('.sound-wrap')];
  const maps = wraps.find((w) => w.classList.contains('maps-wrap')) ?? null;
  if (inApp) {
    document.body.classList.add('in-app');
    // the zoom: + on top, a slider, − below, at the bottom right where the thumb is
    const zoom = document.createElement('div');
    zoom.className = 'zoom-rail';
    const slider = document.createElement('input');
    slider.type = 'range'; slider.min = '0'; slider.max = '1000';
    slider.setAttribute('aria-label', T('Мащаб', 'Zoom', 'Zoom'));
    const lo = Math.log(0.18), hi = Math.log(MAX_ZOOM);
    slider.oninput = () => { noteZoom(); cam.tz = Math.exp(lo + (hi - lo) * Number(slider.value) / 1000); };
    let held = false;
    slider.onpointerdown = () => { held = true; };
    slider.onpointerup = slider.onpointercancel = () => { held = false; };
    zoom.append($('#zoomIn'), slider, $('#zoomOut'));
    document.body.appendChild(zoom);
    app.ticker.add(() => { if (!held) slider.value = String(Math.round(((Math.log(cam.tz) - lo) / (hi - lo)) * 1000)); });
  }
  const btn = document.createElement('button');
  btn.id = 'menuBtn'; btn.className = 'btn round'; btn.textContent = '☰';
  btn.setAttribute('aria-label', T('Меню', 'Menu', 'Menü'));
  btn.title = T('Меню', 'Menu', 'Menü');
  btn.setAttribute('aria-expanded', 'false');
  const menu = document.createElement('div');
  menu.id = 'appMenu'; menu.hidden = true;
  const group = (bg: string, en: string, de: string, ...els: (Element | null)[]) => {
    const g = document.createElement('section');
    g.innerHTML = `<h4>${esc(T(bg, en, de))}</h4>`;
    for (const el of els) if (el) g.appendChild(el);
    menu.appendChild(g);
  };
  group('Изглед', 'View', 'Ansicht', spectator.menuButton, $('#tourBtn'), $('#nightBtn'), $('#planetBtn'), ...(inApp ? [maps, $('#sideToggle')] : []));
  group('Звук', 'Sound', 'Ton', wraps.find((w) => w.querySelector('#soundBtn')) ?? null);
  group('Настройки', 'Settings', 'Einstellungen', wraps.find((w) => w.classList.contains('app-wrap')) ?? null, $('#realBtn'), $('#kidsBtn'), $('#langSel'), $('#helpBtn'));
  if (inApp) document.body.append(btn, menu);
  else {
    const wrap = document.createElement('span');
    wrap.className = 'menu-wrap';
    wrap.append(btn, menu);
    ctl.prepend(wrap);
  }
  $('#helpBtn').textContent = `?  ${T('Помощ и новости', 'Help and news', 'Hilfe und Neues')}`;
  const close = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.onclick = (ev) => { ev.stopPropagation(); menu.hidden = !menu.hidden; btn.setAttribute('aria-expanded', String(!menu.hidden)); };
  menu.addEventListener('click', (ev) => {
    ev.stopPropagation();
    // a plain button does its thing and the menu goes; the ones that open their own little panel keep it open
    const b = (ev.target as HTMLElement).closest('button');
    if (b && !b.closest('.sound-wrap')) close();
  });
  document.addEventListener('pointerdown', (ev) => {
    const t = ev.target as HTMLElement;
    if (!menu.hidden && !menu.contains(t) && t !== btn) close();
  });
}

// the panel can hide; a small tab at the edge brings it back, and the choice is remembered
const toggleSide = () => save('letopis.sideHidden', document.body.classList.toggle('side-hidden'));
if (store('letopis.sideHidden', false)) document.body.classList.add('side-hidden');
$('#sideToggle').onclick = toggleSide;
// the language: Bulgarian, English or German
const langSel = $('#langSel') as HTMLSelectElement;
langSel.value = LANG;
langSel.title = T('Език', 'Language', 'Sprache');
langSel.onchange = () => setLang(langSel.value as Lang);

// "?": what is new and a short help; a dot on it while a new version is unread
const helpBtn = $('#helpBtn');
helpBtn.classList.toggle('news', hasNews());
$('#menuBtn').classList.toggle('news', hasNews());
helpBtn.onclick = () => {
  openCard(helpWindowHtml(), false, 'help');
  helpBtn.classList.remove('news');
  $('#menuBtn').classList.remove('news');
};
$('#sideHandle').onclick = toggleSide;

// ---------- frame loop ----------

app.ticker.add((t) => {
  // one bad frame must not freeze the page: Pixi stops its ticker on an error
  try { frameStep(t); } catch (e) { console.error(e); }
});
function frameStep(t: { deltaMS: number; deltaTime: number }) {
  const now = performance.now();
  tourStep(now);
  followStep();
  const k = 1 - Math.pow(0.001, t.deltaMS / 1000 / (tour ? 4 : 0.6));
  cam.x += (cam.tx - cam.x) * k;
  cam.y += (cam.ty - cam.y) * k;
  cam.zoom += (cam.tz - cam.zoom) * k;
  applyCam();
  r.frame(t.deltaTime, Date.now());
  sendViewport(now);
  sound.frame(cam.x, cam.y, cam.zoom, app.screen.width / 2);
  // nothing moves when zoomed far out: while the camera rests too, draw a few times a second only
  const resting = Math.abs(cam.tx - cam.x) + Math.abs(cam.ty - cam.y) < 0.5 && Math.abs(cam.tz - cam.zoom) < 0.002;
  const fps = r.still && resting && !tour && !dragging && pointers.size === 0 ? 12 : 0;
  if (app.ticker.maxFPS !== fps) app.ticker.maxFPS = fps;
  const left = Math.max(0, tickMs - (now - lastTickAt));
  ($('#tickBar') as HTMLElement).style.width = `${100 - (left / tickMs) * 100}%`;
}

// ---------- start ----------

const initial = await early;
if (initial) start(initial);
else {
  const retry = document.createElement('button');
  retry.className = 'btn';
  retry.textContent = T('Картата не се зареди. Опитай отново', 'The map did not load. Try again', 'Die Karte wurde nicht geladen. Erneut versuchen');
  retry.onclick = () => location.reload();
  $('#loading').replaceChildren(retry);
}

function mergeHistory(recent: ChronicleEntry[]) {
  const unique = new Map(recent.map(event => [event.id, event]));
  // Keep the live copy of a duplicate and place delayed history below newer events.
  for (const event of feed) unique.set(event.id, event);
  const ordered = [...unique.values()].sort((a, b) => b.id - a.id).slice(0, 300);
  feed.splice(0, feed.length, ...ordered);
  if (ordered.length) {
    lastEventId = Math.max(lastEventId, ordered[0].id);
    save(`letopis.seen.${worldId}`, lastEventId);
  }
  if (activeTab === 'chronicle') renderSide();
}

function start({ world, snap, recent }: InitialFrame) {
  info = world;
  worldId = info.worldId;
  worldStartedAt = snap.time.startedAt;
  const seenBefore = store<number>(`letopis.seen.${worldId}`, 0);
  lastEventId = Number.isSafeInteger(seenBefore) && seenBefore > 0 ? seenBefore : 0;
  r.setWorld(info);
  api<{ found: SecretFind[] }>('/api/secrets').then((s) => r.setSecrets(s.found.map((f) => f.k))).catch(() => r.setSecrets([]));
  onSnapshot(snap);
  if (Array.isArray(recent)) mergeHistory(recent);
  // the server shows the whole world when the remembered map is gone (a new world)
  if (!BASE && (info.view ? `${info.view[0]},${info.view[1]}` : 'all') !== viewMap) { viewMap = info.view ? `${info.view[0]},${info.view[1]}` : 'all'; save('letopis.view', viewMap); }
  setupMaps();
  let focus: { x: number; y: number; zoom?: number; band?: number } | null = null;
  try { focus = JSON.parse(sessionStorage.getItem('letopis.focus') ?? 'null'); sessionStorage.removeItem('letopis.focus'); } catch { /* none */ }
  overviewUntilInteraction = !!snap.peopleDeferred && snap.population >= 25_000 && !focus && !tour;
  if (focus) {
    lookAt(focus.x, focus.y, focus.zoom ?? 1.3, true);
    if (focus.band) void showGoneBand(focus.band);
  } else if (bands.length) {
    const cx = bands.reduce((s, b) => s + b.x, 0) / bands.length;
    const cy = bands.reduce((s, b) => s + b.y, 0) / bands.length;
    lookAt(cx, cy, overviewUntilInteraction ? 0.45 : 1.3, true);
  } else {
    const c = iso(info.w / 2, info.h / 2);
    cam.x = cam.tx = c.x; cam.y = cam.ty = c.y;
  }
  void TW; void TH;
  $('#loading').remove();
  connect();
  void whileAway(seenBefore);
  if (!Array.isArray(recent)) {
    void api<ChronicleEntry[]>('/api/chronicle?limit=120', AbortSignal.timeout(4000))
      .then(history => { if (Array.isArray(history)) mergeHistory(history); }).catch(() => {});
  }
}
