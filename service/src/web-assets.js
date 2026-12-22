// Files of the web screen (service/web). The service reads them at startup and derives the
// version from their content; an open page checks the version when it connects and reloads
// if the service was updated.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

export const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));

/**
 * @param {string} [dir]
 * @returns {{ files: Map<string, { body: Buffer, type: string }>, version: string }}
 *   files: keyed by URL path, for example /screen.js or /fonts/inter-500.woff2
 */
export function loadWebAssets(dir = WEB_DIR) {
  /** @type {Map<string, { body: Buffer, type: string }>} */
  const files = new Map();
  /** @param {string} sub */
  const walk = (sub) => {
    for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      const type = TYPES[/** @type {keyof typeof TYPES} */ (path.extname(entry.name))];
      if (entry.isDirectory()) walk(rel);
      else if (type) files.set(`/${rel}`, { body: fs.readFileSync(path.join(dir, rel)), type });
    }
  };
  walk('');
  const hash = crypto.createHash('sha256');
  for (const name of [...files.keys()].sort()) {
    hash.update(name);
    hash.update(/** @type {{ body: Buffer }} */ (files.get(name)).body);
  }
  return { files, version: hash.digest('hex').slice(0, 12) };
}
