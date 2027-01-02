import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { requireInstanceAdmin } from './identity.js';
import type { SecretBox } from '../secrets.js';
import { maskSecret } from '../secrets.js';
import { DomainError } from './errors.js';
import { getProjectPolicy } from './egress.js';
import { normalizeTextProviderBaseUrl } from '../adapters/base-url.js';

/**
 * P1-05 model catalog administration: channels, encrypted credentials, regions, route
 * capabilities and versioned rate cards.
 *
 * - A channel stores protocol, fixed base URL, region, zone, concurrency/rate limits, accounts,
 *   the active credential reference, the adopted rate-table version and data-handling policy.
 * - Credential plaintext is encrypted with AES-256-GCM before it reaches the database; admin
 *   reads only return status and masked hint. Decryption is exposed only through
 *   readActiveChannelCredential for the server-side execution path.
 * - Capability keys are (channel, modelId, version, operation, region). States: pending_verification,
 *   trial (open only to listed projects), enabled, paused, retired. Trial and enabled require a
 *   verification timestamp.
 * - Rate cards are immutable versions: publishing a new version supersedes the old one and the
 *   previous versions remain queryable. Amounts are integer minor units.
 */

export const CHANNEL_PROTOCOLS = [
  'openai_compatible',
  'anthropic_compatible',
  'xai_video',
  'runway',
  'luma',
  'gemini',
  'deepseek',
  'internal_http',
  'mock_vendor',
  'ark_video',
] as const;
export type ChannelProtocol = (typeof CHANNEL_PROTOCOLS)[number];

export const EGRESS_ZONES = ['internal', 'external'] as const;
export type EgressZone = (typeof EGRESS_ZONES)[number];

export const CHANNEL_STATUSES = ['active', 'disabled'] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

export const KEY_STATUSES = ['active', 'disabled', 'rotated'] as const;
export type KeyStatus = (typeof KEY_STATUSES)[number];

export const CAPABILITY_STATUSES = ['pending_verification', 'trial', 'enabled', 'paused', 'retired'] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

export const RATE_UNITS = ['token', 'image', 'second', 'request', 'minute'] as const;
export type RateUnit = (typeof RATE_UNITS)[number];

export interface ChannelRecord {
  id: string;
  name: string;
  protocol: ChannelProtocol;
  baseUrl: string;
  region: string;
  zone: EgressZone;
  concurrencyLimit: number;
  rateLimitPerMinute: number;
  availableAccounts: string[];
  keyRef: string | null;
  keyStatus: KeyStatus | null;
  keyMaskedHint: string | null;
  rateTableVersion: string | null;
  dataPolicy: Record<string, unknown>;
  status: ChannelStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelKeyRecord {
  id: string;
  channelId: string;
  label: string;
  maskedHint: string;
  status: KeyStatus;
  rotatedFromKeyId: string | null;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
  rotatedAt: string | null;
}

export interface KeyAuditRecord {
  id: string;
  channelId: string;
  keyId: string;
  action: 'created' | 'rotated' | 'disabled';
  actorUserId: string | null;
  previousKeyId: string | null;
  note: string;
  createdAt: string;
}

export interface RateItemInput {
  operation: string;
  unit: RateUnit;
  variant?: string;
  unitAmount: number;
  minimumCharge?: number;
  spec?: Record<string, unknown>;
}

export interface RateItemRecord {
  id: string;
  operation: string;
  unit: RateUnit;
  variant: string;
  unitAmount: number;
  minimumCharge: number;
  spec: Record<string, unknown>;
}

export interface RateVersionRecord {
  id: string;
  channelId: string;
  version: string;
  currency: string;
  note: string;
  supersedesId: string | null;
  createdAt: string;
  items: RateItemRecord[];
}

export interface CapabilityRecord {
  id: string;
  channelId: string;
  modelId: string;
  modelVersion: string;
  operation: string;
  region: string;
  status: CapabilityStatus;
  documentationUrl: string;
  lastVerifiedAt: string | null;
  passedTests: string[];
  limits: Record<string, unknown>;
  trialProjectIds: string[];
  createdAt: string;
  updatedAt: string;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function iso(value: string | Date): string;
function iso(value: string | Date | null | undefined): string | null;
function iso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
    return {};
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseJsonArray(value: unknown): unknown[] {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value : [];
}

function parseStringArray(value: unknown): string[] {
  return parseJsonArray(value).filter((item): item is string => typeof item === 'string');
}

function normalizeBaseUrl(raw: unknown, protocol?: string): string {
  if (!nonEmpty(raw)) throw new DomainError('VALIDATION_FAILED', 'baseUrl is required');
  let trimmed = raw.trim();
  if (!/^(https|http|internal):\/\/[^\s/]+/i.test(trimmed)) {
    throw new DomainError('VALIDATION_FAILED', 'baseUrl must be a fixed http(s):// or internal:// address');
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('localhost') || /^https?:\/\/(127\.|10\.|192\.168\.|0\.0\.0\.0|\[::1\])/.test(lower)) {
    throw new DomainError('VALIDATION_FAILED', 'private or local addresses must use internal:// to declare the internal zone');
  }
  if (protocol === 'openai_compatible' || protocol === 'deepseek') {
    trimmed = normalizeTextProviderBaseUrl(trimmed, protocol, { preserveInternalScheme: true });
  }
  if (trimmed.length > 2048) throw new DomainError('VALIDATION_FAILED', 'baseUrl is too long');
  return trimmed;
}

function parseProtocol(raw: unknown): ChannelProtocol {
  if (typeof raw !== 'string' || !(CHANNEL_PROTOCOLS as readonly string[]).includes(raw)) {
    throw new DomainError('VALIDATION_FAILED', 'protocol must be one of ' + CHANNEL_PROTOCOLS.join(', '));
  }
  return raw as ChannelProtocol;
}

function parseZone(raw: unknown): EgressZone {
  if (raw === 'internal' || raw === 'external') return raw;
  if (raw === undefined || raw === null) return 'external';
  throw new DomainError('VALIDATION_FAILED', 'zone must be internal or external');
}

/** A route's zone is server-side truth: internal:// must be internal, http(s):// must be external. */
function assertZoneMatchesBaseUrl(zone: EgressZone, baseUrl: string): void {
  const isInternalUrl = /^internal:\/\//i.test(baseUrl);
  if (zone === 'internal' && !isInternalUrl) {
    throw new DomainError('VALIDATION_FAILED', 'internal zone channels must use an internal:// baseUrl', { code: 'ZONE_URL_MISMATCH' });
  }
  if (zone === 'external' && isInternalUrl) {
    throw new DomainError('VALIDATION_FAILED', 'internal:// baseUrl requires zone internal', { code: 'ZONE_URL_MISMATCH' });
  }
}

function parsePositiveInt(raw: unknown, field: string): number {
  if (!isSafeInt(raw) || raw <= 0) throw new DomainError('VALIDATION_FAILED', field + ' must be a positive integer');
  return raw;
}

function normalizeSecret(raw: unknown): string {
  if (typeof raw !== 'string') throw new DomainError('VALIDATION_FAILED', 'secret is required');
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 4096) {
    throw new DomainError('VALIDATION_FAILED', 'secret must be 8-4096 characters');
  }
  return trimmed;
}

function keyAad(channelId: string, keyId: string): string {
  return 'acme:channel_key:' + channelId + ':' + keyId;
}

interface ChannelRow {
  id: string;
  name: string;
  protocol: string;
  base_url: string;
  region: string;
  zone: string;
  concurrency_limit: number | string;
  rate_limit_per_minute: number | string;
  available_accounts: unknown;
  key_ref: string | null;
  rate_table_version: string | null;
  key_status: string | null;
  key_masked_hint: string | null;
  data_policy: unknown;
  status: string;
  created_at: string | Date;
  updated_at: string | Date;
}

interface KeyRow {
  id: string;
  channel_id: string;
  label: string;
  masked_hint: string;
  ciphertext: string;
  status: string;
  rotated_from_key_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  disabled_at: string | Date | null;
  rotated_at: string | Date | null;
}

interface AuditRow {
  id: string;
  channel_id: string;
  key_id: string;
  action: string;
  actor_user_id: string | null;
  previous_key_id: string | null;
  note: string;
  created_at: string | Date;
}

interface CapabilityRow {
  id: string;
  channel_id: string;
  model_id: string;
  model_version: string;
  operation: string;
  region: string;
  status: string;
  documentation_url: string;
  last_verified_at: string | Date | null;
  passed_tests: unknown;
  limits: unknown;
  created_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

interface RateVersionRow {
  id: string;
  channel_id: string;
  version: string;
  currency: string;
  note: string;
  supersedes_id: string | null;
  created_by: string | null;
  created_at: string | Date;
}

interface RateItemRow {
  id: string;
  rate_version_id: string;
  operation: string;
  unit: string;
  variant: string;
  unit_amount: number | string;
  minimum_charge: number | string;
  spec: unknown;
}

const CHANNEL_SELECT =
  'SELECT c.*, k.status AS key_status, k.masked_hint AS key_masked_hint FROM provider_channel c LEFT JOIN channel_key k ON k.id = c.key_ref';

function mapChannel(row: ChannelRow): ChannelRecord {
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol as ChannelProtocol,
    baseUrl: row.base_url,
    region: row.region,
    zone: row.zone as EgressZone,
    concurrencyLimit: toNumber(row.concurrency_limit),
    rateLimitPerMinute: toNumber(row.rate_limit_per_minute),
    availableAccounts: parseStringArray(row.available_accounts),
    keyRef: row.key_ref,
    keyStatus: row.key_status === null || row.key_status === undefined ? null : (row.key_status as KeyStatus),
    keyMaskedHint: row.key_masked_hint ?? null,
    rateTableVersion: row.rate_table_version,
    dataPolicy: parseJsonObject(row.data_policy),
    status: row.status as ChannelStatus,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapKey(row: KeyRow): ChannelKeyRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    label: row.label,
    maskedHint: row.masked_hint,
    status: row.status as KeyStatus,
    rotatedFromKeyId: row.rotated_from_key_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    disabledAt: iso(row.disabled_at),
    rotatedAt: iso(row.rotated_at),
  };
}

function mapAudit(row: AuditRow): KeyAuditRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    keyId: row.key_id,
    action: row.action as KeyAuditRecord['action'],
    actorUserId: row.actor_user_id,
    previousKeyId: row.previous_key_id,
    note: row.note,
    createdAt: iso(row.created_at),
  };
}

