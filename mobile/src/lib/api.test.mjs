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

test('P4-06 api client: sync overview, inline setting preview, quote confirm header and batch dispatch', async () => {
  const fake = fakeFetch((url, init) => {
    if (url.endsWith('/v1/projects/p1/sync-overview')) return { status: 200, body: JSON.stringify({ version: '2026-12-31.p4-06', generatedAt: 'x', project: { id: 'p1', role: 'owner' }, combination: { skills: [], pins: [], presets: [], builtinPresets: [] }, approvalScope: null, settingCards: [], egress: { egressPolicy: 'internal_only', policyVersion: 2, updatedAt: 'x', routes: [] }, repairShots: [], counts: { skills: 0, settingCards: 0, routes: 0, repairShots: 0 } }) };
    if (url.endsWith('/setting-artifacts/a1/preview')) return { status: 200, body: 'PNGDATA', headers: { 'content-type': 'image/png', 'x-preview-kind': 'original' } };
    if (url.endsWith('/skill-quotes/q1/confirm')) return { status: 201, body: JSON.stringify({ reservationId: 'r1', quoteId: 'q1', idempotencyKey: init.headers['Idempotency-Key'], status: 'confirmed', amount: 1200, currency: 'CNY', replayed: false, nodeCount: 2, shotIds: ['s1'], outboxIds: ['o1'], budget: {} }) };
    if (url.endsWith('/skill-quotes/q1/batch')) return { status: 201, body: JSON.stringify({ batchId: 'b1', projectId: 'p1', quoteId: 'q1', reservationId: 'r1', status: 'pending', total: 2, produced: 0, failed: 0, cancelled: 0, blocked: 0, pending: 2 }) };
    return { status: 200, body: '{}' };
  });
  const client = apiModule.createApiClient({ baseUrl: 'https://studio.example', token: () => 'tok', fetchImpl: fake.fetchImpl });
  const overview = await client.syncOverview('p1');
  assert.equal(overview.version, '2026-12-31.p4-06');
  assert.equal(fake.calls[fake.calls.length - 1].init.headers.authorization, 'Bearer tok');
  const preview = await client.settingArtifactPreview('p1', 'a1');
  assert.equal(preview.contentType, 'image/png');
  assert.equal(preview.previewKind, 'original');
  assert.equal(preview.bytes.length, 7);
  const confirmed = await client.confirmSkillQuote('p1', 'q1', 'mobile-q1-digest');
  assert.equal(confirmed.reservationId, 'r1');
  const confirmCall = fake.calls[fake.calls.length - 1];
  assert.equal(confirmCall.init.method, 'POST');
  assert.equal(confirmCall.init.headers['Idempotency-Key'], 'mobile-q1-digest');
  assert.equal(confirmCall.init.headers.authorization, 'Bearer tok');
  const batch = await client.dispatchQuoteBatch('p1', 'q1');
  assert.equal(batch.batchId, 'b1');
  assert.equal(fake.calls[fake.calls.length - 1].init.method, 'POST');
  assert.ok(fake.calls[fake.calls.length - 1].url.endsWith('/v1/projects/p1/skill-quotes/q1/batch'));
});

test('P4-06 api client: quote confirm refusals get dedicated phone copy', () => {
  const requote = new errors.ApiError(409, 'REQUOTE_REQUIRED', 'stale', 'r1', { code: 'QUOTE_STALE' });
  assert.equal(errors.describeApiError(requote), '报价条款已变化，需要重新报价后再确认');
  const budget = new errors.ApiError(402, 'BUDGET_EXCEEDED', 'over', 'r2', { code: 'BUDGET_EXCEEDED' });
  assert.equal(errors.describeApiError(budget), '项目预算不足，无法确认这份报价');
  const mismatch = new errors.ApiError(409, 'CONFLICT', 'x', 'r3', { code: 'ACTOR_MISMATCH' });
  assert.equal(errors.describeApiError(mismatch), '这份报价由其他账号冻结，只能由该账号确认');
  const confirmed = new errors.ApiError(409, 'CONFLICT', 'x', 'r4', { code: 'QUOTE_ALREADY_CONFIRMED' });
  assert.equal(errors.describeApiError(confirmed), '这份报价已经确认过了');
});

