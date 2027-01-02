import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireInstanceAdmin } from '../domain/identity.js';
import { getModelMetadataLookup, syncModelMetadataCache } from '../domain/model-metadata.js';
import {
  createCapability,
  createChannel,
  disableChannelKey,
  getCapability,
  getChannel,
  getRateVersion,
  listCapabilities,
  listChannelKeys,
  listChannels,
  listKeyAudit,
  listRateVersions,
  publishRateVersion,
  copyChannelKey,
  rotateChannelKey,
  setCapabilityStatus,
  setChannelKey,
  updateCapability,
  updateCapabilityModelContext,
  type ModelContextLimitsPatch,
  updateChannel,
  type CapabilityStatus,
  type RateItemInput,
  type RateUnit,
  type UpdateCapabilityInput,
  type UpdateChannelInput,
} from '../domain/channels.js';
import { MODEL_PROFILE_KIND_OPTIONS, resolveModelProfile } from '../domain/model-profiles.js';
import { discoverChannelModels } from '../domain/model-discovery.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function optBody(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  return bodyObject(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' is required');
  return value;
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be an array of strings');
  }
  return value as string[];
}

function optionalObject(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * P1-05 administrator routes: channels, credentials (write/rotate/disable only; plaintext is
 * never returned), route capabilities and versioned rate cards. Every handler requires the
 * instance administrator role.
 */
export function registerChannelRoutes(app: FastifyInstance, database: Database, secretBox: SecretBox): void {
  // ---- channels ----
  app.get('/v1/admin/channels', async (request) => {
    requireInstanceAdmin(requireActor(request));
    return { channels: await listChannels(database) };
  });

  app.post('/v1/admin/channels', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    if (typeof body.concurrencyLimit !== 'number' || typeof body.rateLimitPerMinute !== 'number') {
      throw new DomainError('VALIDATION_FAILED', 'concurrencyLimit and rateLimitPerMinute are required');
    }
    const channel = await createChannel(database, actor, secretBox, {
      name: requireString(body.name, 'name'),
      protocol: requireString(body.protocol, 'protocol'),
      baseUrl: requireString(body.baseUrl, 'baseUrl'),
      region: requireString(body.region, 'region'),
      ...(body.zone === undefined ? {} : { zone: body.zone as string }),
      concurrencyLimit: body.concurrencyLimit,
      rateLimitPerMinute: body.rateLimitPerMinute,
      ...(optionalStringArray(body.availableAccounts, 'availableAccounts') === undefined ? {} : { availableAccounts: optionalStringArray(body.availableAccounts, 'availableAccounts')! }),
      ...(optionalObject(body.dataPolicy, 'dataPolicy') === undefined ? {} : { dataPolicy: optionalObject(body.dataPolicy, 'dataPolicy')! }),
      ...(body.apiKey === undefined ? {} : { apiKey: body.apiKey as string }),
      ...(body.keyLabel === undefined ? {} : { keyLabel: body.keyLabel as string }),
    });
    reply.code(201);
    return channel;
  });

  app.get('/v1/admin/channels/:channelId', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { channelId } = request.params as { channelId: string };
    return getChannel(database, channelId);
  });

  app.patch('/v1/admin/channels/:channelId', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = bodyObject(request.body);
    const input: UpdateChannelInput = {
      ...(body.name === undefined ? {} : { name: body.name as string }),
      ...(body.protocol === undefined ? {} : { protocol: body.protocol as string }),
      ...(body.baseUrl === undefined ? {} : { baseUrl: body.baseUrl as string }),
      ...(body.region === undefined ? {} : { region: body.region as string }),
      ...(body.zone === undefined ? {} : { zone: body.zone as string }),
      ...(body.concurrencyLimit === undefined ? {} : { concurrencyLimit: body.concurrencyLimit as number }),
      ...(body.rateLimitPerMinute === undefined ? {} : { rateLimitPerMinute: body.rateLimitPerMinute as number }),
      ...(body.availableAccounts === undefined ? {} : { availableAccounts: body.availableAccounts as string[] }),
      ...(body.dataPolicy === undefined ? {} : { dataPolicy: body.dataPolicy as Record<string, unknown> }),
      ...(body.status === undefined ? {} : { status: body.status as string }),
    };
    const channel = await updateChannel(database, actor, channelId, input);
    if (body.apiKey !== undefined && body.apiKey !== null && String(body.apiKey).trim() !== '') {
      const secret = String(body.apiKey).trim();
      if (channel.keyRef) await rotateChannelKey(database, actor, secretBox, { channelId, secret, note: '渠道编辑接口更新' });
      else await setChannelKey(database, actor, secretBox, { channelId, secret });
      return getChannel(database, channelId);
    }
    return channel;
  });

  // ---- channel credentials ----
  app.get('/v1/admin/channels/:channelId/keys', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { channelId } = request.params as { channelId: string };
    return { keys: await listChannelKeys(database, channelId) };
  });

  app.post('/v1/admin/channels/:channelId/keys', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = bodyObject(request.body);
    const result = await setChannelKey(database, actor, secretBox, {
      channelId,
      secret: requireString(body.secret, 'secret'),
      ...(body.label === undefined ? {} : { label: body.label as string }),
    });
    reply.code(201);
    return result;
  });

  app.post('/v1/admin/channels/:channelId/keys/rotate', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = bodyObject(request.body);
    const result = await rotateChannelKey(database, actor, secretBox, {
      channelId,
      secret: requireString(body.secret, 'secret'),
      ...(body.label === undefined ? {} : { label: body.label as string }),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
    reply.code(201);
    return result;
  });

  app.post('/v1/admin/channels/:channelId/keys/copy', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = bodyObject(request.body);
    const sourceChannelId = requireString(body.sourceChannelId, 'sourceChannelId');
    const result = await copyChannelKey(database, actor, secretBox, { targetChannelId: channelId, sourceChannelId });
    reply.code(201);
    return result;
  });

  app.post('/v1/admin/channel-models/discover', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const body = optBody(request.body);
    return discoverChannelModels(database, secretBox, {
      ...(typeof body.channelId === 'string' && body.channelId.trim() ? { channelId: body.channelId.trim() } : {}),
      ...(typeof body.baseUrl === 'string' && body.baseUrl.trim() ? { baseUrl: body.baseUrl.trim() } : {}),
      ...(typeof body.apiKey === 'string' && body.apiKey.trim() ? { apiKey: body.apiKey.trim() } : {}),
    });
  });

  app.post('/v1/admin/channels/:channelId/keys/disable', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = optBody(request.body);
    return disableChannelKey(database, actor, {
      channelId,
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
  });

  app.get('/v1/admin/channels/:channelId/key-audit', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { channelId } = request.params as { channelId: string };
    return { events: await listKeyAudit(database, channelId) };
  });

  // ---- versioned rate cards ----
  app.get('/v1/admin/channels/:channelId/rates', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { channelId } = request.params as { channelId: string };
    return { versions: await listRateVersions(database, channelId) };
  });

  app.post('/v1/admin/channels/:channelId/rates', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = bodyObject(request.body);
    if (!Array.isArray(body.items)) throw new DomainError('VALIDATION_FAILED', 'items must be an array');
    const items: RateItemInput[] = body.items.map((raw, index) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new DomainError('VALIDATION_FAILED', 'items[' + index + '] must be an object');
      }
      const item = raw as Record<string, unknown>;
      return {
        operation: requireString(item.operation, 'items[' + index + '].operation'),
        unit: requireString(item.unit, 'items[' + index + '].unit') as RateUnit,
        ...(item.variant === undefined ? {} : { variant: item.variant as string }),
        unitAmount: item.unitAmount as number,
        ...(item.minimumCharge === undefined ? {} : { minimumCharge: item.minimumCharge as number }),
        ...(item.spec === undefined ? {} : { spec: item.spec as Record<string, unknown> }),
      };
    });
    const result = await publishRateVersion(database, actor, channelId, {
      version: requireString(body.version, 'version'),
      ...(body.currency === undefined ? {} : { currency: body.currency as string }),
      ...(body.note === undefined ? {} : { note: body.note as string }),
      items,
    });
    reply.code(201);
    return result;
  });

  app.get('/v1/admin/channels/:channelId/rates/:version', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { channelId, version } = request.params as { channelId: string; version: string };
    return getRateVersion(database, channelId, version);
  });

  // ---- model type profiles: smart detection + manual override ----
  app.get('/v1/admin/model-profiles/options', async (request) => {
    requireInstanceAdmin(requireActor(request));
    return { options: MODEL_PROFILE_KIND_OPTIONS };
  });

  app.post('/v1/admin/model-profiles/detect', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const body = bodyObject(request.body);
    const modelId = requireString(body.modelId, 'modelId').trim();
    if (modelId.length === 0) throw new DomainError('VALIDATION_FAILED', 'modelId is required');
    let channelProtocol: string | null = null;
    let channelDataPolicy: Record<string, unknown> | null = null;
    let capabilityLimits: Record<string, unknown> | null = null;
    if (typeof body.channelId === 'string' && body.channelId.length > 0) {
      const ch = await getChannel(database, body.channelId);
      channelProtocol = ch.protocol;
      channelDataPolicy = ch.dataPolicy;
      const caps = await listCapabilities(database, { channelId: body.channelId });
      const matched = caps.filter((c) => c.modelId === modelId);
      if (matched.length > 0) capabilityLimits = matched[matched.length - 1]!.limits;
    }
    const profile = resolveModelProfile({
      modelId, channelProtocol, channelDataPolicy, capabilityLimits,
      ...(body.operation !== undefined ? { operation: String(body.operation) } : {}),
      ...(body.override !== undefined ? { payloadProfile: body.override } : {}),
    });
    return { modelId, channelProtocol, profile };
  });

  app.get('/v1/admin/channels/:channelId/model-profiles', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { channelId } = request.params as { channelId: string };
    const ch = await getChannel(database, channelId);
    const caps = await listCapabilities(database, { channelId });
    const modelIds = [...new Set(caps.map((c) => c.modelId))];
    const items = modelIds.map((modelId) => {
      const cap = caps.filter((c) => c.modelId === modelId).slice(-1)[0];
      return {
        modelId,
        operation: cap?.operation ?? '',
        profile: resolveModelProfile({
          modelId,
          ...(cap ? { operation: cap.operation } : {}),
          channelProtocol: ch.protocol,
          channelDataPolicy: ch.dataPolicy,
          ...(cap ? { capabilityLimits: cap.limits } : {}),
        }),
      };
    });
    return { channelId, modelProfiles: items, overrides: (ch.dataPolicy.modelProfiles ?? {}) as Record<string, unknown> };
  });

  app.put('/v1/admin/channels/:channelId/model-profiles/:modelId', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId, modelId: rawModelId } = request.params as { channelId: string; modelId: string };
    const modelId = decodeURIComponent(rawModelId).trim();
    if (modelId.length === 0) throw new DomainError('VALIDATION_FAILED', 'modelId is required');
    const ch = await getChannel(database, channelId);
    const body = bodyObject(request.body);
    const existingProfiles = { ...((ch.dataPolicy.modelProfiles as Record<string, unknown> | undefined) ?? {}) };
    let nextProfile: Record<string, unknown> | null = null;
    if (body.reset === true || body.modelKind === null || (body.modelKind === undefined && body.profile === undefined)) {
      delete existingProfiles[modelId];
    } else {
      const ov = body.profile !== undefined ? body.profile : { modelKind: body.modelKind };
      nextProfile = ov !== null && typeof ov === 'object' ? (ov as Record<string, unknown>) : { modelKind: String(ov) };
      existingProfiles[modelId] = nextProfile;
    }
    const dataPolicy: Record<string, unknown> = { ...ch.dataPolicy, modelProfiles: existingProfiles };
    await updateChannel(database, actor, channelId, { dataPolicy });
    const profile = resolveModelProfile({ modelId, channelProtocol: ch.protocol, channelDataPolicy: dataPolicy });
    return { modelId, channelId, profile, override: existingProfiles[modelId] ?? null };
  });

  // ---- route capabilities ----
  app.get('/v1/admin/capabilities', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    return {
      capabilities: await listCapabilities(database, {
        ...(typeof query.channelId === 'string' && query.channelId.length > 0 ? { channelId: query.channelId } : {}),
        ...(typeof query.status === 'string' && query.status.length > 0 ? { status: query.status as CapabilityStatus } : {}),
      }),
    };
  });

  app.post('/v1/admin/channels/:channelId/capabilities', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = bodyObject(request.body);
    const passedTests = optionalStringArray(body.passedTests, 'passedTests');
    const trialProjectIds = optionalStringArray(body.trialProjectIds, 'trialProjectIds');
    const limits = optionalObject(body.limits, 'limits');
    const capability = await createCapability(database, actor, channelId, {
      modelId: requireString(body.modelId, 'modelId'),
      modelVersion: requireString(body.modelVersion, 'modelVersion'),
      operation: requireString(body.operation, 'operation'),
      region: requireString(body.region, 'region'),
      documentationUrl: requireString(body.documentationUrl, 'documentationUrl'),
      ...(body.status === undefined ? {} : { status: body.status as string }),
      ...(body.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: body.lastVerifiedAt as string | null }),
      ...(passedTests === undefined ? {} : { passedTests }),
      ...(limits === undefined ? {} : { limits }),
      ...(trialProjectIds === undefined ? {} : { trialProjectIds }),
    });
    reply.code(201);
    return capability;
  });

  app.get('/v1/admin/capabilities/:capabilityId', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { capabilityId } = request.params as { capabilityId: string };
    return getCapability(database, capabilityId);
  });

  app.patch('/v1/admin/capabilities/:capabilityId', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { capabilityId } = request.params as { capabilityId: string };
    const body = bodyObject(request.body);
    const passedTests = optionalStringArray(body.passedTests, 'passedTests');
    const trialProjectIds = optionalStringArray(body.trialProjectIds, 'trialProjectIds');
    const limits = optionalObject(body.limits, 'limits');
    const input: UpdateCapabilityInput = {
      ...(body.status === undefined ? {} : { status: body.status as string }),
      ...(body.documentationUrl === undefined ? {} : { documentationUrl: body.documentationUrl as string }),
      ...(body.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: body.lastVerifiedAt as string | null }),
      ...(passedTests === undefined ? {} : { passedTests }),
      ...(limits === undefined ? {} : { limits }),
      ...(trialProjectIds === undefined ? {} : { trialProjectIds }),
    };
    const capability = await updateCapability(database, actor, capabilityId, input);
    const contextKeys = ['contextWindow', 'maxOutputTokens', 'autoCompactThreshold', 'autoCompactEnabled', 'supportsVision', 'supportsReasoning', 'applySmartDefaults'] as const;
    if (contextKeys.some((k) => body[k] !== undefined)) {
      const ctxInput: ModelContextLimitsPatch = {};
      for (const k of contextKeys) if (body[k] !== undefined) (ctxInput as Record<string, unknown>)[k] = body[k];
      const res = await updateCapabilityModelContext(database, actor, capability.id, ctxInput);
      return res.capability;
    }
    return capability;
  });

  app.patch('/v1/admin/capabilities/:capabilityId/model-context', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { capabilityId } = request.params as { capabilityId: string };
    const body = bodyObject(request.body);
    const ctxInput: ModelContextLimitsPatch = {};
    for (const k of ['contextWindow', 'maxOutputTokens', 'autoCompactThreshold', 'autoCompactEnabled', 'supportsVision', 'supportsReasoning', 'applySmartDefaults'] as const) {
      if (body[k] !== undefined) (ctxInput as Record<string, unknown>)[k] = body[k];
    }
    const res = await updateCapabilityModelContext(database, actor, capabilityId, ctxInput);
    return { ...res.capability, resolvedMetadata: res.meta };
  });

  app.post('/v1/admin/capabilities/:capabilityId/apply-model-metadata', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { capabilityId } = request.params as { capabilityId: string };
    const body = bodyObject(request.body ?? {});
    const res = await updateCapabilityModelContext(database, actor, capabilityId, {
      applySmartDefaults: true,
      ...(body.contextWindow !== undefined ? { contextWindow: body.contextWindow as number | null } : {}),
      ...(body.maxOutputTokens !== undefined ? { maxOutputTokens: body.maxOutputTokens as number | null } : {}),
      ...(body.autoCompactThreshold !== undefined ? { autoCompactThreshold: body.autoCompactThreshold as number | null } : {}),
      ...(body.autoCompactEnabled !== undefined ? { autoCompactEnabled: body.autoCompactEnabled as boolean } : {}),
    });
    return { ...res.capability, resolvedMetadata: res.meta };
  });

  app.post('/v1/admin/capabilities/:capabilityId/status', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { capabilityId } = request.params as { capabilityId: string };
    const body = bodyObject(request.body);
    return setCapabilityStatus(database, actor, capabilityId, {
      status: body.status === undefined ? 'paused' : requireString(body.status, 'status'),
      ...(body.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: body.lastVerifiedAt as string | null }),
    });
  });

  // ---- public model metadata (models.dev) & smart context defaults ----
  app.get('/v1/admin/model-metadata/lookup', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    const modelId = typeof query.modelId === 'string' ? query.modelId : '';
    const capId = typeof query.capabilityId === 'string' ? query.capabilityId : '';
    let limits: Record<string, unknown> | null | undefined;
    if (capId) {
      const cap = await getCapability(database, capId);
      limits = cap.limits;
      if (!modelId) return getModelMetadataLookup(database, cap.modelId, limits);
    }
    return getModelMetadataLookup(database, modelId, limits);
  });

  app.post('/v1/admin/model-metadata/sync', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body ?? {});
    return syncModelMetadataCache(database, actor, {
      forceOnline: body.offlineOnly === true ? false : true,
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
    });
  });
}