function mapCapability(row: CapabilityRow, trialProjectIds: string[]): CapabilityRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    modelId: row.model_id,
    modelVersion: row.model_version,
    operation: row.operation,
    region: row.region,
    status: row.status as CapabilityStatus,
    documentationUrl: row.documentation_url,
    lastVerifiedAt: iso(row.last_verified_at),
    passedTests: parseStringArray(row.passed_tests),
    limits: parseJsonObject(row.limits),
    trialProjectIds,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapRateVersion(row: RateVersionRow, items: RateItemRow[]): RateVersionRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    version: row.version,
    currency: row.currency,
    note: row.note,
    supersedesId: row.supersedes_id,
    createdAt: iso(row.created_at),
    items: items.map((item) => ({
      id: item.id,
      operation: item.operation,
      unit: item.unit as RateUnit,
      variant: item.variant,
      unitAmount: toNumber(item.unit_amount),
      minimumCharge: toNumber(item.minimum_charge),
      spec: parseJsonObject(item.spec),
    })),
  };
}

function adminAction(actor: Actor): Actor {
  requireInstanceAdmin(actor);
  return actor;
}

async function readChannelRow(db: DbExecutor, channelId: string): Promise<ChannelRow> {
  const found = await db.query<ChannelRow>(CHANNEL_SELECT + ' WHERE c.id = ?', [channelId]);
  const row = found.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'channel not found', { channelId });
  return row;
}

async function readKeyRow(db: DbExecutor, keyId: string): Promise<KeyRow> {
  const found = await db.query<KeyRow>('SELECT * FROM channel_key WHERE id = ?', [keyId]);
  const row = found.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'channel key not found', { keyId });
  return row;
}

let lastKeyAuditTimestampMs = 0;

/** Strictly increasing ISO timestamp so same-millisecond audit entries never reorder behind random UUIDs. */
function nextKeyAuditIso(now: Date): string {
  const ms = Math.max(now.getTime(), lastKeyAuditTimestampMs + 1);
  lastKeyAuditTimestampMs = ms;
  return new Date(ms).toISOString();
}

async function appendKeyAudit(
  tx: DbExecutor,
  input: { channelId: string; keyId: string; action: KeyAuditRecord['action']; actor: Actor; previousKeyId?: string | null; note?: string; now: Date },
): Promise<void> {
  await tx.query(
    'INSERT INTO channel_key_audit (id, channel_id, key_id, action, actor_user_id, previous_key_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      randomUUID(),
      input.channelId,
      input.keyId,
      input.action,
      input.actor.userId,
      input.previousKeyId ?? null,
      (input.note ?? '').slice(0, 500),
      nextKeyAuditIso(input.now),
    ],
  );
}

