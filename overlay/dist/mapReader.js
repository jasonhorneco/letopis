// src/server/mapReader.ts
import http from "node:http";
import { openStatsReader } from "./stats-query.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip as createGzip2 } from "node:zlib";

// src/shared/noise.ts
var F2 = 0.5 * (Math.sqrt(3) - 1);
var G2 = (3 - Math.sqrt(3)) / 6;

// src/shared/types.ts
var PEOPLE_PER_BAND = 36;

// src/server/views.ts
var inside = (v, x, y) => x >= v.x0 - 0.5 && y >= v.y0 - 0.5 && x < v.x0 + v.w - 0.5 && y < v.y0 + v.h - 0.5;

// src/server/legacyRows.ts
import { setImmediate as nextTurn } from "node:timers/promises";
async function* legacyRows(message, rows, view) {
  yield JSON.stringify({ ...message, people: void 0 }).slice(0, -1) + ',"people":[';
  let first = true;
  for (let start = 0; start < rows.length; start += 4096 * 9) {
    let chunk = "";
    const end = Math.min(rows.length, start + 4096 * 9);
    for (let i = start; i < end; i += 9) {
      if (view.map && !inside(view, rows[i + 1] / 10, rows[i + 2] / 10)) continue;
      const row = Array.from(rows.subarray(i, i + 9));
      row[1] -= view.x0 * 10;
      row[2] -= view.y0 * 10;
      chunk += (first ? "" : ",") + JSON.stringify(row);
      first = false;
    }
    if (chunk) yield chunk;
    await nextTurn();
  }
  yield "]}";
}

// src/server/mapReader.ts
import { parentPort, workerData } from "node:worker_threads";
import { WebSocket, WebSocketServer } from "ws";

// src/server/mapHttp.ts
import path from "node:path";
import { existsSync, statSync, createReadStream, readFileSync } from "node:fs";
import { createGzip, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
var PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
var CHANNEL = (process.env.LETOPIS_CHANNEL ?? "").trim();
var MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ogg": "audio/ogg",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".map": "application/json",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json"
};
function json(res, data, status = 200) {
  const body = JSON.stringify(data);
  const zip = body.length > 16384 && /\bgzip\b/.test(String(res.req?.headers["accept-encoding"] ?? ""));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...zip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {} });
  res.end(zip ? gzipSync(body, { level: 4 }) : body);
}
function staticFile(p, req, res) {
  let file = path.normalize(path.join(PUBLIC, p === "/" ? "index.html" : p));
  if (!file.startsWith(PUBLIC) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(PUBLIC, "index.html");
  const fresh = file.endsWith("index.html") || file.endsWith("version.json");
  const ext = path.extname(file);
  const zip = [".js", ".css", ".json", ".html", ".svg", ".map", ".webmanifest"].includes(ext) && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    // the page and its version must always be fresh; the rest carries ?v=<build>
    "cache-control": fresh ? "no-cache" : "public, max-age=86400",
    ...zip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}
  });
  if (CHANNEL && file.endsWith("index.html")) {
    const page = readFileSync(file, "utf8").replace("<title>\u041B\u0435\u0442\u043E\u043F\u0438\u0441</title>", `<title>\u041B\u0435\u0442\u043E\u043F\u0438\u0441 - ${CHANNEL[0].toUpperCase()}${CHANNEL.slice(1)}</title>`);
    res.end(zip ? gzipSync(page) : page);
  } else if (zip) createReadStream(file).pipe(createGzip({ level: 6 })).pipe(res);
  else createReadStream(file).pipe(res);
}

