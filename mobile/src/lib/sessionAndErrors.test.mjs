import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Phone session storage and error mapping (P4-03): the stored session round-trips, an expired
 * or corrupt blob is dropped, instance URLs are normalized, and server error envelopes map to
 * specific Chinese messages plus retry hints.
 */
const libDir = fileURLToPath(new URL('src/lib/', new URL('../../', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'mobile-session-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const name of ['sessionStore', 'errors']) {
  const source = readFileSync(join(libDir, name + '.ts'), 'utf8');
  const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  writeFileSync(join(dir, name + '.mjs'), transpiled.code, 'utf8');
}
const storeModule = await import(pathToFileURL(join(dir, 'sessionStore.mjs')).href);
const errors = await import(pathToFileURL(join(dir, 'errors.mjs')).href);

function memoryKv() {
  const map = new Map();
  return {
    map,
    async getItem(key) { return map.has(key) ? map.get(key) : null; },
    async setItem(key, value) { map.set(key, value); },
    async deleteItem(key) { map.delete(key); },
  };
}

const SAMPLE = {
  token: 'tok-1', expiresAt: '2026-12-31T00:00:00.000Z', sessionId: 'sess-1', instanceUrl: 'https://studio.example',
  user: { id: 'u1', username: 'alice', displayName: '爱丽丝', instanceRole: 'member' },
};

test('P4-03 session store: save, load and clear round-trip through the injected store', async () => {
  const kv = memoryKv();
  const store = storeModule.createSessionStore(kv);
  const now = Date.parse('2026-12-30T00:00:00.000Z');
  assert.equal(await store.load(now), null);
  await store.save(SAMPLE);
  const loaded = await store.load(now);
  assert.deepEqual(loaded, SAMPLE);
  await store.saveInstanceUrl(' https://studio.example/ ');
  assert.equal(await store.loadInstanceUrl(), 'https://studio.example');
  await store.clear();
  assert.equal(await store.load(now), null);
  assert.equal(kv.map.has(storeModule.SESSION_KEY), false, 'clearing removes the credential from storage');
  assert.equal(kv.map.get(storeModule.INSTANCE_URL_KEY), 'https://studio.example', 'clearing keeps the remembered instance URL');
});

test('P4-03 session store: expired and corrupt blobs are rejected and removed', async () => {
  const kv = memoryKv();
  const store = storeModule.createSessionStore(kv);
  await store.save(SAMPLE);
  const afterExpiry = Date.parse('2026-12-31T00:00:01.000Z');
  assert.equal(await store.load(afterExpiry), null, 'an expired session is not restored');
  assert.equal(kv.map.has(storeModule.SESSION_KEY), false, 'the expired blob is deleted');
  for (const bad of ['not json', '{}', '{"token":"t"}', '{"token":"t","expiresAt":"x","sessionId":"s","instanceUrl":"https://a","user":null}', '[1,2]']) {
    assert.equal(storeModule.decodeStoredSession(bad), null, bad);
  }
  assert.equal(storeModule.decodeStoredSession(null), null);
  assert.equal(storeModule.isSessionExpired('not-a-date', 0), true);
  assert.equal(storeModule.normalizeInstanceUrl(''), null);
  assert.equal(storeModule.normalizeInstanceUrl('studio.example'), null, 'a URL must include a scheme');
  assert.equal(storeModule.normalizeInstanceUrl('ftp://studio.example'), null);
  assert.equal(storeModule.normalizeInstanceUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
});

test('P4-03 errors: envelopes map to specific messages and retry hints', () => {
  assert.equal(errors.parseErrorEnvelope(''), null);
  assert.equal(errors.parseErrorEnvelope('not json'), null);
  assert.equal(errors.parseErrorEnvelope('{"error":{"message":"x"}}'), null, 'a missing code is not an envelope');
  const envelope = JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'pairing code is invalid or has expired', requestId: 'r1', details: { code: 'PAIRING_CODE_INVALID' } } });
  const apiError = errors.apiErrorFromResponse(401, envelope);
  assert.equal(apiError.code, 'UNAUTHORIZED');
  assert.equal(apiError.detailCode, 'PAIRING_CODE_INVALID');
  assert.equal(apiError.requestId, 'r1');
  assert.equal(errors.describeApiError(apiError), '配对码无效或已过期，请在电脑上重新生成');
  assert.equal(errors.shouldOfferRetry(apiError), false);
  const limited = errors.apiErrorFromResponse(429, JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down', details: { code: 'PAIRING_RATE_LIMITED' } } }));
  assert.equal(errors.describeApiError(limited), '尝试次数过多，请一分钟后再试');
  assert.equal(errors.shouldOfferRetry(limited), true);
  const stale = errors.apiErrorFromResponse(409, JSON.stringify({ error: { code: 'CONFLICT', message: 'moved', details: { code: 'REVIEW_VERSION_CHANGED' } } }));
  assert.equal(errors.describeApiError(stale), '镜头版本已更新，请刷新后重新核对');
  const plain = errors.apiErrorFromResponse(502, '<html>bad gateway</html>');
  assert.equal(plain.code, 'HTTP_502');
  assert.equal(errors.shouldOfferRetry(plain), true);
  assert.equal(errors.describeApiError(plain), '请求失败（502）');
  assert.equal(errors.describeApiError(new Error('offline')), '网络异常：offline');
  assert.equal(errors.shouldOfferRetry(new Error('offline')), true);
  assert.equal(errors.describeApiError('weird'), '网络异常，请检查实例地址和网络后重试');
  const forbidden = errors.apiErrorFromResponse(403, JSON.stringify({ error: { code: 'FORBIDDEN', message: 'csrf', details: { code: 'CSRF_INVALID' } } }));
  assert.equal(errors.describeApiError(forbidden), '会话校验失败，请重新登录');
  assert.equal(errors.isRetryableStatus(0), true);
  assert.equal(errors.isRetryableStatus(400), false);
});