async function insertKey(
  tx: DbExecutor,
  input: { channelId: string; secret: string; label: string; actor: Actor; box: SecretBox; now: Date; rotatedFromKeyId?: string | null; action: 'created' | 'rotated'; note?: string },
): Promise<ChannelKeyRecord> {
  const keyId = randomUUID();
  const nowIso = input.now.toISOString();
  const maskedHint = maskSecret(input.secret);
  const ciphertext = input.box.encrypt(input.secret, keyAad(input.channelId, keyId));
  await tx.query(
    'INSERT INTO channel_key (id, channel_id, label, masked_hint, ciphertext, status, rotated_from_key_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [keyId, input.channelId, input.label.slice(0, 120), maskedHint, ciphertext, 'active', input.rotatedFromKeyId ?? null, input.actor.userId, nowIso, nowIso],
  );
  await appendKeyAudit(tx, {
    channelId: input.channelId,
    keyId,
    action: input.action,
    actor: input.actor,
    previousKeyId: input.rotatedFromKeyId ?? null,
    now: input.now,
    ...(input.note === undefined ? {} : { note: input.note }),
  });
  return mapKey(await readKeyRow(tx, keyId));
}

export interface CreateChannelInput {
  name: string;
  protocol: string;
  baseUrl: string;
  region: string;
  zone?: string;
  concurrencyLimit: number;
  rateLimitPerMinute: number;
  availableAccounts?: string[];
  dataPolicy?: Record<string, unknown>;
  apiKey?: string;
  keyLabel?: string;
}

export interface UpdateChannelInput {
  name?: string;
  protocol?: string;
  baseUrl?: string;
  region?: string;
  zone?: string;
  concurrencyLimit?: number;
  rateLimitPerMinute?: number;
  availableAccounts?: string[];
  dataPolicy?: Record<string, unknown>;
  status?: string;
}

export async function createChannel(
  db: Database,
  actor: Actor,
  box: SecretBox,
  input: CreateChannelInput,
  now: Date = new Date(),
): Promise<ChannelRecord> {
  const admin = adminAction(actor);
  if (!nonEmpty(input.name) || input.name.trim().length > 120) throw new DomainError('VALIDATION_FAILED', 'name is required (max 120 chars)');
  if (!nonEmpty(input.region) || input.region.trim().length > 64) throw new DomainError('VALIDATION_FAILED', 'region is required (max 64 chars)');
  const protocol = parseProtocol(input.protocol);
  const baseUrl = normalizeBaseUrl(input.baseUrl, protocol);
  // An omitted zone is inferred from the fixed address: internal:// is internal, http(s):// is external.
  const zone = input.zone === undefined ? (/^internal:\/\//i.test(baseUrl) ? 'internal' : 'external') : parseZone(input.zone);
  assertZoneMatchesBaseUrl(zone, baseUrl);
  const concurrencyLimit = parsePositiveInt(input.concurrencyLimit, 'concurrencyLimit');
  const rateLimitPerMinute = parsePositiveInt(input.rateLimitPerMinute, 'rateLimitPerMinute');
  const availableAccounts = Array.isArray(input.availableAccounts)
    ? input.availableAccounts.map((item) => { if (!nonEmpty(item)) throw new DomainError('VALIDATION_FAILED', 'availableAccounts must contain non-empty strings'); return item.trim(); })
    : [];
  const dataPolicy = input.dataPolicy ?? {};
  if (typeof dataPolicy !== 'object' || dataPolicy === null || Array.isArray(dataPolicy)) {
    throw new DomainError('VALIDATION_FAILED', 'dataPolicy must be a JSON object');
  }
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const dup = await tx.query<{ id: string }>('SELECT id FROM provider_channel WHERE name = ?', [input.name.trim()]);
    if (dup.rows.length > 0) throw new DomainError('CONFLICT', 'channel name already exists', { code: 'CHANNEL_NAME_TAKEN' });
    const channelId = randomUUID();
    await tx.query(
      'INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute, available_accounts, data_policy, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [channelId, input.name.trim(), protocol, baseUrl, input.region.trim(), zone, concurrencyLimit, rateLimitPerMinute, JSON.stringify(availableAccounts), JSON.stringify(dataPolicy), 'active', admin.userId, nowIso, nowIso],
    );
    if (input.apiKey !== undefined) {
      const secret = normalizeSecret(input.apiKey);
      const key = await insertKey(tx, { channelId, secret, label: input.keyLabel ?? 'primary', actor: admin, box, now, action: 'created' });
      await tx.query('UPDATE provider_channel SET key_ref = ? WHERE id = ?', [key.id, channelId]);
    }
    return mapChannel(await readChannelRow(tx, channelId));
  });
}

export async function listChannels(db: Database): Promise<ChannelRecord[]> {
  const rows = await db.query<ChannelRow>(CHANNEL_SELECT + ' ORDER BY c.created_at ASC, c.id ASC');
  return rows.rows.map(mapChannel);
}

export async function getChannel(db: DbExecutor, channelId: string): Promise<ChannelRecord> {
  return mapChannel(await readChannelRow(db, channelId));
}

