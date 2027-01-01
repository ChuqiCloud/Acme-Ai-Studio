import test from 'node:test';
import assert from 'node:assert/strict';
import { createGrokVideoAdapter } from '../dist/adapters/video.js';
import { createSecretBox } from '../dist/secrets.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createChannel } from '../dist/domain/channels.js';
import { hashPassword } from '../dist/domain/identity.js';

test('xai_video adapter injects stored encrypted Bearer key into /v1/videos requests and surfaces 403 body verbatim without entering acceptance_unknown', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const box = createSecretBox(Buffer.alloc(32, 9));
  const now = new Date().toISOString();
  await db.query("INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES ('u1', 'admin', 'Admin', ?, 'admin', 'active', ?, ?)", [hashPassword('password-123'), now, now]);
  const actor = { userId: 'u1', username: 'admin', displayName: 'Admin', instanceRole: 'admin', sessionId: 's1', csrfToken: 'c1', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };

  const plaintextKey = 'sk-tokenfree-test-key-DO-NOT-LEAK-987654';
  try {
    const ch = await createChannel(db, actor, box, {
      name: 'TokenFree测试', protocol: 'xai_video',
      baseUrl: 'internal://127.0.0.1:9',
      region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60,
      apiKey: plaintextKey,
    });

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), method: init?.method, headers: { ...(init?.headers || {}) }, body: init?.body });
      const u = String(url);
      if (init?.method === 'POST' && u.endsWith('/v1/videos/generations')) {
        const j = JSON.parse(String(init.body));
        if (j.model === 'will-get-403') {
          return new Response(JSON.stringify({ error: { message: '当前服务拥挤，请稍后再试（渠道权限或接口地址不匹配）' } }), { status: 403, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ request_id: 'req_xai_auth_1', status: 'pending' }), { status: 202, headers: { 'content-type': 'application/json' } });
      }
      if (u.endsWith('/v1/videos/req_xai_auth_1')) {
        return new Response(JSON.stringify({ status: 'running', progress: 20 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = createGrokVideoAdapter({ database: db, secretBox: box, fetchImpl, timeoutMs: 3000 });
    const job = { id: 'job-1', kind: 'video.generate', channelId: ch.id, attemptNo: 1, payload: { model: 'h3-base-extrafast-768p', prompt: '雨夜霓虹测试', durationSeconds: 5, operation: 'video.generate' } };
    const submitted = await adapter.submit(job, { jobId: job.id, channelId: ch.id, payload: job.payload });
    assert.deepEqual(submitted, { kind: 'accepted', remoteId: 'req_xai_auth_1' });
    assert.equal(calls[0].url, 'http://127.0.0.1:9/v1/videos/generations');
    assert.equal(calls[0].headers.authorization, 'Bearer ' + plaintextKey, 'channel API key must be decrypted and injected as Bearer token');

    const polled = await adapter.poll('req_xai_auth_1', { jobId: job.id, channelId: ch.id, payload: job.payload });
    assert.equal(polled.kind, 'running');
    assert.equal(calls[1].headers.authorization, 'Bearer ' + plaintextKey, 'poll request also carries Bearer key');
    assert.equal(calls[1].url, 'http://127.0.0.1:9/v1/videos/req_xai_auth_1');

    // 403 rejection carries the upstream message and is rejected (terminal), NOT acceptance_unknown!
    const failJob = { ...job, id: 'job-403', payload: { ...job.payload, model: 'will-get-403' } };
    const rejected = await adapter.submit(failJob, { jobId: failJob.id, channelId: ch.id, payload: failJob.payload });
    assert.equal(rejected.kind, 'rejected');
    assert.equal(rejected.code, 'UPSTREAM_AUTH_403');
    assert.match(rejected.message, /当前服务拥挤/);
    assert.doesNotMatch(rejected.message, /unexpected vendor status/);
  } finally {
    await db.close();
  }
});