// src/server/mapReader.ts
var port = parentPort;
var frame;
var readHistoricalStats;
var warming = /* @__PURE__ */ new Set();
function planet(red) {
  return red ? frame.mars : frame.earth;
}
function mapOf(p, key) {
  const [gx, gy] = (key ?? "").split(",").map(Number);
  return p.maps.find((m) => m.view.key === `${gx},${gy}`) ?? p.maps.find((m) => m.view.key === "0,0") ?? p.maps[0];
}
function people(rows, view, region) {
  if (region === null) return [];
  const result = [];
  const row = (i) => {
    const a = Array.from(rows.subarray(i, i + 9));
    a[1] -= view.x0 * 10;
    a[2] -= view.y0 * 10;
    return a;
  };
  const groups = /* @__PURE__ */ new Map();
  let focus;
  for (let i = 0; i < rows.length; i += 9) {
    const x = rows[i + 1] / 10, y = rows[i + 2] / 10;
    if (view.map && !inside(view, x, y)) continue;
    if (!region) {
      result.push(row(i));
      continue;
    }
    const id = rows[i];
    if (region.focus === id) {
      focus = row(i);
      continue;
    }
    if (!("left" in region) || x - view.x0 < region.left || x - view.x0 > region.right || y - view.y0 < region.top || y - view.y0 > region.bottom) continue;
    const band = rows[i + 4];
    let group = groups.get(band);
    if (!group) groups.set(band, group = []);
    const mixed = Math.imul(id ^ id >>> 16, 73244475);
    const rank = ((mixed ^ mixed >>> 16) >>> 0) - (rows[i + 7] ? 2 : rows[i + 8] ? 1 : 0) * 2 ** 32;
    const last = group[group.length - 1];
    if (group.length === PEOPLE_PER_BAND && (rank > last.rank || rank === last.rank && id >= rows[last.offset])) continue;
    group.push({ offset: i, rank });
    group.sort((a, b) => a.rank - b.rank || rows[a.offset] - rows[b.offset]);
    if (group.length > PEOPLE_PER_BAND) group.pop();
  }
  if (focus) result.push(focus);
  const samples = [...groups].sort(([a], [b]) => a - b);
  for (let j = 0; j < PEOPLE_PER_BAND; j++) for (const [band, group] of samples) {
    if (result.length === 1024) return result;
    if (group[j] && !(focus?.[4] === band && j === PEOPLE_PER_BAND - 1)) result.push(row(group[j].offset));
  }
  return result;
}
function sameOrigin(req) {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") return false;
  if (site === "same-origin") return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && (url.host === req.headers.host || url.origin === process.env.LETOPIS_PUBLIC_ORIGIN);
  } catch {
    return false;
  }
}
var exportsInFlight = 0;
var exportLimit = 2;
async function fullHttp(req, res, p, m) {
  if (exportsInFlight >= exportLimit) return json(res, { error: "busy" }, 503);
  exportsInFlight++;
  try {
    const gzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...gzip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}
    });
    res.setTimeout(3e4, () => res.destroy());
    const stream = Readable.from(legacyRows(m.snap, p.rows, m.view));
    if (gzip) await pipeline(stream, createGzip2({ level: 4 }), res);
    else await pipeline(stream, res);
  } catch {
    res.destroy();
  } finally {
    res.setTimeout(0);
    exportsInFlight--;
  }
}
var owner = new http.Agent({ keepAlive: true, maxSockets: 16 });
var waiting = 0;
function ownerRequest(req, res, world) {
  if (waiting >= 128) return json(res, { error: "busy" }, 503);
  waiting++;
  const upstream = http.request({
    socketPath: workerData.socketPath,
    path: req.url,
    method: req.method,
    agent: owner,
    headers: { "accept-encoding": req.headers["accept-encoding"] ?? "", "x-letopis-world": world }
  }, (incoming) => {
    res.writeHead(incoming.statusCode ?? 500, incoming.headers);
    incoming.on("error", () => res.destroy());
    incoming.pipe(res);
  });
  res.once("close", () => {
    waiting--;
    upstream.destroy();
  });
  upstream.on("error", () => {
    if (!res.headersSent && !res.destroyed) json(res, { error: "unavailable" }, 503);
  });
  req.pipe(upstream);
}
var server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && !sameOrigin(req)) return json(res, { error: "forbidden" }, 403);
    if (u.pathname === "/mars") {
      res.writeHead(308, { location: "mars/" + u.search });
      return res.end();
    }
    const red = u.pathname === "/mars" || u.pathname.startsWith("/mars/");
    const path2 = red ? u.pathname.slice(5) || "/" : u.pathname;
    if (!path2.startsWith("/api/")) return staticFile(path2, req, res);
    if (path2 === "/api/planets") return json(res, { mars: !!frame.mars, marsPeople: frame.mars?.maps[0].snap.population ?? 0 });
    const p = planet(red);
    if (!p) return json(res, { error: "\u041C\u0430\u0440\u0441 \u043E\u0449\u0435 \u0435 \u043F\u0443\u0441\u0442" }, 404);
    const m = mapOf(p, u.searchParams.get("map"));
    if (path2 === "/api/health") return json(res, { ok: true, world: p.id, year: m.snap.time.year, population: m.snap.population, tick: m.snap.time.tick });
    if (path2 === "/api/discoveries") {
      if (p.discoveries) return json(res, p.discoveries);
      if (warming.size >= 128) return json(res, { error: "busy" }, 503);
      const send = () => json(res, p.discoveries);
      warming.add(send);
      res.once("close", () => warming.delete(send));
      return;
    }
    if (req.method === "GET") {
      if (path2 === "/api/heroes") return json(res, p.heroes);
      if (path2 === "/api/famous") return json(res, p.famous);
      if (path2 === "/api/secrets") return json(res, p.secrets);
      if (path2 === "/api/stats") {
        if (u.search === "?span=500") return json(res, p.stats[500]);
        if (u.search === "?span=1000") return json(res, p.stats[1e3]);
        // Query committed history without waiting for the simulation owner.
        readHistoricalStats ??= openStatsReader(workerData.statsFile);
        return json(res, readHistoricalStats(p.id, u.searchParams));
      }
    }
    if (path2 === "/api/world") return json(res, m.world);
    if (path2 === "/api/map-frame") return json(res, { world: m.world, snap: { ...m.snap, peopleDeferred: true }, recent: p.recent });
    if (path2 === "/api/snapshot" && u.searchParams.get("overview") !== "1" && m.snap.population >= 25e3)
      return void fullHttp(req, res, p, m);
    if (path2 === "/api/snapshot") return json(res, u.searchParams.get("overview") === "1" ? { ...m.snap, peopleDeferred: true } : { ...m.snap, people: people(p.rows, m.view) });
    ownerRequest(req, res, p.id);
  } catch {
    if (!res.headersSent) json(res, { error: "unavailable" }, 503);
    else res.destroy();
  }
});
var viewers = /* @__PURE__ */ new Map();
var wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: { threshold: 4096, zlibDeflateOptions: { level: 3 } } });
function parseRegion(m) {
  if (!m || typeof m !== "object") return void 0;
  const { left, top, right, bottom, focus } = m;
  const focused = typeof focus === "number" && Number.isSafeInteger(focus) && focus > 0 ? focus : void 0;
  if (left === void 0 && top === void 0 && right === void 0 && bottom === void 0 && focused !== void 0) return { focus: focused };
  if (typeof left !== "number" || typeof top !== "number" || typeof right !== "number" || typeof bottom !== "number") return void 0;
  if (![left, top, right, bottom].every((n) => Number.isFinite(n) && Math.abs(n) <= 1e6) || right < left || bottom < top) return void 0;
  return { left, top, right, bottom, ...focused !== void 0 ? { focus: focused } : {} };
}
async function sendFull(ws, viewer, message, p, view) {
  if (viewer.streaming || exportsInFlight >= exportLimit) {
    ws.close(1013, "Retry");
    return;
  }
  viewer.streaming = true;
  exportsInFlight++;
  const deadline = setTimeout(() => ws.terminate(), 6e4);
  try {
    for await (const chunk of legacyRows(message, p.rows, view)) {
      if (ws.readyState !== WebSocket.OPEN) return;
      await new Promise((resolve, reject) => ws.send(chunk, { binary: false, fin: chunk === "]}", compress: true }, (e) => e ? reject(e) : resolve()));
    }
  } catch {
    ws.terminate();
  } finally {
    clearTimeout(deadline);
    exportsInFlight--;
    viewer.streaming = false;
  }
}
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url ?? "/", "http://x");
  if (u.pathname !== "/ws" && u.pathname !== "/mars/ws") return socket.destroy();
  if (!sameOrigin(req) || u.pathname === "/mars/ws" && !frame.mars) {
    socket.destroy();
    return;
  }
  const red = u.pathname === "/mars/ws";
  wss.handleUpgrade(req, socket, head, (ws) => {
    const v = { red, map: u.searchParams.get("map"), overview: u.searchParams.get("overview") === "1", region: null, revision: 0 };
    const p = planet(red), m = mapOf(p, v.map);
    if (u.searchParams.has("world") && (u.searchParams.get("world") !== p.id || u.searchParams.get("terrain") !== JSON.stringify(m.world.grid?.open ?? []))) {
      ws.send('{"t":"newworld"}');
      ws.close();
      return;
    }
    viewers.set(ws, v);
    if (!v.overview && m.snap.population >= 25e3) void sendFull(ws, v, m.snap, p, m.view);
    else ws.send(JSON.stringify(v.overview ? { ...m.snap, peopleDeferred: true } : { ...m.snap, people: people(p.rows, m.view) }));
    if (v.overview) ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message?.t !== "viewport" || !Number.isSafeInteger(message.revision) || message.revision <= v.revision) return;
      const region = message.region === null ? null : parseRegion(message.region);
      if (region === void 0) return;
      v.revision = message.revision;
      v.region = region;
      clearTimeout(v.timer);
      v.timer = setTimeout(() => {
        const p2 = planet(v.red);
        if (ws.bufferedAmount > 8 * 1024 * 1024) {
          ws.terminate();
          return;
        }
        if (p2 && ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ t: "people", revision: v.revision, people: people(p2.rows, mapOf(p2, v.map).view, v.region) }));
      }, 120);
    });
    const remove = () => {
      clearTimeout(v.timer);
      viewers.delete(ws);
    };
    ws.on("close", remove);
    ws.on("error", remove);
  });
});
port.on("message", (next) => {
  if ("secretUpdate" in next) {
    const { red, world, found } = next.secretUpdate;
    const current = planet(red);
    if (current?.id === world) current.secrets = { found };
    port.postMessage("secret committed");
    return;
  }
  if ("discoveryInit" in next) {
    frame.earth.discoveries = next.earth;
    if (frame.mars && next.mars) frame.mars.discoveries = next.mars;
    for (const send of warming) send();
    warming.clear();
    return;
  }
  const previous = frame;
  frame = next;
  if (!previous) {
    server.listen(workerData.port, process.env.LETOPIS_HOST, () => {
      const address = server.address();
      port.postMessage(typeof address === "object" && address ? address.port : workerData.port);
    });
    return;
  }
  for (const [ws, v] of viewers) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (v.streaming || ws.bufferedAmount > 8 * 1024 * 1024) {
      ws.terminate();
      continue;
    }
    clearTimeout(v.timer);
    if (previous.earth.id !== frame.earth.id) {
      ws.send('{"t":"newworld"}');
      continue;
    }
    if (!v.red && frame.grew) {
      ws.send(JSON.stringify({ t: "grew", ...frame.grew }));
      continue;
    }
    const p = planet(v.red);
    if (!p) continue;
    const m = mapOf(p, v.map);
    if (!v.overview && m.snap.population >= 25e3) {
      void sendFull(ws, v, m.delta, p, m.view);
      continue;
    }
    ws.send(JSON.stringify({
      ...m.delta,
      people: people(p.rows, m.view, v.overview ? v.region : void 0),
      peopleRevision: v.overview ? v.revision : void 0
    }));
  }
  port.postMessage("committed");
});