export async function updateChannel(
  db: Database,
  actor: Actor,
  channelId: string,
  input: UpdateChannelInput,
  now: Date = new Date(),
): Promise<ChannelRecord> {
  adminAction(actor);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const current = await readChannelRow(tx, channelId);
    const next = {
      name: input.name === undefined ? current.name : input.name.trim(),
      protocol: input.protocol === undefined ? current.protocol : parseProtocol(input.protocol),
      baseUrl: input.baseUrl === undefined
        ? ((current.protocol === 'openai_compatible' || current.protocol === 'deepseek') ? normalizeBaseUrl(current.base_url, current.protocol) : current.base_url)
        : normalizeBaseUrl(input.baseUrl, input.protocol === undefined ? current.protocol : parseProtocol(input.protocol)),
      region: input.region === undefined ? current.region : input.region.trim(),
      zone: input.zone === undefined ? (current.zone as EgressZone) : parseZone(input.zone),
      concurrencyLimit: input.concurrencyLimit === undefined ? toNumber(current.concurrency_limit) : parsePositiveInt(input.concurrencyLimit, 'concurrencyLimit'),
      rateLimitPerMinute: input.rateLimitPerMinute === undefined ? toNumber(current.rate_limit_per_minute) : parsePositiveInt(input.rateLimitPerMinute, 'rateLimitPerMinute'),
      availableAccounts: input.availableAccounts === undefined ? parseStringArray(current.available_accounts) : input.availableAccounts,
      dataPolicy: input.dataPolicy === undefined ? parseJsonObject(current.data_policy) : input.dataPolicy,
      status: input.status === undefined ? current.status : input.status,
    };
    if (next.name.length === 0 || next.name.length > 120) throw new DomainError('VALIDATION_FAILED', 'name is required (max 120 chars)');
    if (next.region.length === 0 || next.region.length > 64) throw new DomainError('VALIDATION_FAILED', 'region is required (max 64 chars)');
    if (next.status !== 'active' && next.status !== 'disabled') throw new DomainError('VALIDATION_FAILED', 'status must be active or disabled');
    if (typeof next.dataPolicy !== 'object' || next.dataPolicy === null || Array.isArray(next.dataPolicy)) {
      throw new DomainError('VALIDATION_FAILED', 'dataPolicy must be a JSON object');
    }
    assertZoneMatchesBaseUrl(next.zone, next.baseUrl);
    if (next.zone !== current.zone || next.region !== current.region) {
      const classified = await tx.query<{ id: string }>('SELECT id FROM route_classification WHERE channel_id = ? LIMIT 1', [channelId]);
      if (classified.rows.length > 0) {
        throw new DomainError('CONFLICT', 'channel zone or region is frozen because routes are classified from it', {
          code: 'CHANNEL_CLASSIFIED', channelId,
        });
      }
    }
    if (next.name !== current.name) {
      const dup = await tx.query<{ id: string }>('SELECT id FROM provider_channel WHERE name = ? AND id <> ?', [next.name, channelId]);
      if (dup.rows.length > 0) throw new DomainError('CONFLICT', 'channel name already exists', { code: 'CHANNEL_NAME_TAKEN' });
    }
    await tx.query(
      'UPDATE provider_channel SET name = ?, protocol = ?, base_url = ?, region = ?, zone = ?, concurrency_limit = ?, rate_limit_per_minute = ?, available_accounts = ?, data_policy = ?, status = ?, updated_at = ? WHERE id = ?',
      [next.name, next.protocol, next.baseUrl, next.region, next.zone, next.concurrencyLimit, next.rateLimitPerMinute, JSON.stringify(next.availableAccounts), JSON.stringify(next.dataPolicy), next.status, nowIso, channelId],
    );
    return mapChannel(await readChannelRow(tx, channelId));
  });
}

/** Stores the initial credential for a channel. Admin only; the response never includes the secret. */
export async function setChannelKey(
  db: Database,
  actor: Actor,
  box: SecretBox,
  input: { channelId: string; secret: string; label?: string },
  now: Date = new Date(),
): Promise<{ key: ChannelKeyRecord; channel: ChannelRecord }> {
  const admin = adminAction(actor);
  const secret = normalizeSecret(input.secret);
  return db.transaction(async (tx) => {
    const channel = await readChannelRow(tx, input.channelId);
    if (channel.key_ref !== null) {
      throw new DomainError('CONFLICT', 'channel already has an active key; use rotate', { code: 'KEY_ALREADY_SET', keyRef: channel.key_ref });
    }
    const key = await insertKey(tx, { channelId: input.channelId, secret, label: input.label ?? 'primary', actor: admin, box, now, action: 'created' });
    await tx.query('UPDATE provider_channel SET key_ref = ?, updated_at = ? WHERE id = ?', [key.id, now.toISOString(), input.channelId]);
    return { key, channel: mapChannel(await readChannelRow(tx, input.channelId)) };
  });
}

/** Rotates the active credential: old key becomes rotated, a new encrypted key becomes active. */
export async function rotateChannelKey(
  db: Database,
  actor: Actor,
  box: SecretBox,
  input: { channelId: string; secret: string; label?: string; note?: string },
  now: Date = new Date(),
): Promise<{ key: ChannelKeyRecord; channel: ChannelRecord }> {
  const admin = adminAction(actor);
  const secret = normalizeSecret(input.secret);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const channel = await readChannelRow(tx, input.channelId);
    const previousId = channel.key_ref;
    if (previousId !== null) {
      const prev = await readKeyRow(tx, previousId);
      if (prev.status === 'active') {
        // Retire the old key first so the one-active-key partial index allows the successor.
        await tx.query("UPDATE channel_key SET status = 'rotated', rotated_at = ?, updated_at = ? WHERE id = ?", [nowIso, nowIso, previousId]);
      }
    }
    const next = await insertKey(tx, {
      channelId: input.channelId, secret, label: input.label ?? 'rotated', actor: admin, box, now,
      rotatedFromKeyId: previousId, action: previousId === null ? 'created' : 'rotated',
      ...(input.note === undefined ? {} : { note: input.note }),
    });
    await tx.query('UPDATE provider_channel SET key_ref = ?, updated_at = ? WHERE id = ?', [next.id, nowIso, input.channelId]);
    return { key: next, channel: mapChannel(await readChannelRow(tx, input.channelId)) };
  });
}

/** Copies the active credential of another channel onto a channel that has no active key (plaintext stays in memory). */
export async function copyChannelKey(
  db: Database,
  actor: Actor,
  box: SecretBox,
  input: { targetChannelId: string; sourceChannelId: string; label?: string },
  now: Date = new Date(),
): Promise<{ key: ChannelKeyRecord; channel: ChannelRecord }> {
  if (input.targetChannelId === input.sourceChannelId) {
    throw new DomainError('VALIDATION_FAILED', 'source and target channel must differ');
  }
  const cred = await readActiveChannelCredential(db, input.sourceChannelId, box);
  const target = await getChannel(db, input.targetChannelId);
  if (target.keyRef) {
    return rotateChannelKey(db, actor, box, {
      channelId: input.targetChannelId,
      secret: cred.secret,
      label: input.label ?? 'copied',
      note: 'copy from channel',
    }, now);
  }
  return setChannelKey(db, actor, box, {
    channelId: input.targetChannelId,
    secret: cred.secret,
    label: input.label ?? 'copied',
  }, now);
}

/** Disables the active credential and clears the channel reference; audited. */
export async function disableChannelKey(
  db: Database,
  actor: Actor,
  input: { channelId: string; note?: string },
  now: Date = new Date(),
): Promise<{ key: ChannelKeyRecord; channel: ChannelRecord }> {
  const admin = adminAction(actor);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const channel = await readChannelRow(tx, input.channelId);
    if (channel.key_ref === null) {
      throw new DomainError('CONFLICT', 'channel has no active key to disable', { code: 'NO_ACTIVE_KEY' });
    }
    const current = await readKeyRow(tx, channel.key_ref);
    if (current.status !== 'active') {
      throw new DomainError('CONFLICT', 'channel key is not active', { code: 'KEY_NOT_ACTIVE', status: current.status });
    }
    await tx.query("UPDATE channel_key SET status = 'disabled', disabled_at = ?, updated_at = ? WHERE id = ?", [nowIso, nowIso, current.id]);
    await appendKeyAudit(tx, { channelId: input.channelId, keyId: current.id, action: 'disabled', actor: admin, now, ...(input.note === undefined ? {} : { note: input.note }) });
    await tx.query('UPDATE provider_channel SET key_ref = NULL, updated_at = ? WHERE id = ?', [nowIso, input.channelId]);
    return { key: mapKey(await readKeyRow(tx, current.id)), channel: mapChannel(await readChannelRow(tx, input.channelId)) };
  });
}

