import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import { hashPassword } from '../dist/domain/identity.js';
import { createSecretBox, SecretDecryptError, maskSecret } from '../dist/secrets.js';
import {
  createCapability,
  createChannel,
  disableChannelKey,
  getCapability,
  getChannel,
  getRateVersion,
  listCapabilities,
  listChannels,
  listChannelKeys,
  listKeyAudit,
  listRateVersions,
  publishRateVersion,
  readActiveChannelCredential,
  resolveChannelCredential,
  resolveRouteCapability,
  rotateChannelKey,
  setCapabilityStatus,
  setChannelKey,
  updateCapability,
  routeKeyFor,
  updateChannel,
} from '../dist/domain/channels.js';
import { classifyRoute } from '../dist/domain/egress.js';

const box = createSecretBox(Buffer.alloc(32, 9));

async function makeActor(db, role, id, username) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [id, username, username, hashPassword('password-123'), role, 'active', now, now]);
  return { userId: id, username, displayName: username, instanceRole: role, sessionId: 's-' + id, csrfToken: 'csrf-token-123456', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
}

function isDomain(code) {
  return (error) => error instanceof DomainError && error.code === code;
}

async function runChannelsContract(db, label, dialect) {
  await db.query("INSERT INTO project (id, name, template, budget_limit) VALUES ('cp1', '渠道项目一', 'live_drama', 100)");
  await db.query("INSERT INTO project (id, name, template, budget_limit) VALUES ('cp2', '渠道项目二', 'live_drama', 100)");
  const admin = await makeActor(db, 'admin', 'u-admin', 'chanadmin');
  const member = await makeActor(db, 'member', 'u-member', 'chanmember');

  // Only instance administrators may configure channels or credentials.
  await assert.rejects(() => createChannel(db, member, box, { name: 'nope', protocol: 'openai_compatible', baseUrl: 'https://api.example.com/v1', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 30 }), isDomain('FORBIDDEN'));

  // Create channel with a credential; response has status + mask, never plaintext.
  const secret = 'sk-live-1234567890abcdef';
  const channel = await createChannel(db, admin, box, {
    name: 'grok-direct-' + label, protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1', region: 'us', concurrencyLimit: 4, rateLimitPerMinute: 60,
    availableAccounts: ['acct-1', 'acct-2'], dataPolicy: { retentionDays: 0, trainsOnData: false }, apiKey: secret, keyLabel: 'primary',
  });
  assert.equal(channel.protocol, 'xai_video');
  assert.equal(channel.zone, 'external');
  assert.equal(channel.keyStatus, 'active');
  assert.ok(channel.keyRef);
  assert.equal(channel.keyMaskedHint, maskSecret(secret));
  assert.ok(!JSON.stringify(channel).includes(secret), label + ': channel response never contains plaintext');
  assert.deepEqual(channel.availableAccounts, ['acct-1', 'acct-2']);
  assert.deepEqual(channel.dataPolicy, { retentionDays: 0, trainsOnData: false });

  // Credential is encrypted at rest; reading back the row shows no plaintext.
  const stored = await db.query('SELECT ciphertext, masked_hint, status FROM channel_key WHERE id = ?', [channel.keyRef]);
  assert.equal(stored.rows[0].status, 'active');
  assert.ok(!String(stored.rows[0].ciphertext).includes(secret));
  assert.ok(!String(stored.rows[0].masked_hint).includes(secret));
  const active = await readActiveChannelCredential(db, channel.id, box);
  assert.equal(active.secret, secret);
  // Wrong master key cannot decrypt (AES-GCM auth fails).
  assert.throws(() => resolveChannelCredential(active.channel, active.key, stored.rows[0].ciphertext, createSecretBox(Buffer.alloc(32, 3))), (e) => e instanceof SecretDecryptError);
  // Tampered ciphertext fails auth.
  const tampered = String(stored.rows[0].ciphertext).slice(0, -2) + (String(stored.rows[0].ciphertext).endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => resolveChannelCredential(active.channel, active.key, tampered, box), (e) => e instanceof SecretDecryptError);

  // Validation: invalid protocol, plaintext-leaking local URL, invalid limits, duplicate names.
  await assert.rejects(() => createChannel(db, admin, box, { name: 'bad-proto', protocol: 'ftp', baseUrl: 'https://x.example', region: 'us', concurrencyLimit: 1, rateLimitPerMinute: 1 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createChannel(db, admin, box, { name: 'bad-url', protocol: 'mock_vendor', baseUrl: 'http://127.0.0.1:9000', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 1 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createChannel(db, admin, box, { name: 'bad-limit', protocol: 'mock_vendor', baseUrl: 'internal://mock', region: 'cn', concurrencyLimit: 0, rateLimitPerMinute: 1 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createChannel(db, admin, box, { name: 'grok-direct-' + label, protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1', region: 'us', concurrencyLimit: 4, rateLimitPerMinute: 60 }), isDomain('CONFLICT'));
  // Internal channels must be explicitly declared with internal://.
  const internal = await createChannel(db, admin, box, { name: 'local-vllm-' + label, protocol: 'internal_http', baseUrl: 'internal://vllm.local:8000', region: 'cn', zone: 'internal', concurrencyLimit: 2, rateLimitPerMinute: 30 });
  assert.equal(internal.zone, 'internal');

  // setChannelKey rejects when a key already exists; update channel fields patch selectively.
  await assert.rejects(() => setChannelKey(db, admin, box, { channelId: channel.id, secret: 'sk-other-1234567890' }), isDomain('CONFLICT'));
  const updated = await updateChannel(db, admin, channel.id, { concurrencyLimit: 8, region: 'eu' });
  assert.equal(updated.concurrencyLimit, 8);
  assert.equal(updated.region, 'eu');
  assert.equal(updated.protocol, 'xai_video');
  assert.equal(updated.keyRef, channel.keyRef);

  // Rotate: old key becomes rotated and unusable, new key decrypts, both events are audited.
  const oldRef = channel.keyRef;
  const rotatedSecret = 'sk-rotated-abcdef1234567890';
  const rotated = await rotateChannelKey(db, admin, box, { channelId: channel.id, secret: rotatedSecret, label: 'rotated', note: 'quarterly' });
  assert.notEqual(rotated.key.id, oldRef);
  assert.equal(rotated.key.status, 'active');
  assert.equal(rotated.channel.keyRef, rotated.key.id);
  assert.equal(rotated.channel.keyMaskedHint, maskSecret(rotatedSecret));
  assert.ok(!JSON.stringify(rotated).includes(rotatedSecret));
  const keys = await listChannelKeys(db, channel.id);
  assert.equal(keys.length, 2);
  const oldKey = keys.find((k) => k.id === oldRef);
  assert.equal(oldKey.status, 'rotated');
  assert.equal(keys.find((k) => k.id === rotated.key.id).status, 'active');
  // Old ciphertext is rejected for the new active key reference.
  const oldRow = await db.query('SELECT ciphertext FROM channel_key WHERE id = ?', [oldRef]);
  assert.throws(() => resolveChannelCredential(rotated.channel, oldKey, String(oldRow.rows[0].ciphertext), box), (e) => e instanceof DomainError && e.code === 'CONFLICT');
  assert.equal((await readActiveChannelCredential(db, channel.id, box)).secret, rotatedSecret);

  // Rotating again leaves at most one active key (partial unique index).
  const rotatedAgain = await rotateChannelKey(db, admin, box, { channelId: channel.id, secret: 'sk-third-0000111122223333' });
  const keys2 = await listChannelKeys(db, channel.id);
  assert.equal(keys2.filter((k) => k.status === 'active').length, 1);
  assert.equal(keys2.filter((k) => k.status === 'rotated').length, 2);
  assert.equal(keys2.find((k) => k.id === rotatedAgain.key.id).status, 'active');
  const audit = await listKeyAudit(db, channel.id);
  assert.deepEqual(audit.map((e) => e.action), ['created', 'rotated', 'rotated']);
  assert.equal(audit[0].keyId, oldRef);
  assert.equal(audit[1].previousKeyId, oldRef);
  assert.equal(audit[2].previousKeyId, rotated.key.id);
  // Audit rows are append-only at the schema level.
  await assert.rejects(() => db.query("UPDATE channel_key_audit SET note = 'x' WHERE id = ?", [audit[0].id]), /append-only/i);
  await assert.rejects(() => db.query('DELETE FROM channel_key_audit WHERE id = ?', [audit[0].id]), /append-only/i);
  // Key material cannot be mutated in place.
  await assert.rejects(() => db.query("UPDATE channel_key SET ciphertext = 'x' WHERE id = ?", [oldRef]), /immutable/i);

  // Disable: active key becomes disabled, channel reference cleared, audit appended; no more decryption.
  const disabled = await disableChannelKey(db, admin, { channelId: channel.id, note: 'compromised' });
  assert.equal(disabled.key.status, 'disabled');
  assert.equal(disabled.channel.keyRef, null);
  assert.equal(disabled.channel.keyStatus, null);
  const auditAfterDisable = await listKeyAudit(db, channel.id);
  assert.equal(auditAfterDisable.at(-1).action, 'disabled');
  await assert.rejects(() => readActiveChannelCredential(db, channel.id, box), isDomain('CONFLICT'));
  await assert.rejects(() => disableChannelKey(db, admin, { channelId: channel.id }), isDomain('CONFLICT'));
  // After disable a fresh key can be set again.
  const reKey = await setChannelKey(db, admin, box, { channelId: channel.id, secret: 'sk-relive-9999888877776666' });
  assert.equal(reKey.key.status, 'active');
  assert.equal(reKey.channel.keyRef, reKey.key.id);
  assert.equal((await readActiveChannelCredential(db, channel.id, box)).secret, 'sk-relive-9999888877776666');

  // ---- versioned rate cards ----
  const publish1 = await publishRateVersion(db, admin, channel.id, {
    version: 'v1', currency: 'cny', note: 'launch',
    items: [
      { operation: 'video.generate', unit: 'second', unitAmount: 35, minimumCharge: 50, spec: { resolution: '720p' } },
      { operation: 'video.generate', unit: 'second', variant: '1080p', unitAmount: 70, minimumCharge: 100 },
    ],
  });
  assert.equal(publish1.channel.rateTableVersion, 'v1');
  assert.equal(publish1.rateVersion.currency, 'CNY');
  assert.equal(publish1.rateVersion.items.length, 2);
  assert.equal(publish1.rateVersion.items.find((i) => i.variant === '1080p').unitAmount, 70);
  assert.equal(publish1.rateVersion.supersedesId, null);

  // Publishing another version keeps history: v1 still readable, new one supersedes v1, channel adopts v2.
  const publish2 = await publishRateVersion(db, admin, channel.id, {
    version: 'v2', note: 'price rise',
    items: [{ operation: 'video.generate', unit: 'second', unitAmount: 40 }],
  });
  assert.equal(publish2.channel.rateTableVersion, 'v2');
  assert.equal(publish2.rateVersion.supersedesId, publish1.rateVersion.id);
  const versions = await listRateVersions(db, channel.id);
  assert.deepEqual(versions.map((v) => v.version), ['v2', 'v1']);
  const v1 = await getRateVersion(db, channel.id, 'v1');
  assert.equal(v1.items.find((i) => i.variant === 'default').unitAmount, 35);
  const v2 = await getRateVersion(db, channel.id, 'v2');
  assert.equal(v2.items[0].unitAmount, 40);
  assert.equal((await getChannel(db, channel.id)).rateTableVersion, 'v2');
  // Duplicate version, bad unit, negative amount, duplicate item key are rejected.
  await assert.rejects(() => publishRateVersion(db, admin, channel.id, { version: 'v2', items: [{ operation: 'x', unit: 'second', unitAmount: 1 }] }), isDomain('CONFLICT'));
  await assert.rejects(() => publishRateVersion(db, admin, channel.id, { version: 'v3', items: [{ operation: 'x', unit: 'stone', unitAmount: 1 }] }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => publishRateVersion(db, admin, channel.id, { version: 'v3', items: [{ operation: 'x', unit: 'second', unitAmount: -1 }] }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => publishRateVersion(db, admin, channel.id, { version: 'v3', items: [{ operation: 'x', unit: 'second', unitAmount: 1 }, { operation: 'x', unit: 'second', unitAmount: 2 }] }), isDomain('VALIDATION_FAILED'));
  // Historical rate rows are immutable and cannot be deleted.
  await assert.rejects(() => db.query('UPDATE rate_version SET note = ? WHERE id = ?', ['tampered', publish1.rateVersion.id]), /immutable/i);
  await assert.rejects(() => db.query('DELETE FROM rate_version WHERE id = ?', [publish1.rateVersion.id]), /immutable/i);
  await assert.rejects(() => db.query('UPDATE rate_version_item SET unit_amount = 1 WHERE id = ?', [publish1.rateVersion.items[0].id]), /immutable/i);
  await assert.rejects(() => db.query('DELETE FROM rate_version_item WHERE id = ?', [publish1.rateVersion.items[0].id]), /immutable/i);

  // ---- route capabilities ----
  const baseCap = { modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us', documentationUrl: 'https://docs.x.ai/video' };
  // pending_verification needs no verification time.
  const pending = await createCapability(db, admin, channel.id, { ...baseCap, passedTests: [], limits: { maxSeconds: 10 } });
  assert.equal(pending.status, 'pending_verification');
  assert.equal(pending.lastVerifiedAt, null);
  assert.deepEqual(pending.limits, { maxSeconds: 10 });
  // Duplicate capability key is a conflict.
  await assert.rejects(() => createCapability(db, admin, channel.id, baseCap), isDomain('CONFLICT'));
  // trial/enabled require a verification timestamp.
  await assert.rejects(() => createCapability(db, admin, channel.id, { ...baseCap, operation: 'video.extend', status: 'trial' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createCapability(db, admin, channel.id, { ...baseCap, operation: 'video.extend', status: 'enabled' }), isDomain('VALIDATION_FAILED'));
  const verifiedAt = '2026-12-28T10:00:00.000Z';
  const trial = await createCapability(db, admin, channel.id, { ...baseCap, operation: 'video.extend', status: 'trial', lastVerifiedAt: verifiedAt, passedTests: ['first_frame'], limits: { maxSeconds: 5 }, trialProjectIds: ['cp1'] });
  assert.equal(trial.status, 'trial');
  assert.deepEqual(trial.trialProjectIds, ['cp1']);
  // Unknown trial project is rejected.
  await assert.rejects(() => createCapability(db, admin, channel.id, { ...baseCap, operation: 'video.edit', status: 'trial', lastVerifiedAt: verifiedAt, trialProjectIds: ['no-such'] }), isDomain('NOT_FOUND'));
  // Capability key fields are immutable.
  await assert.rejects(() => db.query("UPDATE route_capability SET operation = 'video.other' WHERE id = ?", [pending.id]), /immutable/i);

  // Enable the first capability and check resolution semantics.
  const enabled = await setCapabilityStatus(db, admin, pending.id, { status: 'enabled', lastVerifiedAt: verifiedAt });
  assert.equal(enabled.status, 'enabled');
  assert.equal(enabled.lastVerifiedAt, verifiedAt);
  // P1-06: an unclassified route is never usable; classifying derives its zone from the channel.
  await assert.rejects(() => resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' }), (e) => e instanceof DomainError && e.code === 'FORBIDDEN' && e.details.code === 'ROUTE_UNCLASSIFIED');
  const clsGenerate = await classifyRoute(db, admin, { routeId: routeKeyFor('grok-imagine-video', '1.0', 'video.generate'), channelId: channel.id, region: 'us' });
  assert.equal(clsGenerate.zone, 'external');
  const clsExtend = await classifyRoute(db, admin, { routeId: routeKeyFor('grok-imagine-video', '1.0', 'video.extend'), channelId: channel.id, region: 'us' });
  assert.equal(clsExtend.zone, 'external');
  const resolvedEnabled = await resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' });
  assert.equal(resolvedEnabled.capability.id, pending.id);
  assert.equal(resolvedEnabled.rateVersion.version, 'v2');
  assert.equal(resolvedEnabled.routeClassification.id, clsGenerate.id);
  assert.equal(resolvedEnabled.routeClassification.zone, 'external');
  // Trial opens only to listed projects.
  await assert.rejects(() => resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.extend', region: 'us' }), isDomain('FORBIDDEN'));
  await assert.rejects(() => resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.extend', region: 'us', projectId: 'cp2' }), (e) => e instanceof DomainError && e.code === 'FORBIDDEN' && e.details.code === 'ROUTE_TRIAL_RESTRICTED');
  const resolvedTrial = await resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.extend', region: 'us', projectId: 'cp1' });
  assert.equal(resolvedTrial.capability.id, trial.id);

  // Pause, retire, and missing routes are all denied; disabling the channel denies enabled routes.
  const paused = await setCapabilityStatus(db, admin, pending.id, { status: 'paused' });
  assert.equal(paused.status, 'paused');
  await assert.rejects(() => resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' }), (e) => e instanceof DomainError && e.code === 'FORBIDDEN' && e.details.code === 'ROUTE_NOT_ENABLED');
  await assert.rejects(() => resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'nope', region: 'us' }), isDomain('NOT_FOUND'));
  const retired = await updateCapability(db, admin, pending.id, { status: 'retired', trialProjectIds: ['cp1', 'cp2'] });
  assert.equal(retired.status, 'retired');
  assert.deepEqual(retired.trialProjectIds, ['cp1', 'cp2']);
  await setCapabilityStatus(db, admin, pending.id, { status: 'enabled' });
  await updateChannel(db, admin, channel.id, { status: 'disabled' });
  await assert.rejects(() => resolveRouteCapability(db, { channelId: channel.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' }), (e) => e instanceof DomainError && e.code === 'FORBIDDEN' && e.details.code === 'CHANNEL_DISABLED');
  // Listing/filters.
  const all = await listCapabilities(db, { channelId: channel.id });
  assert.equal(all.length, 2);
  const trialOnly = await listCapabilities(db, { status: 'trial' });
  assert.equal(trialOnly.filter((c) => c.channelId === channel.id).length, 1);
  assert.equal((await getCapability(db, trial.id)).trialProjectIds.length, 1);
  assert.equal((await listChannels(db)).some((c) => c.id === channel.id), true);

  // Key/audit DB constraints: one active key per channel is enforced by a partial unique index.
  await assert.rejects(() => db.query("INSERT INTO channel_key (id, channel_id, masked_hint, ciphertext, status) VALUES (?, ?, 'ab...cd', 'v1.x.y.z', 'active')", [randomUUID(), channel.id]), /unique/i);
}

test('sqlite: P1-05 channels, encrypted credentials, capabilities and versioned rate cards contract', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate();
    await runChannelsContract(db, 'sqlite', 'sqlite');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P1-05 channels, encrypted credentials, capabilities and versioned rate cards contract', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_channels_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runChannelsContract(db, 'postgres', 'postgres');
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
