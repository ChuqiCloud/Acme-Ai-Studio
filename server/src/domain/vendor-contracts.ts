import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { Actor } from './identity.js';
import { requireInstanceAdmin } from './identity.js';
import { DomainError } from './errors.js';
import { getCapability, updateCapability, type CapabilityRecord } from './channels.js';
import { createGrokVideoAdapter, createArkVideoAdapter } from '../adapters/video.js';
import { createHttpVendorAdapter } from '../mock-vendor/adapter.js';
import type { AdapterJobContext, VendorAdapter, VendorAdapter as Adapter } from './worker.js';

/**
 * P3-06 vendor contract suite.
 *
 * Every operation x input combination of an adapter is verified independently and recorded in
 * the append-only contract_run table together with the adapter version and the suite version.
 * A passing run merges its verification tokens into the matching route capability and stamps
 * lastVerifiedAt; a failing run never grants verification and pauses an enabled/trial capability
 * so a failing channel stops being offered.
 */

export const CONTRACT_SUITE_VERSION = '2026-12-29.p3-06';

export const ADAPTER_VERSIONS: Record<string, string> = {
  xai_video: 'grok-video/2026-12-29.p3-05',
  ark_video: 'ark-video/2026-12-29.p3-05',
  mock_vendor: 'http-mock-vendor/2026-12-29.p3-04',
};

export interface ContractComboDefinition {
  combo: string;
  description: string;
  tokens: string[];
  protocols: string[];
}

export interface ContractOperationDefinition {
  operation: string;
  family: 'image' | 'video' | 'other';
  combos: ContractComboDefinition[];
}

const ALL_VIDEO = ['xai_video', 'ark_video', 'mock_vendor'];
const ARK_AND_MOCK = ['ark_video', 'mock_vendor'];

export const CONTRACT_DEFINITIONS: ContractOperationDefinition[] = [
  {
    operation: 'image.generate',
    family: 'image',
    combos: [
      { combo: 'text', description: '纯文本出图', tokens: ['text_to_image'], protocols: ['mock_vendor'] },
      {
        combo: 'text_with_params',
        description: '文本 + 否定词 / 尺寸 / 画幅 / 种子',
        tokens: ['text_to_image', 'param:negative_prompt', 'param:size', 'param:aspect', 'param:seed'],
        protocols: ['mock_vendor'],
      },
    ],
  },
  {
    operation: 'image.reference',
    family: 'image',
    combos: [
      {
        combo: 'text_with_reference',
        description: '文本 + 参考图（顺序敏感）',
        tokens: ['image_to_image', 'param:references'],
        protocols: ['mock_vendor'],
      },
    ],
  },
  {
    operation: 'video.generate',
    family: 'video',
    combos: [
      { combo: 'text', description: '纯文本生成视频', tokens: ['text_to_video'], protocols: ALL_VIDEO },
      { combo: 'first_frame', description: '文本 + 首帧', tokens: ['image_to_video'], protocols: ALL_VIDEO },
      { combo: 'first_last_frame', description: '文本 + 首帧 + 尾帧', tokens: ['first_last_frame'], protocols: ARK_AND_MOCK },
      { combo: 'multi_reference', description: '文本 + 多参考图', tokens: ['multi_reference'], protocols: ARK_AND_MOCK },
    ],
  },
  {
    operation: 'video.firstFrame',
    family: 'video',
    combos: [
      { combo: 'first_frame', description: '文本 + 首帧', tokens: ['image_to_video'], protocols: ALL_VIDEO },
    ],
  },
];

export function adapterVersionFor(protocol: string): string {
  return ADAPTER_VERSIONS[protocol] ?? ('generic/2026-12-29.p3-06');
}

export function contractDefinitions(): {
  suiteVersion: string;
  adapterVersions: Record<string, string>;
  operations: ContractOperationDefinition[];
} {
  return { suiteVersion: CONTRACT_SUITE_VERSION, adapterVersions: { ...ADAPTER_VERSIONS }, operations: CONTRACT_DEFINITIONS };
}

function findDefinition(operation: string): ContractOperationDefinition | undefined {
  return CONTRACT_DEFINITIONS.find((def) => def.operation === operation);
}