export async function listChannelKeys(db: DbExecutor, channelId: string): Promise<ChannelKeyRecord[]> {
  await readChannelRow(db, channelId);
  const rows = await db.query<KeyRow>('SELECT * FROM channel_key WHERE channel_id = ? ORDER BY created_at ASC, id ASC', [channelId]);
  return rows.rows.map(mapKey);
}

export async function listKeyAudit(db: DbExecutor, channelId: string): Promise<KeyAuditRecord[]> {
  await readChannelRow(db, channelId);
  const rows = await db.query<AuditRow>('SELECT * FROM channel_key_audit WHERE channel_id = ? ORDER BY created_at ASC, id ASC', [channelId]);
  return rows.rows.map(mapAudit);
}

/** Execution-path credential check: active key that matches the channel reference, then decrypt. */
export function resolveChannelCredential(
  channel: ChannelRecord,
  key: ChannelKeyRecord,
  ciphertext: string,
  box: SecretBox,
): string {
  if (key.status !== 'active') {
    throw new DomainError('CONFLICT', 'channel key is not active', { code: 'KEY_NOT_ACTIVE', status: key.status });
  }
  if (channel.keyRef !== key.id) {
    throw new DomainError('CONFLICT', 'key does not match the channel active reference', { code: 'KEY_NOT_ACTIVE' });
  }
  return box.decrypt(ciphertext, keyAad(channel.id, key.id));
}

/** Loads and decrypts the active credential for a channel. Server execution code only. */
export async function readActiveChannelCredential(
  db: DbExecutor,
  channelId: string,
  box: SecretBox,
): Promise<{ channel: ChannelRecord; key: ChannelKeyRecord; secret: string }> {
  const channel = mapChannel(await readChannelRow(db, channelId));
  if (channel.keyRef === null) throw new DomainError('CONFLICT', 'channel has no active key', { code: 'NO_ACTIVE_KEY' });
  const row = await readKeyRow(db, channel.keyRef);
  const key = mapKey(row);
  return { channel, key, secret: resolveChannelCredential(channel, key, row.ciphertext, box) };
}

export interface PublishRateInput {
  version: string;
  currency?: string;
  note?: string;
  items: RateItemInput[];
}

export async function publishRateVersion(
  db: Database,
  actor: Actor,
  channelId: string,
  input: PublishRateInput,
  now: Date = new Date(),
): Promise<{ rateVersion: RateVersionRecord; channel: ChannelRecord }> {
  const admin = adminAction(actor);
  if (!nonEmpty(input.version) || input.version.trim().length > 64) throw new DomainError('VALIDATION_FAILED', 'version is required (max 64 chars)');
  const currency = (input.currency ?? 'CNY').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new DomainError('VALIDATION_FAILED', 'currency must be a 3-letter code');
  if (!Array.isArray(input.items) || input.items.length === 0) throw new DomainError('VALIDATION_FAILED', 'items must contain at least one rate');
  const items = input.items.map((item, index) => {
    if (!nonEmpty(item.operation)) throw new DomainError('VALIDATION_FAILED', 'items[' + index + '].operation is required');
    if (!(RATE_UNITS as readonly string[]).includes(item.unit)) {
      throw new DomainError('VALIDATION_FAILED', 'items[' + index + '].unit must be one of ' + RATE_UNITS.join(', '));
    }
    if (!isSafeInt(item.unitAmount) || item.unitAmount < 0) throw new DomainError('VALIDATION_FAILED', 'items[' + index + '].unitAmount must be a non-negative integer');
    const minimumCharge = item.minimumCharge ?? 0;
    if (!isSafeInt(minimumCharge) || minimumCharge < 0) throw new DomainError('VALIDATION_FAILED', 'items[' + index + '].minimumCharge must be a non-negative integer');
    const variant = item.variant === undefined ? 'default' : item.variant.trim();
    if (variant.length === 0) throw new DomainError('VALIDATION_FAILED', 'items[' + index + '].variant must be non-empty');
    const spec = item.spec ?? {};
    if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) throw new DomainError('VALIDATION_FAILED', 'items[' + index + '].spec must be a JSON object');
    return { operation: item.operation.trim(), unit: item.unit, variant, unitAmount: item.unitAmount, minimumCharge, spec };
  });
  const seen = new Set<string>();
  for (const item of items) {
    const key = item.operation + '|' + item.unit + '|' + item.variant;
    if (seen.has(key)) throw new DomainError('VALIDATION_FAILED', 'duplicate rate item ' + key);
    seen.add(key);
  }
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    await readChannelRow(tx, channelId);
    const dup = await tx.query<{ id: string }>('SELECT id FROM rate_version WHERE channel_id = ? AND version = ?', [channelId, input.version.trim()]);
    if (dup.rows.length > 0) throw new DomainError('CONFLICT', 'rate version already exists for this channel', { code: 'RATE_VERSION_EXISTS', version: input.version.trim() });
    const previous = await tx.query<RateVersionRow>('SELECT * FROM rate_version WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', [channelId]);
    const currentId = previous.rows[0]?.id ?? null;
    const rateVersionId = randomUUID();
    await tx.query(
      'INSERT INTO rate_version (id, channel_id, version, currency, note, supersedes_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [rateVersionId, channelId, input.version.trim(), currency, (input.note ?? '').slice(0, 500), currentId, admin.userId, nowIso],
    );
    for (const item of items) {
      await tx.query(
        'INSERT INTO rate_version_item (id, rate_version_id, operation, unit, variant, unit_amount, minimum_charge, spec) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [randomUUID(), rateVersionId, item.operation, item.unit, item.variant, item.unitAmount, item.minimumCharge, JSON.stringify(item.spec)],
      );
    }
    await tx.query('UPDATE provider_channel SET rate_table_version = ?, updated_at = ? WHERE id = ?', [input.version.trim(), nowIso, channelId]);
    const rateRow = await tx.query<RateVersionRow>('SELECT * FROM rate_version WHERE id = ?', [rateVersionId]);
    const itemRows = await tx.query<RateItemRow>('SELECT * FROM rate_version_item WHERE rate_version_id = ? ORDER BY operation ASC, unit ASC, variant ASC', [rateVersionId]);
    return {
      rateVersion: mapRateVersion(rateRow.rows[0]!, itemRows.rows),
      channel: mapChannel(await readChannelRow(tx, channelId)),
    };
  });
}

