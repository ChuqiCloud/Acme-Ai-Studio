import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'desktopConnection.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'desktop-conn-test-'));
const modulePath = join(dir, 'desktopConnection.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const dc = await import(pathToFileURL(modulePath).href);

function makeHarness(pref = { mode: 'local', external_url: '' }) {
  const events = [];
  let currentToken = 'stale-token';
  let baseUrl = 'https://old.example';
  const deps = {
    events,
    clearToken() { currentToken = null; events.push('clearToken'); },
    setToken(t) { currentToken = t; events.push('setToken:' + (t || 'null')); },
    setApiBaseUrl(u) { baseUrl = u; events.push('setBase:' + u); },
    clearSessionState() { events.push('clearSession'); },
    clearMediaCache() { events.push('clearMedia'); },
    clearQueryCache() { events.push('clearQuery'); },
    async clearDiskCache() { events.push('clearDisk'); },
    async selectDesktopMode(mode, url) {
      events.push('selectMode:' + mode + ':' + (url || ''));
      assert.equal(currentToken, null, 'token MUST be cleared before selecting/switching');
      if (mode === 'local') {
        return { mode: 'local', instanceUrl: 'http://127.0.0.1:50123', token: 'local-real-token', csrfToken: 'csrf', expiresAt: '2027-01-01T00:00:00.000Z', user: { id: 'u1', username: 'local', displayName: '本机工作台', instanceRole: 'admin' }, session: { id: 's1' } };
      }
      return { mode: 'external', instanceUrl: url };
    },
    async localServerSession() {
      assert.equal(currentToken, null);
      return { token: 'boot-local-token', csrfToken: 'csrf', expiresAt: '2027-01-01T00:00:00.000Z', user: { id: 'u1', username: 'local', displayName: '本机工作台', instanceRole: 'admin' }, session: { id: 's1' }, instanceUrl: 'http://127.0.0.1:50123' };
    },
    async desktopModeGet() { return pref; },
  };
  return { deps, events, getToken: () => currentToken, getBase: () => baseUrl };
}

test('fresh desktop boot defaults to embedded local server and logs straight in', async () => {
  const h = makeHarness();
  const r = await dc.bootDesktopConnection(h.deps);
  assert.equal(r.mode, 'local');
  assert.equal(r.connectedLocal, true);
  assert.equal(r.session.token, 'boot-local-token');
  assert.equal(h.getBase(), 'http://127.0.0.1:50123');
  assert.equal(h.getToken(), 'boot-local-token');
});

test('switching from local to external wipes token and caches BEFORE changing baseUrl', async () => {
  const h = makeHarness();
  await dc.bootDesktopConnection(h.deps);
  h.events.length = 0;
  const r = await dc.switchDesktopConnection('external', 'https://studio.example.com/', h.deps);
  assert.equal(r.session, null);
  assert.equal(h.getToken(), null);
  assert.equal(r.baseUrl, 'https://studio.example.com');
  const baseIdx = h.events.findIndex((e) => e.startsWith('setBase:'));
  assert.ok(baseIdx > h.events.indexOf('clearToken'));
  assert.ok(baseIdx > h.events.indexOf('clearQuery'));
  assert.ok(baseIdx > h.events.indexOf('clearDisk'));
  assert.ok(h.events.includes('clearMedia'));
});

test('switch refuses to proceed when required disk cache cleanup fails (while boot still logs into local safely)', async () => {
  const h = makeHarness();
  const booted = await dc.bootDesktopConnection(h.deps);
  h.events.length = 0;
  h.deps.clearDiskCache = async () => { throw new Error('disk io error'); };
  await assert.rejects(() => dc.switchDesktopConnection('external', 'https://studio.example.com', h.deps), /磁盘缓存/);
  assert.equal(h.getBase(), booted.baseUrl, 'baseUrl stays on previous server after failed cleanup');
  assert.equal(h.getToken(), null, 'token is still wiped even when switching is aborted');
  assert.ok(!h.events.some((e) => e.startsWith('setBase:https://studio.example.com')));
});

test('saved external mode is respected on relaunch without reusing any local token', async () => {
  const h = makeHarness({ mode: 'external', external_url: 'https://ext.example.com' });
  const r = await dc.bootDesktopConnection(h.deps);
  assert.equal(r.mode, 'external');
  assert.equal(r.session, null);
  assert.equal(h.getToken(), null);
  assert.equal(h.getBase(), 'https://ext.example.com');
});
