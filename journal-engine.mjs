import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function journalEngine(root = path.dirname(fileURLToPath(import.meta.url))) {
  const hash = createHash('sha256');
  function add(name) {
    const bytes = readFileSync(path.join(root, name));
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  function walk(name) {
    for (const entry of readdirSync(path.join(root, name), { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const child = name + '/' + entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) add(child);
      else throw new Error('Unexpected journal engine source: ' + child);
    }
  }
  add('package-lock.json');
  add('build.mjs');
  add('journal-engine.mjs');
  walk('src/server');
  walk('src/shared');
  return hash.digest('hex');
}