export async function listRateVersions(db: DbExecutor, channelId: string): Promise<RateVersionRecord[]> {
  await readChannelRow(db, channelId);
  const versions = await db.query<RateVersionRow>('SELECT * FROM rate_version WHERE channel_id = ?', [channelId]);
  // newest first by the recorded supersede chain, not by timestamp: two versions published in the
  // same millisecond still have a defined order, and a second publish is never a tie.
  const byId = new Map(versions.rows.map((row) => [row.id, row]));
  const positionOf = (row: RateVersionRow): number => {
    let depth = 0;
    let cursor: RateVersionRow | undefined = row;
    const seen = new Set<string>();
    while (cursor !== undefined && cursor.supersedes_id !== null && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      depth += 1;
      cursor = byId.get(cursor.supersedes_id);
    }
    return depth;
  };
  const ordered = [...versions.rows].sort((a, b) => positionOf(b) - positionOf(a) || a.version.localeCompare(b.version));
  const out: RateVersionRecord[] = [];
  for (const row of ordered) {
    const items = await db.query<RateItemRow>('SELECT * FROM rate_version_item WHERE rate_version_id = ? ORDER BY operation ASC, unit ASC, variant ASC', [row.id]);
    out.push(mapRateVersion(row, items.rows));
  }
  return out;
}

export async function getRateVersion(db: DbExecutor, channelId: string, version: string): Promise<RateVersionRecord> {
  await readChannelRow(db, channelId);
  const found = await db.query<RateVersionRow>('SELECT * FROM rate_version WHERE channel_id = ? AND version = ?', [channelId, version]);
  const row = found.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'rate version not found', { channelId, version });
  const items = await db.query<RateItemRow>('SELECT * FROM rate_version_item WHERE rate_version_id = ? ORDER BY operation ASC, unit ASC, variant ASC', [row.id]);
  return mapRateVersion(row, items.rows);
}

export interface CreateCapabilityInput {
  modelId: string;
  modelVersion: string;
  operation: string;
  region: string;
  status?: string;
  documentationUrl: string;
  lastVerifiedAt?: string | null;
  passedTests?: string[];
  limits?: Record<string, unknown>;
  trialProjectIds?: string[];
}

function parseCapabilityStatus(raw: unknown): CapabilityStatus {
  if (typeof raw !== 'string' || !(CAPABILITY_STATUSES as readonly string[]).includes(raw)) {
    throw new DomainError('VALIDATION_FAILED', 'status must be one of ' + CAPABILITY_STATUSES.join(', '));
  }
  return raw as CapabilityStatus;
}

function normalizeTimestamp(raw: unknown, field: string): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) throw new DomainError('VALIDATION_FAILED', field + ' must be an ISO-8601 timestamp or null');
  return new Date(raw).toISOString();
}

async function loadTrialProjectIds(db: DbExecutor, capabilityId: string): Promise<string[]> {
  const rows = await db.query<{ project_id: string }>('SELECT project_id FROM route_capability_trial_project WHERE capability_id = ? ORDER BY project_id ASC', [capabilityId]);
  return rows.rows.map((row) => row.project_id);
}

async function readCapabilityRow(db: DbExecutor, capabilityId: string): Promise<CapabilityRow> {
  const found = await db.query<CapabilityRow>('SELECT * FROM route_capability WHERE id = ?', [capabilityId]);
  const row = found.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'route capability not found', { capabilityId });
  return row;
}

async function replaceTrialProjects(tx: DbExecutor, capabilityId: string, projectIds: string[], actor: Actor, now: Date): Promise<string[]> {
  const unique = [...new Set(projectIds)];
  for (const projectId of unique) {
    const found = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [projectId]);
    if (found.rows.length === 0) throw new DomainError('NOT_FOUND', 'trial project not found', { projectId });
  }
  await tx.query('DELETE FROM route_capability_trial_project WHERE capability_id = ?', [capabilityId]);
  const nowIso = now.toISOString();
  for (const projectId of unique) {
    await tx.query('INSERT INTO route_capability_trial_project (capability_id, project_id, granted_by, granted_at) VALUES (?, ?, ?, ?)', [capabilityId, projectId, actor.userId, nowIso]);
  }
  return unique.sort();
}

export async function createCapability(
  db: Database,
  actor: Actor,
  channelId: string,
  input: CreateCapabilityInput,
  now: Date = new Date(),
): Promise<CapabilityRecord> {
  const admin = adminAction(actor);
  if (!nonEmpty(input.modelId) || input.modelId.trim().length > 120) throw new DomainError('VALIDATION_FAILED', 'modelId is required');
  if (!nonEmpty(input.modelVersion) || input.modelVersion.trim().length > 120) throw new DomainError('VALIDATION_FAILED', 'modelVersion is required');
  if (!nonEmpty(input.operation) || input.operation.trim().length > 120) throw new DomainError('VALIDATION_FAILED', 'operation is required');
  if (!nonEmpty(input.region) || input.region.trim().length > 64) throw new DomainError('VALIDATION_FAILED', 'region is required');
  if (!nonEmpty(input.documentationUrl) || input.documentationUrl.trim().length > 2048) throw new DomainError('VALIDATION_FAILED', 'documentationUrl is required');
  const status = input.status === undefined ? 'pending_verification' : parseCapabilityStatus(input.status);
  const lastVerifiedAt = normalizeTimestamp(input.lastVerifiedAt ?? null, 'lastVerifiedAt');
  if ((status === 'trial' || status === 'enabled') && lastVerifiedAt === null) {
    throw new DomainError('VALIDATION_FAILED', 'lastVerifiedAt is required for trial and enabled capabilities', { code: 'VERIFICATION_REQUIRED' });
  }
  const trialProjectIds = input.trialProjectIds ?? [];
  if (!Array.isArray(trialProjectIds)) throw new DomainError('VALIDATION_FAILED', 'trialProjectIds must be an array');
  const passedTests = input.passedTests ?? [];
  if (!Array.isArray(passedTests) || passedTests.some((item) => !nonEmpty(item))) throw new DomainError('VALIDATION_FAILED', 'passedTests must be an array of non-empty strings');
  const limits = input.limits ?? {};
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) throw new DomainError('VALIDATION_FAILED', 'limits must be a JSON object');
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    await readChannelRow(tx, channelId);
    const dup = await tx.query<{ id: string }>(
      'SELECT id FROM route_capability WHERE channel_id = ? AND model_id = ? AND model_version = ? AND operation = ? AND region = ?',
      [channelId, input.modelId.trim(), input.modelVersion.trim(), input.operation.trim(), input.region.trim()],
    );
    if (dup.rows.length > 0) throw new DomainError('CONFLICT', 'capability already exists', { code: 'CAPABILITY_EXISTS' });
    const capabilityId = randomUUID();
    await tx.query(
      'INSERT INTO route_capability (id, channel_id, model_id, model_version, operation, region, status, documentation_url, last_verified_at, passed_tests, limits, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [capabilityId, channelId, input.modelId.trim(), input.modelVersion.trim(), input.operation.trim(), input.region.trim(), status, input.documentationUrl.trim(), lastVerifiedAt, JSON.stringify(passedTests.map((item) => item.trim())), JSON.stringify(limits), admin.userId, nowIso, nowIso],
    );
    const trials = await replaceTrialProjects(tx, capabilityId, trialProjectIds, admin, now);
    return mapCapability(await readCapabilityRow(tx, capabilityId), trials);
  });
}

