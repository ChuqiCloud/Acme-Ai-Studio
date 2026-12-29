/**
 * Serves the built web app for local review and UI tests.
 *
 * The built `dist/` is static, but the studio needs the same origin for its API calls, so this
 * small server forwards `/v1`, `/health`, `/openapi.json` and `/media` to the running API and
 * answers everything else from `dist/`. That keeps browser cookies, CSRF and relative URLs
 * identical to a production deployment behind one host.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = join(here, '..', 'dist');
const apiBase = process.env.ACME_API_URL ?? 'http://127.0.0.1:8787';
const port = Number(process.env.WEB_PORT ?? 4173);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

const PROXIED = ['/v1/', '/health/', '/openapi.json', '/media/'];

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (PROXIED.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix))) {
    const target = new URL(apiBase);
    const proxy = httpRequest(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: target.host },
      },
      (upstream) => {
        res.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(res);
      },
    );
    proxy.on('error', () => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UPSTREAM_UNAVAILABLE', message: 'API is not running on ' + apiBase, requestId: '' } }));
    });
    req.pipe(proxy);
    return;
  }
  void serveStatic(url.pathname, res);
});

async function serveStatic(pathname, res) {
  const relative = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const candidate = join(root, relative);
  const file = await statSafe(candidate);
  const target = file !== null && file.isFile() ? candidate : join(root, 'index.html');
  const found = await statSafe(target);
  if (found === null) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not built yet: run npm run build in web/');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(target)] ?? 'application/octet-stream' });
  createReadStream(target).pipe(res);
}

async function statSafe(path) {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

server.listen(port, '127.0.0.1', () => {
  process.stdout.write('web preview on http://127.0.0.1:' + port + ' (api ' + apiBase + ')\n');
});
