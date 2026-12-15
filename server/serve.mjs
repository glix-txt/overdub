// Production server: serves the built site (dist/) and the room relay at /relay on one port.
// Run `npm run build` first. The host terminates HTTPS (needed for the microphone).

import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachRelay } from './relay.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PORT = Number(process.env.PORT) || 8080;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'microphone=(self), camera=()',
};

function fileFor(urlPath) {
  let p;
  try {
    p = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }
  const full = normalize(join(ROOT, p));
  if (full !== ROOT && !full.startsWith(ROOT + sep)) return null; // no escaping dist/
  try {
    const st = statSync(full);
    if (st.isFile()) return { full, size: st.size };
    if (st.isDirectory()) {
      const idx = join(full, 'index.html');
      return { full: idx, size: statSync(idx).size };
    }
  } catch {}
  return null;
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, SECURITY_HEADERS).end();
    return;
  }
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain', ...SECURITY_HEADERS }).end('ok');
    return;
  }
  const f = fileFor(req.url ?? '/') ?? fileFor('/index.html');
  if (!f) {
    res.writeHead(404, SECURITY_HEADERS).end('Not found');
    return;
  }
  const hashed = (req.url ?? '').startsWith('/assets/');
  res.writeHead(200, {
    'Content-Type': TYPES[extname(f.full)] ?? 'application/octet-stream',
    'Content-Length': f.size,
    // Vite names built assets by content hash, so they can be cached for good.
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') return res.end();
  createReadStream(f.full).pipe(res);
});

attachRelay(server);
server.listen(PORT, () => console.log(`Overdub on http://localhost:${PORT}`));