export interface UpdateCapabilityInput {
  status?: string;
  documentationUrl?: string;
  lastVerifiedAt?: string | null;
  passedTests?: string[];
  limits?: Record<string, unknown>;
  trialProjectIds?: string[];
}

export async function updateCapability(
  db: Database,
  actor: Actor,
  capabilityId: string,
  input: UpdateCapabilityInput,
  now: Date = new Date(),
): Promise<CapabilityRecord> {
  const admin = adminAction(actor);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const current = await readCapabilityRow(tx, capabilityId);
    const status = input.status === undefined ? current.status : parseCapabilityStatus(input.status);
    const lastVerifiedAt = input.lastVerifiedAt === undefined ? iso(current.last_verified_at) : normalizeTimestamp(input.lastVerifiedAt, 'lastVerifiedAt');
    if ((status === 'trial' || status === 'enabled') && lastVerifiedAt === null) {
      throw new DomainError('VALIDATION_FAILED', 'lastVerifiedAt is required for trial and enabled capabilities', { code: 'VERIFICATION_REQUIRED' });
    }
    const documentationUrl = input.documentationUrl === undefined ? current.documentation_url : input.documentationUrl.trim();
    if (documentationUrl.length === 0 || documentationUrl.length > 2048) throw new DomainError('VALIDATION_FAILED', 'documentationUrl is required');
    const passedTests = input.passedTests === undefined ? parseStringArray(current.passed_tests) : input.passedTests;
    if (!Array.isArray(passedTests) || passedTests.some((item) => !nonEmpty(item))) throw new DomainError('VALIDATION_FAILED', 'passedTests must be an array of non-empty strings');
    const limits = input.limits === undefined ? parseJsonObject(current.limits) : input.limits;
    if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) throw new DomainError('VALIDATION_FAILED', 'limits must be a JSON object');
    let trials = await loadTrialProjectIds(tx, capabilityId);
    if (input.trialProjectIds !== undefined) {
      if (!Array.isArray(input.trialProjectIds)) throw new DomainError('VALIDATION_FAILED', 'trialProjectIds must be an array');
      trials = await replaceTrialProjects(tx, capabilityId, input.trialProjectIds, admin, now);
    }
    await tx.query(
      'UPDATE route_capability SET status = ?, documentation_url = ?, last_verified_at = ?, passed_tests = ?, limits = ?, updated_at = ? WHERE id = ?',
      [status, documentationUrl, lastVerifiedAt, JSON.stringify(passedTests.map((item) => item.trim())), JSON.stringify(limits), nowIso, capabilityId],
    );
    return mapCapability(await readCapabilityRow(tx, capabilityId), trials);
  });
}

export interface ModelContextLimitsPatch {
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  autoCompactThreshold?: number | null;
  autoCompactEnabled?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  applySmartDefaults?: boolean;
}

/** Validates and merges model context/compaction fields into capability.limits without dropping other keys. */
export async function updateCapabilityModelContext(
  db: Database,
  actor: Actor,
  capabilityId: string,
  input: ModelContextLimitsPatch,
): Promise<{ capability: CapabilityRecord; meta: Record<string, unknown> }> {
  const { buildSmartLimitsPatch, resolveModelMetadata, lookupModelMetadataFromCatalog } = await import('./model-metadata.js');
  const current = await getCapability(db, capabilityId);
  let limits: Record<string, unknown> = { ...current.limits };
  let meta: Record<string, unknown> = {};
  if (input.applySmartDefaults === true) {
    const smart = await buildSmartLimitsPatch(db, current.modelId, limits);
    limits = smart.limits;
    meta = smart.meta as unknown as Record<string, unknown>;
  } else {
    meta = await lookupModelMetadataFromCatalog(db, current.modelId) as unknown as Record<string, unknown>;
  }
  if (input.contextWindow !== undefined) {
    if (input.contextWindow === null || input.contextWindow === 0) delete limits.contextWindow;
    else if (typeof input.contextWindow === 'number' && Number.isSafeInteger(input.contextWindow) && input.contextWindow >= 1024 && input.contextWindow <= 10000000) limits.contextWindow = input.contextWindow;
    else throw new DomainError('VALIDATION_FAILED', 'contextWindow must be an integer between 1024 and 10000000 (or 0/null to follow model metadata)');
  }
  if (input.maxOutputTokens !== undefined) {
    if (input.maxOutputTokens === null || input.maxOutputTokens === 0) delete limits.maxOutputTokens;
    else if (typeof input.maxOutputTokens === 'number' && Number.isSafeInteger(input.maxOutputTokens) && input.maxOutputTokens >= 256 && input.maxOutputTokens <= 2000000) limits.maxOutputTokens = input.maxOutputTokens;
    else throw new DomainError('VALIDATION_FAILED', 'maxOutputTokens must be an integer between 256 and 2000000 (or 0/null for metadata default)');
  }
  if (input.autoCompactThreshold !== undefined) {
    if (input.autoCompactThreshold === null) delete limits.autoCompactThreshold;
    else if (typeof input.autoCompactThreshold === 'number' && Number.isFinite(input.autoCompactThreshold) && input.autoCompactThreshold >= 0.1 && input.autoCompactThreshold <= 0.95) limits.autoCompactThreshold = input.autoCompactThreshold;
    else throw new DomainError('VALIDATION_FAILED', 'autoCompactThreshold must be between 0.1 and 0.95');
  }
  if (input.autoCompactEnabled !== undefined) {
    if (typeof input.autoCompactEnabled !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'autoCompactEnabled must be a boolean');
    limits.autoCompactEnabled = input.autoCompactEnabled;
  }
  if (input.supportsVision !== undefined) {
    if (typeof input.supportsVision !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'supportsVision must be a boolean');
    limits.supportsVision = input.supportsVision;
  }
  if (input.supportsReasoning !== undefined) {
    if (typeof input.supportsReasoning !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'supportsReasoning must be a boolean');
    limits.supportsReasoning = input.supportsReasoning;
  }
  limits.metadataUpdatedAt = new Date().toISOString();
  const capability = await updateCapability(db, actor, capabilityId, { limits });
  const resolved = await resolveModelMetadata(db, current.modelId, { limits });
  return { capability, meta: { catalog: meta, resolved } };
}