interface ContractCase {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
}

export interface ContractRunRecord {
  id: string;
  channelId: string;
  capabilityId: string | null;
  modelId: string;
  modelVersion: string;
  operation: string;
  inputCombination: string;
  adapterVersion: string;
  suiteVersion: string;
  status: 'passed' | 'failed';
  cases: ContractCase[];
  durationMs: number;
  createdBy: string | null;
  createdAt: string;
}

interface RunRow {
  id: string;
  channel_id: string;
  capability_id: string | null;
  model_id: string;
  model_version: string;
  operation: string;
  input_combination: string;
  adapter_version: string;
  suite_version: string;
  status: string;
  cases: unknown;
  duration_ms: number | string;
  created_by: string | null;
  created_at: string | Date;
}

function parseCases(raw: unknown): ContractCase[] {
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw) as unknown; return Array.isArray(parsed) ? parsed as ContractCase[] : []; } catch { return []; }
  }
  return Array.isArray(raw) ? raw as ContractCase[] : [];
}

function mapRun(row: RunRow): ContractRunRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    capabilityId: row.capability_id,
    modelId: row.model_id,
    modelVersion: row.model_version,
    operation: row.operation,
    inputCombination: row.input_combination,
    adapterVersion: row.adapter_version,
    suiteVersion: row.suite_version,
    status: row.status as ContractRunRecord['status'],
    cases: parseCases(row.cases),
    durationMs: Number(row.duration_ms),
    createdBy: row.created_by,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export interface ContractChannel {
  id: string; name: string; protocol: string; base_url: string; region: string; status: string;
}

async function readChannel(db: DbExecutor, channelId: string): Promise<ContractChannel> {
  const rows = await db.query<ContractChannel>('SELECT id, name, protocol, base_url, region, status FROM provider_channel WHERE id = ?', [channelId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'channel not found', { channelId });
  return row;
}

interface CapabilityRow {
  id: string; channel_id: string; model_id: string; model_version: string; operation: string; region: string; status: string;
}

async function findCapability(
  db: DbExecutor,
  input: { channelId: string; capabilityId?: string; modelId?: string; modelVersion?: string; operation: string; region?: string },
): Promise<CapabilityRecord> {
  if (input.capabilityId !== undefined && input.capabilityId.length > 0) {
    const cap = await getCapability(db, input.capabilityId);
    if (cap.channelId !== input.channelId) throw new DomainError('NOT_FOUND', 'capability does not belong to this channel', { capabilityId: input.capabilityId });
    return cap;
  }
  if (input.modelId === undefined || input.modelId.length === 0 || input.modelVersion === undefined || input.modelVersion.length === 0) {
    // Without explicit model coordinates resolve the channel's single capability for the operation.
    const rows = await db.query<CapabilityRow>(
      'SELECT * FROM route_capability WHERE channel_id = ? AND operation = ?' +
        (input.region !== undefined && input.region.length > 0 ? ' AND region = ?' : '') + ' ORDER BY region ASC, id ASC LIMIT 2',
      input.region !== undefined && input.region.length > 0 ? [input.channelId, input.operation, input.region] : [input.channelId, input.operation],
    );
    const only = rows.rows[0];
    if (!only) throw new DomainError('NOT_FOUND', 'matching route capability not found', { code: 'CAPABILITY_NOT_FOUND', channelId: input.channelId, operation: input.operation });
    if (rows.rows.length > 1) {
      throw new DomainError('VALIDATION_FAILED', 'multiple capabilities match; pass capabilityId or modelId and modelVersion', { code: 'AMBIGUOUS_CAPABILITY', channelId: input.channelId, operation: input.operation });
    }
    return getCapability(db, only.id);
  }
  const rows = await db.query<CapabilityRow>(
    'SELECT * FROM route_capability WHERE channel_id = ? AND model_id = ? AND model_version = ? AND operation = ?' +
      (input.region !== undefined && input.region.length > 0 ? ' AND region = ?' : '') + ' ORDER BY region ASC, id ASC LIMIT 1',
    input.region !== undefined && input.region.length > 0
      ? [input.channelId, input.modelId, input.modelVersion, input.operation, input.region]
      : [input.channelId, input.modelId, input.modelVersion, input.operation],
  );
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'matching route capability not found', { code: 'CAPABILITY_NOT_FOUND', channelId: input.channelId, operation: input.operation });
  const cap = await getCapability(db, row.id);
  return cap;
}

