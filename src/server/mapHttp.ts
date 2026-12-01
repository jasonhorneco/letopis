import http from 'node:http';
import path from 'node:path';
import { existsSync, statSync, createReadStream, readFileSync } from 'node:fs';
import { createGzip, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const CHANNEL = (process.env.LETOPIS_CHANNEL ?? '').trim();
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.webp': 'image/webp', '.ogg': 'audio/ogg', '.svg': 'image/svg+xml', '.json': 'application/json', '.map': 'application/json', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

export function json(res: http.ServerResponse, data: unknown, status = 200) {
  const body = JSON.stringify(data);
  // the world and the people are big: packed they are about ten times smaller over a slow line
  const zip = body.length > 16384 && /\bgzip\b/.test(String(res.req?.headers['accept-encoding'] ?? ''));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(zip ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}) });
  res.end(zip ? gzipSync(body, { level: 4 }) : body);
}

export function staticFile(p: string, req: http.IncomingMessage, res: http.ServerResponse) {
  let file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
  if (!file.startsWith(PUBLIC) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
  const fresh = file.endsWith('index.html') || file.endsWith('version.json');
  // text (the game script, the atlas list) goes compressed: a few times smaller over a slow line
  const ext = path.extname(file);
  const zip = ['.js', '.css', '.json', '.html', '.svg', '.map', '.webmanifest'].includes(ext) && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    // the page and its version must always be fresh; the rest carries ?v=<build>
    'cache-control': fresh ? 'no-cache' : 'public, max-age=86400',
    ...(zip ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
  });
  if (CHANNEL && file.endsWith('index.html')) {
    // the test server says so in the browser tab: "Летопис - Dev"
    const page = readFileSync(file, 'utf8').replace('<title>Летопис</title>', `<title>Летопис - ${CHANNEL[0].toUpperCase()}${CHANNEL.slice(1)}</title>`);
    res.end(zip ? gzipSync(page) : page);
  } else if (zip) createReadStream(file).pipe(createGzip({ level: 6 })).pipe(res);
  else createReadStream(file).pipe(res);
}
