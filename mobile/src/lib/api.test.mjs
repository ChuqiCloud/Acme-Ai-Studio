import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Phone API client (P4-03): the bearer header is sent on authenticated calls and NOT on the
 * anonymous pairing claim, an error envelope becomes ApiError, and a 401 on an authenticated
 * call triggers the session-expiry callback exactly once per failure.
 */
const libDir = fileURLToPath(new URL('src/lib/', new URL('../../', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'mobile-api-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const name of ['api', 'errors']) {
  const source = readFileSync(join(libDir, name + '.ts'), 'utf8');
  const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  const code = transpiled.code.replaceAll("'./errors'", "'./errors.mjs'").replaceAll('\"./errors\"', '\"./errors.mjs\"');
  writeFileSync(join(dir, name + '.mjs'), code, 'utf8');
}
const apiModule = await import(pathToFileURL(join(dir, 'api.mjs')).href);
const errors = await import(pathToFileURL(join(dir, 'errors.mjs')).href);

function fakeFetch(handler) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const reply = handler(url, init);
      return {
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        text: async () => reply.body,
        headers: { get: (name) => (reply.headers ?? {})[name.toLowerCase()] ?? null },
        arrayBuffer: async () => new TextEncoder().encode(reply.body).buffer,
      };
    },
  };
}

test('P4-03 api client: pairing claim is anonymous, other calls carry the bearer', async () => {
  const fake = fakeFetch((url) => {
    if (url.endsWith('/v1/auth/pairing/claim')) return { status: 200, body: JSON.stringify({ token: 'tok', csrfToken: 'c', expiresAt: 'x', user: { id: 'u', username: 'a', displayName: 'A', instanceRole: 'member', status: 'active' }, session: { id: 's' }, pairing: { id: 'p', deviceName: 'd', devicePlatform: 'ios', claimedAt: 'now' } }) };
    if (url.endsWith('/v1/auth/me')) return { status: 200, body: JSON.stringify({ user: { id: 'u' }, session: { id: 's', expiresAt: 'x' } }) };
    return { status: 200, body: '{}' };
  });
  const client = apiModule.createApiClient({ baseUrl: 'https://studio.example/', token: () => 'tok-123', fetchImpl: fake.fetchImpl });
  const claimed = await client.claimPairing({ code: 'ABCDEF', deviceName: 'phone', platform: 'ios' });
  assert.equal(claimed.token, 'tok');
  assert.equal(fake.calls[0].url, 'https://studio.example/v1/auth/pairing/claim');
  assert.equal(fake.calls[0].init.method, 'POST');
  assert.equal(fake.calls[0].init.headers.authorization, undefined, 'the claim never sends a bearer token');
  assert.deepEqual(JSON.parse(fake.calls[0].init.body), { code: 'ABCDEF', deviceName: 'phone', platform: 'ios' });
  await client.me();
  assert.equal(fake.calls[1].init.headers.authorization, 'Bearer tok-123');
});

test('P4-03 api client: errors become ApiError and a 401 on an authenticated call expires the session', async () => {
  let expired = 0;
  const fake = fakeFetch((url) => {
    if (url.endsWith('/v1/auth/me')) return { status: 401, body: JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'authentication required', requestId: 'r9' } }) };
    if (url.endsWith('/v1/projects/p1/review/annotations')) return { status: 409, body: JSON.stringify({ error: { code: 'CONFLICT', message: 'stale', details: { code: 'REVIEW_VERSION_CHANGED' } } }) };
    if (url.includes('/preview')) return { status: 200, body: 'PNGDATA', headers: { 'content-type': 'image/png', 'x-preview-kind': 'thumbnail' } };
    if (url.endsWith('/v1/notifications?unreadOnly=true&limit=5')) return { status: 200, body: JSON.stringify({ notifications: [], unread: 0 }) };
    return { status: 200, body: '{"ok":true}' };
  });
  const client = apiModule.createApiClient({ baseUrl: 'https://studio.example', token: () => 'tok', fetchImpl: fake.fetchImpl, onUnauthorized: () => { expired += 1; } });
  await assert.rejects(() => client.me(), (error) => error instanceof errors.ApiError && error.status === 401 && error.requestId === 'r9');
  assert.equal(expired, 1, 'a 401 on an authenticated call expires the session');
  await assert.rejects(() => client.annotate('p1', { scope: 'candidate', body: 'x' }), (error) => error instanceof errors.ApiError && error.detailCode === 'REVIEW_VERSION_CHANGED' && expired === 1);
  const preview = await client.candidatePreview('p1', 'c1');
  assert.equal(preview.contentType, 'image/png');
  assert.equal(preview.previewKind, 'thumbnail');
  assert.equal(preview.bytes.length, 7);
  assert.equal(userAgentHeaderOf(fake.calls[fake.calls.length - 1]), 'Bearer tok');
  await client.notifications({ unreadOnly: true, limit: 5 });
  assert.ok(fake.calls[fake.calls.length - 1].url.endsWith('/v1/notifications?unreadOnly=true&limit=5'));
});

function userAgentHeaderOf(call) {
  return call.init.headers.authorization;
}

test('P4-05 api client: healthLive is anonymous and a 401 on it never expires the session', async () => {
  let expired = 0;
  let failHealth = false;
  const fake = fakeFetch((url) => {
    if (url.endsWith('/health/live')) {
      if (failHealth) return { status: 401, body: JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'x', requestId: 'r1' } }) };
      return { status: 200, body: JSON.stringify({ status: 'ok', version: '0.1.0', clientPolicy: { mobile: { minVersion: '0.2.0' } } }) };
    }
    return { status: 200, body: '{}' };
  });
  const client = apiModule.createApiClient({ baseUrl: 'https://studio.example', token: () => 'tok', fetchImpl: fake.fetchImpl, onUnauthorized: () => { expired += 1; } });
  const health = await client.healthLive();
  assert.equal(health.status, 'ok');
  assert.equal(health.version, '0.1.0');
  assert.equal(health.clientPolicy.mobile.minVersion, '0.2.0');
  assert.equal(fake.calls[0].url, 'https://studio.example/health/live');
  assert.equal(fake.calls[0].init.headers.authorization, undefined, 'the health probe never carries the bearer');
  failHealth = true;
  await assert.rejects(() => client.healthLive(), (error) => error instanceof errors.ApiError && error.status === 401);
  assert.equal(expired, 0, 'an anonymous 401 never expires the session');
});
