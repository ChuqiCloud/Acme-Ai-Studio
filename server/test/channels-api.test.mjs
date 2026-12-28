import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecretBox, createSecretBoxFromEnv, maskSecret, SecretDecryptError } from '../dist/secrets.js';
import { bootstrap, bearer, createUserViaApi, loginViaApi, setupAuthedApp } from './helpers.mjs';

const SECRET = 'sk-live-topsecret-1234567890';
const ROTATED = 'sk-rotated-topsecret-abcdefghij';

test('admin channels API: admin-only access, masked credentials, rotation/disable audit, rate history, capabilities', async () => {
  const ctx = await setupAuthedApp();
  const { app, inject, cleanup } = ctx;
  try {
    // A non-admin member is forbidden on every admin channel route.
    await createUserViaApi(inject, 'member1', { displayName: '成员' });
    const memberSession = await loginViaApi(app, 'member1');
    const memberHeaders = bearer(memberSession.token);
    const forbidden = await app.inject({ method: 'GET', url: '/v1/admin/channels', headers: memberHeaders });
    assert.equal(forbidden.statusCode, 403);
    assert.equal(forbidden.json().error.code, 'FORBIDDEN');
    const forbiddenCreate = await app.inject({
      method: 'POST', url: '/v1/admin/channels', headers: memberHeaders,
      payload: { name: 'x', protocol: 'mock_vendor', baseUrl: 'internal://mock', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 1 },
    });
    assert.equal(forbiddenCreate.statusCode, 403);
    const anon = await app.inject({ method: 'GET', url: '/v1/admin/channels' });
    assert.equal(anon.statusCode, 401);

    // Validation failure before any write.
    const bad = await inject({ method: 'POST', url: '/v1/admin/channels', payload: { name: 'x', protocol: 'ftp', baseUrl: 'https://api.example.com', region: 'us', concurrencyLimit: 1, rateLimitPerMinute: 1 } });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'VALIDATION_FAILED');

    // Create channel with credential: 201, masked hint + status, no plaintext in body.
    const created = await inject({
      method: 'POST', url: '/v1/admin/channels',
      payload: {
        name: 'xai-direct', protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1', region: 'us',
        concurrencyLimit: 4, rateLimitPerMinute: 60, availableAccounts: ['acct-a'], dataPolicy: { retention: 'zero' },
        apiKey: SECRET, keyLabel: 'primary',
      },
    });
    assert.equal(created.statusCode, 201);
    const channel = created.json();
    assert.equal(channel.keyStatus, 'active');
    assert.equal(channel.keyMaskedHint, maskSecret(SECRET));
    assert.ok(channel.keyRef);
    assert.ok(!created.body.includes(SECRET), 'create response must not echo plaintext');
    assert.ok(!created.body.includes(SECRET.slice(0, 8) + SECRET.slice(8)), 'create response must not echo plaintext');
    assert.deepEqual(channel.availableAccounts, ['acct-a']);
    assert.deepEqual(channel.dataPolicy, { retention: 'zero' });

    // Duplicate name -> 409.
    const dup = await inject({
      method: 'POST', url: '/v1/admin/channels',
      payload: { name: 'xai-direct', protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1', region: 'us', concurrencyLimit: 1, rateLimitPerMinute: 1 },
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, 'CONFLICT');

    // Get + list + patch never expose the plaintext. In particular keys list only shows hint/status.
    const got = await inject({ method: 'GET', url: '/v1/admin/channels/' + channel.id });
    assert.equal(got.statusCode, 200);
    assert.ok(!got.body.includes(SECRET));
    const listed = await inject({ method: 'GET', url: '/v1/admin/channels' });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().channels.length, 1);
    assert.ok(!listed.body.includes(SECRET));
    const patched = await inject({ method: 'PATCH', url: '/v1/admin/channels/' + channel.id, payload: { region: 'eu', concurrencyLimit: 6 } });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().region, 'eu');
    assert.equal(patched.json().concurrencyLimit, 6);
    assert.ok(!patched.body.includes(SECRET));
    const keys1 = await inject({ method: 'GET', url: '/v1/admin/channels/' + channel.id + '/keys' });
    assert.equal(keys1.statusCode, 200);
    assert.equal(keys1.json().keys.length, 1);
    assert.equal(keys1.json().keys[0].maskedHint, maskSecret(SECRET));
    assert.ok(!keys1.body.includes(SECRET));
    assert.equal(keys1.json().keys[0].ciphertext, undefined);

    // Missing channel -> 404.
    const missing = await inject({ method: 'GET', url: '/v1/admin/channels/missing' });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'NOT_FOUND');

    // Setting a second key directly conflicts; rotation creates a new active key and audits both.
    const secondKey = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/keys', payload: { secret: 'sk-another-0000111122223333' } });
    assert.equal(secondKey.statusCode, 409);
    assert.equal(secondKey.json().error.code, 'CONFLICT');
    const rotated = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/keys/rotate', payload: { secret: ROTATED, label: 'q2', note: 'scheduled' } });
    assert.equal(rotated.statusCode, 201);
    const rotatedBody = rotated.json();
    assert.equal(rotatedBody.key.status, 'active');
    assert.equal(rotatedBody.key.maskedHint, maskSecret(ROTATED));
    assert.notEqual(rotatedBody.key.id, channel.keyRef);
    assert.equal(rotatedBody.channel.keyRef, rotatedBody.key.id);
    assert.ok(!rotated.body.includes(ROTATED));
    assert.ok(!rotated.body.includes(SECRET));
    const audit1 = await inject({ method: 'GET', url: '/v1/admin/channels/' + channel.id + '/key-audit' });
    assert.equal(audit1.statusCode, 200);
    assert.deepEqual(audit1.json().events.map((e) => e.action), ['created', 'rotated']);
    assert.equal(audit1.json().events[1].previousKeyId, channel.keyRef);
    assert.ok(!audit1.body.includes(SECRET));
    assert.ok(!audit1.body.includes(ROTATED));

    // Disable clears the active reference and audits; second disable conflicts.
    const disabled = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/keys/disable', payload: { note: 'leak suspected' } });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().key.status, 'disabled');
    assert.equal(disabled.json().channel.keyRef, null);
    assert.equal(disabled.json().channel.keyStatus, null);
    const disabledAgain = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/keys/disable' });
    assert.equal(disabledAgain.statusCode, 409);
    const audit2 = await inject({ method: 'GET', url: '/v1/admin/channels/' + channel.id + '/key-audit' });
    assert.deepEqual(audit2.json().events.map((e) => e.action), ['created', 'rotated', 'disabled']);

    // Rate cards: publish v1, publish v2; history keeps v1 readable and immutable.
    const badRate = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/rates', payload: { version: 'v1', items: [{ operation: 'video.generate', unit: 'second', unitAmount: 1.5 }] } });
    assert.equal(badRate.statusCode, 400);
    const r1 = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channel.id + '/rates',
      payload: { version: 'v1', note: 'launch', items: [{ operation: 'video.generate', unit: 'second', unitAmount: 35, minimumCharge: 50, spec: { resolution: '720p' } }] },
    });
    assert.equal(r1.statusCode, 201);
    assert.equal(r1.json().channel.rateTableVersion, 'v1');
    assert.equal(r1.json().rateVersion.items[0].unitAmount, 35);
    const r2 = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channel.id + '/rates',
      payload: { version: 'v2', note: 'hike', items: [{ operation: 'video.generate', unit: 'second', unitAmount: 40 }] },
    });
    assert.equal(r2.statusCode, 201);
    assert.equal(r2.json().rateVersion.supersedesId, r1.json().rateVersion.id);
    assert.equal(r2.json().channel.rateTableVersion, 'v2');
    const dupRate = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/rates', payload: { version: 'v2', items: [{ operation: 'video.generate', unit: 'second', unitAmount: 1 }] } });
    assert.equal(dupRate.statusCode, 409);
    const history = await inject({ method: 'GET', url: '/v1/admin/channels/' + channel.id + '/rates' });
    assert.equal(history.statusCode, 200);
    assert.deepEqual(history.json().versions.map((v) => v.version), ['v2', 'v1']);
    const v1 = await inject({ method: 'GET', url: '/v1/admin/channels/' + channel.id + '/rates/v1' });
    assert.equal(v1.statusCode, 200);
    assert.equal(v1.json().items[0].unitAmount, 35);
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/channels/' + channel.id + '/rates/v9' })).statusCode, 404);

    // Capabilities: create pending, verify trial, update status, list/filter.
    const capBad = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
      payload: { modelId: 'm', modelVersion: '1', operation: 'video.generate', region: 'us', documentationUrl: 'https://docs.x.ai', status: 'enabled' },
    });
    assert.equal(capBad.statusCode, 400);
    const cap1 = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
      payload: { modelId: 'grok-video', modelVersion: '1.0', operation: 'video.generate', region: 'us', documentationUrl: 'https://docs.x.ai', passedTests: ['first_frame'], limits: { maxSeconds: 10 } },
    });
    assert.equal(cap1.statusCode, 201);
    assert.equal(cap1.json().status, 'pending_verification');
    const capId = cap1.json().id;
    const dupCap = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
      payload: { modelId: 'grok-video', modelVersion: '1.0', operation: 'video.generate', region: 'us', documentationUrl: 'https://docs.x.ai' },
    });
    assert.equal(dupCap.statusCode, 409);
    const verifiedAt = '2026-12-28T10:00:00.000Z';
    const statusBad = await inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + capId, payload: { status: 'enabled' } });
    assert.equal(statusBad.statusCode, 400);
    assert.equal(statusBad.json().error.code, 'VALIDATION_FAILED');
    const enabled = await inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + capId, payload: { status: 'enabled', lastVerifiedAt: verifiedAt } });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().status, 'enabled');
    assert.equal(enabled.json().lastVerifiedAt, verifiedAt);
    const trial = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
      payload: { modelId: 'grok-video', modelVersion: '1.0', operation: 'video.extend', region: 'us', documentationUrl: 'https://docs.x.ai/extend', status: 'trial', lastVerifiedAt: verifiedAt, trialProjectIds: [] },
    });
    assert.equal(trial.statusCode, 201);
    const listCaps = await inject({ method: 'GET', url: '/v1/admin/capabilities?channelId=' + channel.id + '&status=enabled' });
    assert.equal(listCaps.statusCode, 200);
    assert.equal(listCaps.json().capabilities.length, 1);
    assert.equal(listCaps.json().capabilities[0].id, capId);
    const postStatus = await inject({ method: 'POST', url: '/v1/admin/capabilities/' + trial.json().id + '/status', payload: { status: 'paused' } });
    assert.equal(postStatus.statusCode, 200);
    assert.equal(postStatus.json().status, 'paused');

    // The plaintext secret never reached the database or any response.
    const raw = await ctx.db.query('SELECT ciphertext FROM channel_key');
    for (const row of raw.rows) {
      assert.ok(!String(row.ciphertext).includes(SECRET));
      assert.ok(!String(row.ciphertext).includes(ROTATED));
    }
  } finally {
    await cleanup();
  }
});

