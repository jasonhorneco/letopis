import { build } from 'esbuild';
import { journalEngine } from './journal-engine.mjs';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// every build gets its own id: the page reloads itself when the server runs a newer build
const BUILD = process.env.LETOPIS_BUILD || Date.now().toString(36);
// shown version: package.json "1.7.0" -> "1.07". Small change: minor +1, big change: major +1 and minor 0.
const [major, minor] = JSON.parse(readFileSync('package.json', 'utf8')).version.split('.');
const vaultVersion = process.env.LETOPIS_VAULT_VERSION ?? '';
if (vaultVersion && (vaultVersion !== vaultVersion.trim() ||
  !/^(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){1,2}$/u.test(vaultVersion))) {
  throw new Error('Invalid LETOPIS_VAULT_VERSION');
}
const VERSION = vaultVersion || `${major}.${minor.padStart(2, '0')}`;

mkdirSync('dist/public', { recursive: true });
cpSync('public', 'dist/public', { recursive: true });

await build({
  entryPoints: {
    server: 'src/server/index.ts',
    mapReader: 'src/server/mapReader.ts',
    'stats-query': 'src/server/stats-query.js',
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outdir: 'dist',
  external: ['ws', './stats-query.js'],
  define: { __LETOPIS_JOURNAL_ENGINE__: JSON.stringify(journalEngine()) },
  sourcemap: true,
});

await build({
  entryPoints: ['src/client/main.ts'],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  outfile: 'dist/public/app.js',
  minify: true,
  define: { __BUILD__: JSON.stringify(BUILD), __VERSION__: JSON.stringify(VERSION) },
  sourcemap: true,
});
// cache busting for the browser
const html = readFileSync('dist/public/index.html', 'utf8')
  .replace('href="style.css"', `href="style.css?v=${BUILD}"`)
  .replace('src="app.js"', `src="app.js?v=${BUILD}"`);
writeFileSync('dist/public/index.html', html);
writeFileSync('dist/public/version.json', JSON.stringify({ build: BUILD, version: VERSION }));
console.log('build ok', VERSION, BUILD);
