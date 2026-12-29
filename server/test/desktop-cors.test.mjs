import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp, bearer } from './helpers.mjs';

test('P4-02 desktop CORS: preflight from the Tauri origin is answered, other origins are not', async () => {
  const ctx = await setupAuthedApp();
  try {
    // Preflight from the desktop shell origin: 204 with the allowlist headers, no body.
    const preflight = await ctx.app.inject({
      method: 'OPTIONS',
      url: '/v1/projects',
      headers: {
        origin: 'http://tauri.localhost',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type,idempotency-key',
      },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'http://tauri.localhost');
    assert.match(String(preflight.headers['access-control-allow-methods']), /POST/);
    assert.match(String(preflight.headers['access-control-allow-headers']), /authorization/);
    assert.match(String(preflight.headers['access-control-allow-headers']), /idempotency-key/);
    assert.equal(preflight.headers['access-control-allow-credentials'], undefined);

    // A real cross-origin bearer request also carries the allow-origin header.
    const me = await ctx.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { ...bearer(ctx.admin.token), origin: 'tauri://localhost' },
    });
    assert.equal(me.statusCode, 200);
    assert.equal(me.headers['access-control-allow-origin'], 'tauri://localhost');
    assert.equal(me.headers.vary, 'Origin');

    // A random website origin gets no CORS grant, and its preflight does not succeed.
    const evil = await ctx.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { ...bearer(ctx.admin.token), origin: 'https://evil.example' },
    });
    assert.equal(evil.headers['access-control-allow-origin'], undefined);
    const evilPreflight = await ctx.app.inject({
      method: 'OPTIONS',
      url: '/v1/projects',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    assert.notEqual(evilPreflight.statusCode, 204);
    assert.equal(evilPreflight.headers['access-control-allow-origin'], undefined);

    // An unauthenticated desktop request still gets proper CORS headers on its 401, so the shell
    // sees the real envelope instead of an opaque network error.
    const anon = await ctx.app.inject({ method: 'GET', url: '/v1/projects', headers: { origin: 'http://tauri.localhost' } });
    assert.equal(anon.statusCode, 401);
    assert.equal(anon.headers['access-control-allow-origin'], 'http://tauri.localhost');
  } finally {
    await ctx.cleanup();
  }
});