test('preview.17 api client: media objects, file content bytes and 401 expiry, shots, episodes, adopt', async () => {
  let expired = 0;
  const fake = fakeFetch((url, init) => {
    if (url.endsWith('/v1/projects/p1/media-objects')) {
      return { status: 200, body: JSON.stringify({ mediaObjects: [{ id: 'm1', projectId: 'p1', fileId: 'f1', kind: 'image', contentType: 'image/png', name: 'a.png' }] }) };
    }
    if (url.endsWith('/v1/projects/p1/files/f1/content')) {
      return { status: 200, body: 'PNGDATA', headers: { 'content-type': 'image/png' } };
    }
    if (url.endsWith('/v1/projects/p1/files/f401/content')) {
      return { status: 401, body: JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'x', requestId: 'r401' } }) };
    }
    if (url.endsWith('/v1/projects/p1/shots')) {
      return { status: 200, body: JSON.stringify({ shots: [{ id: 's1', projectId: 'p1', episodeId: null, shotNo: 1, title: '开场', description: '', shotSize: null, cameraMove: null, durationFrames: 72, status: 'draft', lockVersion: 1 }] }) };
    }
    if (url.endsWith('/v1/projects/p1/episodes')) {
      return { status: 200, body: JSON.stringify({ episodes: [{ id: 'e1', projectId: 'p1', episodeNo: 1, title: '第一集' }] }) };
    }
    if (url.endsWith('/v1/projects/p1/shots/s1/adoption')) {
      return { status: 201, body: JSON.stringify({ adoption: { id: 'a2', candidateId: 'c2' }, previous: null, state: {} }) };
    }
    return { status: 200, body: '{}' };
  });
  const client = apiModule.createApiClient({ baseUrl: 'https://studio.example', token: () => 'tok', fetchImpl: fake.fetchImpl, onUnauthorized: () => { expired += 1; } });

  const media = await client.mediaObjects('p1');
  assert.equal(media.mediaObjects.length, 1);
  assert.equal(media.mediaObjects[0].kind, 'image');
  assert.equal(fake.calls[fake.calls.length - 1].init.headers.authorization, 'Bearer tok');

  const content = await client.fileContent('p1', 'f1');
  assert.equal(content.contentType, 'image/png');
  assert.equal(content.bytes.length, 7);
  assert.equal(fake.calls[fake.calls.length - 1].url, 'https://studio.example/v1/projects/p1/files/f1/content');
  assert.equal(fake.calls[fake.calls.length - 1].init.headers.authorization, 'Bearer tok');

  const shots = await client.shots('p1');
  assert.equal(shots.shots[0].shotNo, 1);
  assert.equal(shots.shots[0].durationFrames, 72);

  const episodes = await client.episodes('p1');
  assert.equal(episodes.episodes[0].title, '第一集');

  const adopted = await client.adoptCandidate('p1', 's1', { candidateId: 'c2', expectedAdoptionId: null });
  assert.equal(adopted.adoption.id, 'a2');
  const adoptCall = fake.calls[fake.calls.length - 1];
  assert.equal(adoptCall.init.method, 'POST');
  assert.equal(adoptCall.init.headers.authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(adoptCall.init.body), { candidateId: 'c2', expectedAdoptionId: null });

  await assert.rejects(() => client.fileContent('p1', 'f401'), (error) => error instanceof errors.ApiError && error.status === 401);
  assert.equal(expired, 1, 'a 401 on file content expires the session');
});

test('preview.17 api client: adoption refusals get dedicated phone copy', () => {
  assert.equal(errors.describeApiError(new errors.ApiError(409, 'CONFLICT', 'x', 'r1', { code: 'ADOPTION_CONFLICT' })), '镜头采纳版本已更新，请刷新后重试');
  assert.equal(errors.describeApiError(new errors.ApiError(409, 'CONFLICT', 'x', 'r2', { code: 'ADOPTION_UNCHANGED' })), '这个候选已经是当前采纳版本');
  assert.equal(errors.describeApiError(new errors.ApiError(400, 'VALIDATION_FAILED', 'x', 'r3', { code: 'CANDIDATE_NOT_READY' })), '候选尚未就绪，暂时无法采纳');
});