interface ProbePayload { kind: string; payload: Record<string, unknown>; }

function buildProbePayload(operation: string, combo: string, modelId: string, modelVersion: string): ProbePayload | null {
  const model = modelId + (modelVersion ? '@' + modelVersion : '');
  if (operation === 'image.generate') {
    if (combo === 'text') return { kind: 'image.candidate', payload: { kind: 'image', model, operation, prompt: '合同测试: 灯塔夜景' } };
    if (combo === 'text_with_params') {
      return {
        kind: 'image.candidate',
        payload: {
          kind: 'image', model, operation, prompt: '合同测试: 灯塔夜景', negativePrompt: '模糊',
          params: { size: '512x512', aspect: '1:1', seed: 7 }, candidateIndex: 0,
        },
      };
    }
    return null;
  }
  if (operation === 'image.reference') {
    if (combo === 'text_with_reference') {
      return {
        kind: 'image.candidate',
        payload: { kind: 'image', model, operation, prompt: '合同测试: 换装', references: ['https://assets.example.invalid/contract-ref.png'], candidateIndex: 0 },
      };
    }
    return null;
  }
  if (operation === 'video.generate' || operation === 'video.firstFrame') {
    const base: Record<string, unknown> = { model, prompt: '合同测试: 海雾灯塔', durationSeconds: 5, ratio: '16:9' };
    if (operation === 'video.firstFrame' || combo === 'first_frame') {
      if (combo === 'first_frame' || operation === 'video.firstFrame') return { kind: 'video.generate', payload: { ...base, firstFrameRef: 'https://assets.example.invalid/first-frame.png' } };
    }
    if (combo === 'text') return { kind: 'video.generate', payload: base };
    if (combo === 'first_last_frame') {
      return { kind: 'video.generate', payload: { ...base, firstFrameRef: 'https://assets.example.invalid/first-frame.png', lastFrameRef: 'https://assets.example.invalid/last-frame.png' } };
    }
    if (combo === 'multi_reference') {
      return { kind: 'video.generate', payload: { ...base, referenceRefs: ['https://assets.example.invalid/ref-a.png', 'https://assets.example.invalid/ref-b.png'] } };
    }
    return null;
  }
  if (combo === 'text') return { kind: 'video.generate', payload: { model, prompt: '合同测试: ' + operation, ratio: '16:9' } };
  return null;
}