export async function getCapability(db: DbExecutor, capabilityId: string): Promise<CapabilityRecord> {
  const row = await readCapabilityRow(db, capabilityId);
  return mapCapability(row, await loadTrialProjectIds(db, capabilityId));
}

export async function listCapabilities(db: DbExecutor, filter: { channelId?: string; status?: CapabilityStatus } = {}): Promise<CapabilityRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.channelId !== undefined) { clauses.push('channel_id = ?'); params.push(filter.channelId); }
  if (filter.status !== undefined) { clauses.push('status = ?'); params.push(filter.status); }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await db.query<CapabilityRow>('SELECT * FROM route_capability' + where + ' ORDER BY created_at ASC, id ASC', params);
  const out: CapabilityRecord[] = [];
  for (const row of rows.rows) out.push(mapCapability(row, await loadTrialProjectIds(db, row.id)));
  return out;
}

/** Changes capability status (with optional verification timestamp); key fields are immutable. */
export async function setCapabilityStatus(
  db: Database,
  actor: Actor,
  capabilityId: string,
  input: { status: string; lastVerifiedAt?: string | null },
  now: Date = new Date(),
): Promise<CapabilityRecord> {
  return updateCapability(db, actor, capabilityId, input, now);
}

export interface RouteCapabilityLookup {
  channelId: string;
  modelId: string;
  modelVersion: string;
  operation: string;
  region: string;
  /** Project that wants to use the route; when set, trial routes must list it. */
  projectId?: string;
}

export interface RouteCapabilityResolution {
  capability: CapabilityRecord;
  channel: ChannelRecord;
  rateVersion: RateVersionRecord | null;
  /** Server-side classification of the resolved route (channel + region). */
  routeClassification: { id: string; routeId: string; channelId: string; region: string; zone: EgressZone } | null;
}

/**
 * Resolves whether a concrete route may be used right now. Only enabled routes are open to all
 * projects; trial routes only to their listed projects; pending/paused/retired are denied.
 * Disabled channels are denied.
 */
export async function resolveRouteCapability(db: DbExecutor, lookup: RouteCapabilityLookup): Promise<RouteCapabilityResolution> {
  const rows = await db.query<CapabilityRow>(
    'SELECT * FROM route_capability WHERE channel_id = ? AND model_id = ? AND model_version = ? AND operation = ? AND region = ?',
    [lookup.channelId, lookup.modelId, lookup.modelVersion, lookup.operation, lookup.region],
  );
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'route capability not found', { code: 'ROUTE_NOT_FOUND' });
  const capability = mapCapability(row, await loadTrialProjectIds(db, row.id));
  const channel = mapChannel(await readChannelRow(db, row.channel_id));
  if (channel.status !== 'active') {
    throw new DomainError('FORBIDDEN', 'channel is disabled', { code: 'CHANNEL_DISABLED', channelId: channel.id });
  }
  const rateVersion = channel.rateTableVersion === null ? null : await getRateVersion(db, channel.id, channel.rateTableVersion);
  // P1-06: resolve the concrete route classification for (route = modelId:modelVersion:operation,
  // channel, region). An unclassified route is never usable. When a project is supplied, its
  // egress policy is enforced here too, so an internal_only project can never resolve an
  // external route even if the capability itself is enabled or in trial for the project.
  const routeId = routeKeyFor(lookup.modelId, lookup.modelVersion, lookup.operation);
  const classified = await db.query<{ id: string; route_id: string; channel_id: string; region: string; zone: string }>(
    'SELECT id, route_id, channel_id, region, zone FROM route_classification WHERE route_id = ? AND channel_id = ? AND region = ?',
    [routeId, channel.id, capability.region],
  );
  const cls = classified.rows[0];
  const routeClassification = cls
    ? { id: cls.id, routeId: cls.route_id, channelId: cls.channel_id, region: cls.region, zone: cls.zone as EgressZone }
    : null;
  if (!cls) {
    throw new DomainError('FORBIDDEN', 'route is not classified', { code: 'ROUTE_UNCLASSIFIED', routeId, channelId: channel.id, region: capability.region });
  }
  if (cls.zone !== channel.zone) {
    throw new DomainError('CONFLICT', 'route classification disagrees with its channel zone', { code: 'ROUTE_ZONE_MISMATCH', routeId, channelId: channel.id });
  }
  if (lookup.projectId !== undefined) {
    const policy = await getProjectPolicy(db, lookup.projectId);
    if (policy.egressPolicy === 'internal_only' && cls.zone !== 'internal') {
      throw new DomainError('FORBIDDEN', 'project is internal_only; external routes are blocked', {
        code: 'EGRESS_BLOCKED', projectId: lookup.projectId, egressPolicy: policy.egressPolicy, policyVersion: policy.policyVersion,
        routeId, channelId: channel.id, zone: cls.zone,
      });
    }
  }
  if (capability.status === 'enabled') {
    return { capability, channel, rateVersion, routeClassification };
  }
  if (capability.status === 'trial') {
    if (lookup.projectId === undefined || !capability.trialProjectIds.includes(lookup.projectId)) {
      throw new DomainError('FORBIDDEN', 'route is in trial and not open to this project', { code: 'ROUTE_TRIAL_RESTRICTED', capabilityId: capability.id });
    }
    return { capability, channel, rateVersion, routeClassification };
  }
  throw new DomainError('FORBIDDEN', 'route capability is not enabled', { code: 'ROUTE_NOT_ENABLED', status: capability.status });
}

/** Canonical concrete route id built from a capability key (modelId, modelVersion, operation). */
export function routeKeyFor(modelId: string, modelVersion: string, operation: string): string {
  return modelId + ':' + modelVersion + ':' + operation;
}

/** Stable fingerprint for a key row (never derived from the secret itself). */
export function channelKeyFingerprint(key: ChannelKeyRecord): string {
  return createHash('sha256').update(key.channelId + ':' + key.id).digest('hex').slice(0, 16);
}