test('admin channels API: plaintext credentials never appear in request logs', async () => {
  const db = (await import('../dist/db/sqlite.js')).createSqliteDatabase(':memory:');
  await db.migrate();
  const lines = [];
  const app = (await import('../dist/app.js')).buildApp({
    logger: true, logLevel: 'info', database: db,
    logSink: { write(line) { lines.push(line); } },
  });
  try {
    const admin = await bootstrap(app);
    const headers = bearer(admin.token);
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/channels', headers,
      payload: { name: 'logged', protocol: 'mock_vendor', baseUrl: 'internal://mock', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 1, apiKey: SECRET },
    });
    assert.equal(res.statusCode, 201);
    const logText = lines.join('\n');
    assert.ok(logText.length > 0);
    assert.ok(!logText.includes(SECRET), 'logs must not contain the credential plaintext');
    assert.ok(!logText.includes(SECRET.slice(0, 12)), 'logs must not contain credential fragments');
  } finally {
    await app.close();
    await db.close();
  }
});

test('secrets: AES-256-GCM box round-trip, AAD binding and env key file generation', async () => {
  const box = createSecretBox(Buffer.alloc(32, 1));
  const token = box.encrypt('super-secret-value', 'aad-1');
  assert.ok(!token.includes('super-secret-value'));
  assert.equal(box.decrypt(token, 'aad-1'), 'super-secret-value');
  assert.throws(() => box.decrypt(token, 'aad-2'), (e) => e instanceof SecretDecryptError);
  assert.throws(() => createSecretBox(Buffer.alloc(31, 1)), /32 bytes/);
  assert.equal(maskSecret('sk-live-1234567890'), 'sk-...7890');
  assert.equal(maskSecret('short'), '****');

  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'acme-secrets-'));
  try {
    const keyFile = join(dir, 'nested', 'master.key');
    const generated = createSecretBoxFromEnv({ env: {}, keyFile });
    const encrypted = generated.encrypt('hello', 'aad');
    // The key file persists and decrypts later with the same key material.
    const raw = await readFile(keyFile, 'utf8');
    assert.match(raw, /^[0-9a-f]{64}$/);
    const again = createSecretBoxFromEnv({ env: {}, keyFile });
    assert.equal(again.decrypt(encrypted, 'aad'), 'hello');
    // 64 hex chars via ACME_SECRET_KEY wins over the key file.
    const envBox = createSecretBoxFromEnv({ env: { ACME_SECRET_KEY: raw, SECRET_KEY_FILE: keyFile }, keyFile });
    assert.equal(envBox.decrypt(encrypted, 'aad'), 'hello');
    // Malformed key never silently falls back.
    assert.throws(() => createSecretBoxFromEnv({ env: { ACME_SECRET_KEY: 'too-short' }, keyFile }), /ACME_SECRET_KEY/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