function adapterFor(
  db: Database,
  secretBox: SecretBox,
  channel: ContractChannel,
  fetchImpl: typeof fetch | undefined,
): VendorAdapter {
  const timeoutMs = 10_000;
  if (channel.protocol === 'xai_video') {
    return createGrokVideoAdapter({ database: db, secretBox, timeoutMs, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
  }
  if (channel.protocol === 'ark_video') {
    return createArkVideoAdapter({ database: db, secretBox, timeoutMs, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
  }
  if (channel.protocol === 'mock_vendor') {
    return createHttpVendorAdapter({
      baseUrl: channel.base_url,
      timeoutMs,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
      store: async ({ jobId, checksum }) => ({ ref: 'contract://' + jobId + '/' + checksum }),
    });
  }
  throw new DomainError('VALIDATION_FAILED', 'no contract adapter for protocol ' + channel.protocol, { code: 'UNSUPPORTED_PROTOCOL', protocol: channel.protocol });
}

export interface RunContractInput {
  capabilityId?: string;
  modelId?: string;
  modelVersion?: string;
  operation: string;
  inputCombination: string;
  region?: string;
  fetchImpl?: typeof fetch;
  now?: Date;
  maxPolls?: number;
  pollIntervalMs?: number;
  /** When true a failing run does not pause the capability (dry run for diagnostics). */
  noPause?: boolean;
}

export interface RunContractResult {
  run: ContractRunRecord;
  capability: CapabilityRecord;
  capabilityPaused: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runVendorContract(
  db: Database,
  actor: Actor,
  secretBox: SecretBox,
  channelId: string,
  input: RunContractInput,
): Promise<RunContractResult> {
  requireInstanceAdmin(actor);
  const channel = await readChannel(db, channelId);
  if (channel.status !== 'active') {
    throw new DomainError('CONFLICT', 'channel is disabled; enable it before running contracts', { code: 'CHANNEL_DISABLED', channelId });
  }
  const capability = await findCapability(db, {
    channelId,
    ...(input.capabilityId === undefined ? {} : { capabilityId: input.capabilityId }),
    ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    ...(input.modelVersion === undefined ? {} : { modelVersion: input.modelVersion }),
    operation: input.operation,
    ...(input.region === undefined ? {} : { region: input.region }),
  });
  const definition = findDefinition(capability.operation);
  const combo = definition?.combos.find((item) => item.combo === input.inputCombination);
  if (definition === undefined || combo === undefined) {
    throw new DomainError('VALIDATION_FAILED', 'inputCombination is not defined for ' + capability.operation, {
      code: 'UNKNOWN_COMBINATION', operation: capability.operation, inputCombination: input.inputCombination,
      supported: definition?.combos.map((item) => item.combo) ?? [],
    });
  }
  if (!combo.protocols.includes(channel.protocol)) {
    throw new DomainError('VALIDATION_FAILED', 'combination is not supported by this channel protocol', {
      code: 'UNSUPPORTED_COMBINATION', protocol: channel.protocol, operation: capability.operation, inputCombination: combo.combo,
    });
  }
  const probe = buildProbePayload(capability.operation, combo.combo, capability.modelId, capability.modelVersion);
  if (probe === null) throw new DomainError('VALIDATION_FAILED', 'no probe payload for ' + capability.operation + ' / ' + combo.combo);
  const adapter = adapterFor(db, secretBox, channel, input.fetchImpl);
  const now = input.now ?? new Date();
  const adapterVersion = adapterVersionFor(channel.protocol);
  const runId = randomUUID();
  const syntheticJobId = 'contract_' + runId;
  const context: AdapterJobContext = { jobId: syntheticJobId, channelId, payload: probe.payload };
  const cases: ContractCase[] = [];
  const startedAt = Date.now();

  cases.push({ name: 'capability_bound', status: 'passed', detail: capability.modelId + ':' + capability.modelVersion + ':' + capability.operation + ' @ ' + capability.region });

  let failed = false;
  const failCase = (name: string, detail: string): void => {
    cases.push({ name, status: 'failed', detail });
    failed = true;
  };

  let submit;
  try {
    submit = await adapter.submit({ id: syntheticJobId, kind: probe.kind, payload: probe.payload, attemptNo: 1, channelId });
  } catch (error) {
    failCase('submit', error instanceof Error ? error.message : String(error));
    submit = null;
  }
  if (submit !== null) {
    if (submit.kind !== 'accepted') {
      failCase('submit', submit.kind + ': ' + submit.code + ' — ' + submit.message);
    } else {
      cases.push({ name: 'submit', status: 'passed', detail: 'accepted as ' + submit.remoteId });
      const remoteId = submit.remoteId;
      const maxPolls = input.maxPolls ?? 30;
      const interval = input.pollIntervalMs ?? 250;
      let pollResult: Awaited<ReturnType<Adapter['poll']>> | null = null;
      for (let i = 0; i < maxPolls; i += 1) {
        pollResult = await adapter.poll(remoteId, context);
        if (pollResult.kind !== 'running') break;
        if (interval > 0) await sleep(interval);
      }
      if (pollResult === null || pollResult.kind === 'running') {
        failCase('poll', 'still running after ' + String(maxPolls) + ' polls');
      } else if (pollResult.kind === 'done') {
        cases.push({ name: 'poll', status: 'passed', detail: 'terminal: done' });
        const collected = await adapter.collect({ jobId: syntheticJobId, remoteId }, context);
        if (collected.kind === 'collected' && /^[0-9a-f]{64}$/.test(collected.artifact.checksum) && collected.artifact.ref.length > 0) {
          cases.push({ name: 'artifact_collected', status: 'passed', detail: 'ref=' + collected.artifact.ref + ' sha256=' + collected.artifact.checksum.slice(0, 12) });
        } else {
          failCase('artifact_collected', collected.kind);
        }
        if (pollResult.usage !== undefined && Object.keys(pollResult.usage).length > 0) {
          cases.push({ name: 'usage_evidence', status: 'passed', detail: JSON.stringify(pollResult.usage) });
        } else {
          cases.push({ name: 'usage_evidence', status: 'skipped', detail: 'vendor reported no usage' });
        }
      } else if (pollResult.kind === 'failed') {
        failCase('poll', 'failed: ' + pollResult.code + ' — ' + pollResult.message);
      } else {
        failCase('poll', 'terminal: ' + pollResult.kind);
      }
    }
  }

  const status: 'passed' | 'failed' = failed ? 'failed' : 'passed';
  const durationMs = Math.max(0, Date.now() - startedAt);
  const nowIso = now.toISOString();
  const casesJson = JSON.stringify(cases);
  await db.query(
    'INSERT INTO contract_run (id, channel_id, capability_id, model_id, model_version, operation, input_combination, adapter_version, suite_version, status, cases, duration_ms, created_by, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [runId, channelId, capability.id, capability.modelId, capability.modelVersion, capability.operation, combo.combo, adapterVersion, CONTRACT_SUITE_VERSION, status, casesJson, durationMs, actor.userId, nowIso],
  );

  let capabilityPaused = false;
  let updated: CapabilityRecord;
  if (status === 'passed') {
    const merged = [...new Set([...capability.passedTests, ...combo.tokens])];
    updated = await updateCapability(db, actor, capability.id, { passedTests: merged, lastVerifiedAt: nowIso }, now);
  } else if (!input.noPause && (capability.status === 'enabled' || capability.status === 'trial')) {
    updated = await updateCapability(db, actor, capability.id, { status: 'paused' }, now);
    capabilityPaused = true;
  } else {
    updated = await getCapability(db, capability.id);
  }

  const row: RunRow = {
    id: runId, channel_id: channelId, capability_id: capability.id, model_id: capability.modelId, model_version: capability.modelVersion,
    operation: capability.operation, input_combination: combo.combo, adapter_version: adapterVersion, suite_version: CONTRACT_SUITE_VERSION,
    status, cases: casesJson, duration_ms: durationMs, created_by: actor.userId, created_at: nowIso,
  };
  return { run: mapRun(row), capability: updated, capabilityPaused };
}

export async function listContractRuns(
  db: DbExecutor,
  actor: Actor,
  filter: { channelId?: string; capabilityId?: string; operation?: string; limit?: number } = {},
): Promise<ContractRunRecord[]> {
  requireInstanceAdmin(actor);
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.channelId !== undefined && filter.channelId.length > 0) { clauses.push('channel_id = ?'); params.push(filter.channelId); }
  if (filter.capabilityId !== undefined && filter.capabilityId.length > 0) { clauses.push('capability_id = ?'); params.push(filter.capabilityId); }
  if (filter.operation !== undefined && filter.operation.length > 0) { clauses.push('operation = ?'); params.push(filter.operation); }
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const where = clauses.length === 0 ? '' : ' WHERE ' + clauses.join(' AND ');
  const rows = await db.query<RunRow>('SELECT * FROM contract_run' + where + ' ORDER BY created_at DESC, id DESC LIMIT ' + String(limit), params);
  return rows.rows.map(mapRun);
}

export async function getContractRun(db: DbExecutor, actor: Actor, runId: string): Promise<ContractRunRecord> {
  requireInstanceAdmin(actor);
  const rows = await db.query<RunRow>('SELECT * FROM contract_run WHERE id = ?', [runId]);
  if (!rows.rows[0]) throw new DomainError('NOT_FOUND', 'contract run not found', { runId });
  return mapRun(rows.rows[0]);
}

export interface ContractComboStatus {
  combo: string;
  description: string;
  tokens: string[];
  supported: boolean;
  status: 'passed' | 'failed' | 'never';
  lastRunId: string | null;
  lastRunAt: string | null;
  adapterVersion: string | null;
  suiteVersion: string | null;
  verified: boolean;
  cases: ContractCase[];
}

export interface ContractMatrixRow {
  channelId: string;
  channelName: string;
  protocol: string;
  channelStatus: string;
  capabilityId: string;
  modelId: string;
  modelVersion: string;
  operation: string;
  region: string;
  capabilityStatus: string;
  lastVerifiedAt: string | null;
  passedTests: string[];
  combos: ContractComboStatus[];
}

/** Per capability: every operation/input combination with its latest run and verification state. */
export async function getContractMatrix(
  db: DbExecutor,
  actor: Actor,
  filter: { channelId?: string } = {},
): Promise<{ suiteVersion: string; adapterVersions: Record<string, string>; rows: ContractMatrixRow[] }> {
  requireInstanceAdmin(actor);
  const params: unknown[] = [];
  let where = '';
  if (filter.channelId !== undefined && filter.channelId.length > 0) { where = ' WHERE c.id = ?'; params.push(filter.channelId); }
  const caps = await db.query<{
    id: string; channel_id: string; model_id: string; model_version: string; operation: string; region: string;
    status: string; last_verified_at: string | Date | null; passed_tests: unknown;
    channel_name: string; protocol: string; channel_status: string;
  }>(
    'SELECT rc.id, rc.channel_id, rc.model_id, rc.model_version, rc.operation, rc.region, rc.status, rc.last_verified_at, rc.passed_tests, ' +
      'c.name AS channel_name, c.protocol AS protocol, c.status AS channel_status ' +
      'FROM route_capability rc JOIN provider_channel c ON c.id = rc.channel_id' + where +
      ' ORDER BY c.created_at ASC, rc.model_id ASC, rc.model_version ASC, rc.operation ASC, rc.region ASC, rc.id ASC',
    params,
  );
  const runs = await db.query<RunRow>('SELECT * FROM contract_run ORDER BY created_at DESC, id DESC');
  const latest = new Map<string, RunRow>();
  for (const run of runs.rows) {
    const key = run.channel_id + '|' + run.model_id + '|' + run.model_version + '|' + run.operation + '|' + run.input_combination;
    if (!latest.has(key)) latest.set(key, run);
  }
  const rows: ContractMatrixRow[] = [];
  for (const cap of caps.rows) {
    const tokens = parseTokens(cap.passed_tests);
    const definition = findDefinition(cap.operation);
    const definitionCombos = definition?.combos ?? [];
    const protocol = cap.protocol;
    const combos: ContractComboStatus[] = definitionCombos.map((combo) => {
      const supported = combo.protocols.includes(protocol);
      const run = latest.get(cap.channel_id + '|' + cap.model_id + '|' + cap.model_version + '|' + cap.operation + '|' + combo.combo);
      const runAt = run === undefined ? null : (run.created_at instanceof Date ? run.created_at.toISOString() : String(run.created_at));
      const verified = supported && tokens.some((token) => combo.tokens.includes(token)) && cap.last_verified_at !== null;
      return {
        combo: combo.combo,
        description: combo.description,
        tokens: combo.tokens,
        supported,
        status: run === undefined ? 'never' : (run.status as 'passed' | 'failed'),
        lastRunId: run?.id ?? null,
        lastRunAt: runAt,
        adapterVersion: run?.adapter_version ?? null,
        suiteVersion: run?.suite_version ?? null,
        verified,
        cases: run === undefined ? [] : parseCases(run.cases),
      };
    });
    rows.push({
      channelId: cap.channel_id,
      channelName: cap.channel_name,
      protocol,
      channelStatus: cap.channel_status,
      capabilityId: cap.id,
      modelId: cap.model_id,
      modelVersion: cap.model_version,
      operation: cap.operation,
      region: cap.region,
      capabilityStatus: cap.status,
      lastVerifiedAt: cap.last_verified_at === null ? null : (cap.last_verified_at instanceof Date ? cap.last_verified_at.toISOString() : String(cap.last_verified_at)),
      passedTests: tokens,
      combos,
    });
  }
  return { suiteVersion: CONTRACT_SUITE_VERSION, adapterVersions: { ...ADAPTER_VERSIONS }, rows };
}

function parseTokens(raw: unknown): string[] {
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw) as unknown; return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []; } catch { return []; }
  }
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}
