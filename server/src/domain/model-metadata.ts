import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { MODELS_DEV_SNAPSHOT, MODELS_DEV_SNAPSHOT_META, type ModelMetaDataEntry } from './model-meta-data.js';

/**
 * Model metadata & context window resolution.
 * Priority for context window / max output / modalities / flags:
 *   explicit user setting on capability limits (or planning config contextWindow)
 *   > online-synced models.dev cache row in model_metadata_cache
 *   > built-in curated models.dev snapshot (exact / canonical alias / date-stripped key only)
 *   > conservative defaults (contextWindow 128000, maxOutputTokens 32768).
 * Never calls any vendor generation endpoint; the only network URL ever fetched is the public
 * read-only https://models.dev/api.json metadata catalog (no credentials attached).
 */

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';
export const DEFAULT_CONTEXT_WINDOW = 128000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 32768;
export const DEFAULT_AUTO_COMPACT_THRESHOLD = 0.8;

export interface ResolvedModelMeta {
  contextWindow: number;
  maxOutputTokens: number;
  inputModalities: string[];
  reasoning: boolean;
  toolCall: boolean;
  autoCompactThreshold: number;
  autoCompactEnabled: boolean;
  source: 'user' | 'models.dev-cache' | 'models.dev-snapshot' | 'default';
  sourceModelId: string | null;
  provider: string | null;
  fetchedAt: string | null;
}

interface CacheRow {
  model_id: string;
  provider: string;
  context_window: number | string;
  max_output_tokens: number | string;
  input_modalities: unknown;
  reasoning: number | string;
  tool_call: number | string;
  source: string;
  fetched_at: string | Date;
}

function toInt(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function parseModalities(raw: unknown): string[] {
  try {
    const arr = Array.isArray(raw) ? raw : JSON.parse(String(raw ?? '[]'));
    if (Array.isArray(arr)) return arr.filter((x): x is string => typeof x === 'string' && x.length > 0);
  } catch { /* ignore */ }
  return ['text'];
}

function normalizeModelKey(raw: string): string {
  let k = (raw || '').trim().toLowerCase();
  // Strip common vendor/ prefix (e.g. "deepseek/deepseek-chat" or "openai/gpt-4o")
  if (k.includes('/')) {
    const tail = k.split('/').pop() || k;
    k = tail;
  }
  return k;
}

/** Conservative lookup keys: exact, then date-suffix-stripped exact. Never loose prefix matching. */
export function candidateLookupKeys(modelId: string): string[] {
  const base = normalizeModelKey(modelId);
  const keys = [base];
  const strippedDate = base.replace(/[-_.](20\d{6}|20\d{4})$/, '');
  if (strippedDate !== base) keys.push(strippedDate);
  const strippedVersionDate = base.replace(/-(20\d{6}|20\d{4})-[a-z0-9]+$/, '');
  if (strippedVersionDate !== base && !keys.includes(strippedVersionDate)) keys.push(strippedVersionDate);
  return keys;
}

function entryFromCache(row: CacheRow): ResolvedModelMeta {
  return {
    contextWindow: Math.max(1024, toInt(row.context_window, DEFAULT_CONTEXT_WINDOW)),
    maxOutputTokens: Math.max(256, Math.min(toInt(row.max_output_tokens, DEFAULT_MAX_OUTPUT_TOKENS), Math.max(256, Math.floor(Math.max(1024, toInt(row.context_window, DEFAULT_CONTEXT_WINDOW)) * 0.5)))),
    inputModalities: parseModalities(row.input_modalities),
    reasoning: toInt(row.reasoning, 0) === 1,
    toolCall: toInt(row.tool_call, 1) === 1,
    autoCompactThreshold: DEFAULT_AUTO_COMPACT_THRESHOLD,
    autoCompactEnabled: true,
    source: 'models.dev-cache',
    sourceModelId: row.model_id,
    provider: row.provider || null,
    fetchedAt: row.fetched_at ? new Date(row.fetched_at).toISOString() : null,
  };
}

function entryFromSnapshot(key: string, e: ModelMetaDataEntry): ResolvedModelMeta {
  return {
    contextWindow: Math.max(1024, toInt(e.c, DEFAULT_CONTEXT_WINDOW)),
    maxOutputTokens: Math.max(256, Math.min(toInt(e.o, DEFAULT_MAX_OUTPUT_TOKENS), Math.max(256, Math.floor(Math.max(1024, toInt(e.c, DEFAULT_CONTEXT_WINDOW)) * 0.5)))),
    inputModalities: Array.isArray(e.i) && e.i.length > 0 ? e.i : ['text'],
    reasoning: toInt(e.r, 0) === 1,
    toolCall: toInt(e.t, 1) === 1,
    autoCompactThreshold: DEFAULT_AUTO_COMPACT_THRESHOLD,
    autoCompactEnabled: true,
    source: 'models.dev-snapshot',
    sourceModelId: key,
    provider: e.p || null,
    fetchedAt: MODELS_DEV_SNAPSHOT_META.capturedAt,
  };
}

async function readCacheByModelId(db: DbExecutor, key: string): Promise<CacheRow | undefined> {
  const res = await db.query<CacheRow>('SELECT * FROM model_metadata_cache WHERE model_id = ?', [key]).catch(() => ({ rows: [] as CacheRow[] }));
  return res.rows[0];
}

export async function lookupModelMetadataFromCatalog(db: DbExecutor, modelId: string): Promise<ResolvedModelMeta> {
  const keys = candidateLookupKeys(modelId);
  for (const key of keys) {
    const row = await readCacheByModelId(db, key);
    if (row) return entryFromCache(row);
  }
  for (const key of keys) {
    const snap = MODELS_DEV_SNAPSHOT[key];
    if (snap) return entryFromSnapshot(key, snap);
  }
  return {
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    inputModalities: ['text'],
    reasoning: false,
    toolCall: true,
    autoCompactThreshold: DEFAULT_AUTO_COMPACT_THRESHOLD,
    autoCompactEnabled: true,
    source: 'default',
    sourceModelId: null,
    provider: null,
    fetchedAt: null,
  };
}

/** Reads explicit user overrides from capability.limits (contextWindow/maxOutputTokens/etc.). */
export function extractExplicitLimits(limits: Record<string, unknown> | null | undefined): Partial<{
  contextWindow: number; maxOutputTokens: number; autoCompactThreshold: number; autoCompactEnabled: boolean;
  supportsVision: boolean; supportsReasoning: boolean;
}> {
  const out: ReturnType<typeof extractExplicitLimits> = {};
  if (!limits || typeof limits !== 'object') return out;
  const cw = toInt(limits.contextWindow, 0);
  if (cw >= 1024) out.contextWindow = cw;
  const mo = toInt(limits.maxOutputTokens, 0);
  if (mo >= 256) out.maxOutputTokens = mo;
  if (typeof limits.autoCompactThreshold === 'number' && limits.autoCompactThreshold >= 0.1 && limits.autoCompactThreshold <= 0.95) {
    out.autoCompactThreshold = limits.autoCompactThreshold;
  }
  if (typeof limits.autoCompactEnabled === 'boolean') out.autoCompactEnabled = limits.autoCompactEnabled;
  if (typeof limits.supportsVision === 'boolean') out.supportsVision = limits.supportsVision;
  if (typeof limits.supportsReasoning === 'boolean') out.supportsReasoning = limits.supportsReasoning;
  return out;
}

export async function resolveModelMetadata(
  db: DbExecutor,
  modelId: string,
  options: { limits?: Record<string, unknown> | null | undefined; planningContextWindow?: number | undefined; planningMaxOutputTokens?: number | undefined; planningAutoCompactThreshold?: number | undefined; planningAutoCompactEnabled?: boolean | undefined } = {},
): Promise<ResolvedModelMeta> {
  const base = await lookupModelMetadataFromCatalog(db, modelId);
  const explicit = extractExplicitLimits(options.limits);
  const hasExplicitCw = explicit.contextWindow !== undefined;
  const hasExplicitMo = explicit.maxOutputTokens !== undefined;
  let contextWindow = base.contextWindow;
  if (hasExplicitCw) contextWindow = explicit.contextWindow!;
  else if (typeof options.planningContextWindow === 'number' && options.planningContextWindow >= 1024) contextWindow = options.planningContextWindow;
  // For models known in models.dev, cap maxTokens at the model's physical max output so first requests never 400.
  // Unknown models (default fallback) use the planning budget (default 32768) with runtime downshift retries.
  let maxOutputTokens = base.maxOutputTokens;
  if (typeof options.planningMaxOutputTokens === 'number' && options.planningMaxOutputTokens >= 256) {
    maxOutputTokens = base.source === 'default'
      ? options.planningMaxOutputTokens
      : Math.min(options.planningMaxOutputTokens, base.maxOutputTokens);
  }
  if (hasExplicitMo) maxOutputTokens = explicit.maxOutputTokens!;
  contextWindow = Math.max(1024, contextWindow);
  maxOutputTokens = Math.max(256, Math.min(maxOutputTokens, Math.floor(contextWindow * 0.5)));
  let inputModalities = base.inputModalities;
  if (explicit.supportsVision !== undefined) {
    inputModalities = explicit.supportsVision
      ? [...new Set([...inputModalities, 'image'])]
      : inputModalities.filter((m) => m !== 'image');
  }
  return {
    ...base,
    contextWindow,
    maxOutputTokens,
    inputModalities,
    reasoning: explicit.supportsReasoning ?? base.reasoning,
    autoCompactThreshold: explicit.autoCompactThreshold ?? options.planningAutoCompactThreshold ?? DEFAULT_AUTO_COMPACT_THRESHOLD,
    autoCompactEnabled: explicit.autoCompactEnabled ?? options.planningAutoCompactEnabled ?? true,
    source: (hasExplicitCw || hasExplicitMo) ? 'user' : base.source,
  };
}

export interface ModelMetadataLookupResponse {
  modelId: string;
  meta: ResolvedModelMeta;
  effective: ResolvedModelMeta;
  catalogStats: { modelCount: number; cachedCount: number; snapshotCapturedAt: string; snapshotModelCount: number };
}

export async function getModelMetadataLookup(db: Database, modelId: string, limits?: Record<string, unknown> | null): Promise<ModelMetadataLookupResponse> {
  if (!modelId || !modelId.trim()) throw new DomainError('VALIDATION_FAILED', 'modelId is required');
  const meta = await lookupModelMetadataFromCatalog(db, modelId.trim());
  const effective = limits ? await resolveModelMetadata(db, modelId.trim(), { limits }) : meta;
  const countRow = await db.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM model_metadata_cache').catch(() => ({ rows: [{ n: 0 }] }));
  return {
    modelId: modelId.trim(),
    meta,
    effective,
    catalogStats: {
      modelCount: Object.keys(MODELS_DEV_SNAPSHOT).length,
      cachedCount: toInt(countRow.rows[0]?.n, 0),
      snapshotCapturedAt: MODELS_DEV_SNAPSHOT_META.capturedAt,
      snapshotModelCount: MODELS_DEV_SNAPSHOT_META.modelCount,
    },
  };
}

const OFFICIAL_PROVIDER_PRIORITY = [
  'openai', 'anthropic', 'google', 'deepseek', 'alibaba-cn', 'alibaba', 'zhipuai',
  'moonshotai-cn', 'moonshotai', 'xai', 'minimax-cn', 'minimax', 'mistral', 'cohere', 'groq',
];

interface ParsedRawModel {
  contextWindow: number; maxOutputTokens: number; inputModalities: string[]; reasoning: number; toolCall: number; provider: string; priority: number;
}

function parseModelsDevApiPayload(payload: unknown): Map<string, ParsedRawModel> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new DomainError('VALIDATION_FAILED', 'models.dev 响应格式无效');
  const root = payload as Record<string, unknown>;
  const merged = new Map<string, ParsedRawModel>();
  const providers = Object.entries(root);
  // Sort providers so official providers are processed last (overwrite resellers)
  const order = (p: string): number => {
    const idx = OFFICIAL_PROVIDER_PRIORITY.indexOf(p.toLowerCase());
    return idx >= 0 ? 1000 - idx : 0;
  };
  providers.sort((a, b) => order(a[0]) - order(b[0]));
  for (const [provName, provVal] of providers) {
    if (!provVal || typeof provVal !== 'object') continue;
    const modelsObj = (provVal as Record<string, unknown>).models;
    if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) continue;
    const pLow = provName.toLowerCase();
    const prio = order(pLow);
    for (const [mKey, mVal] of Object.entries(modelsObj as Record<string, unknown>)) {
      if (!mVal || typeof mVal !== 'object') continue;
      const m = mVal as Record<string, unknown>;
      const lim = (m.limit && typeof m.limit === 'object' ? m.limit : {}) as Record<string, unknown>;
      const cw = toInt(lim.context, 0);
      if (cw < 1024) continue;
      const rawMo = toInt(lim.output, 0) || Math.min(8192, cw);
      const mo = Math.max(256, Math.min(rawMo, Math.max(256, Math.floor(cw * 0.5))));
      const mod = (m.modalities && typeof m.modalities === 'object' ? m.modalities : {}) as Record<string, unknown>;
      const inputMods = Array.isArray(mod.input) ? mod.input.filter((x): x is string => typeof x === 'string') : ['text'];
      const idNorm = normalizeModelKey(String(m.id ?? mKey));
      const entry: ParsedRawModel = {
        contextWindow: cw,
        maxOutputTokens: Math.max(256, mo),
        inputModalities: inputMods.length ? inputMods : ['text'],
        reasoning: m.reasoning === true ? 1 : 0,
        toolCall: m.tool_call === false ? 0 : 1,
        provider: pLow,
        priority: prio,
      };
      const prev = merged.get(idNorm);
      if (!prev || prio >= prev.priority) merged.set(idNorm, entry);
    }
  }
  return merged;
}

export interface SyncModelMetadataResult {
  source: 'models.dev' | 'provided-payload' | 'builtin-snapshot' | 'builtin-snapshot-fallback';
  syncedCount: number;
  totalCached: number;
  message: string;
}

export async function syncModelMetadataCache(
  db: Database,
  actor: Actor,
  options: { forceOnline?: boolean; payload?: unknown; fetchImpl?: typeof fetch } = {},
): Promise<SyncModelMetadataResult> {
  if (actor.instanceRole !== 'admin') throw new DomainError('FORBIDDEN', 'instance administrator required');
  let entries: Map<string, ParsedRawModel> | null = null;
  let source: SyncModelMetadataResult['source'] = 'models.dev';
  if (options.payload !== undefined) {
    entries = parseModelsDevApiPayload(options.payload);
    source = 'provided-payload';
  } else if (options.forceOnline !== false) {
    try {
      const fetcher = options.fetchImpl ?? globalThis.fetch;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        // Fixed public metadata URL only; never accepts a user-supplied URL or API key.
        const res = await fetcher(MODELS_DEV_API_URL, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json: unknown = await res.json();
        entries = parseModelsDevApiPayload(json);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      source = 'builtin-snapshot-fallback';
    }
  }
  if (!entries) {
    entries = new Map<string, ParsedRawModel>();
    for (const [k, e] of Object.entries(MODELS_DEV_SNAPSHOT)) {
      entries.set(k, {
        contextWindow: Math.max(1024, e.c), maxOutputTokens: Math.max(256, Math.min(e.o, Math.floor(Math.max(1024, e.c) * 0.5))), inputModalities: e.i,
        reasoning: e.r, toolCall: e.t, provider: e.p, priority: 0,
      });
    }
    source = 'builtin-snapshot';
  }
  const nowIso = new Date().toISOString();
  const list = [...entries.entries()];
  await db.transaction(async (tx) => {
    for (let i = 0; i < list.length; i += 200) {
      const batch = list.slice(i, i + 200);
      for (const [modelId, e] of batch) {
        await tx.query(
          'INSERT INTO model_metadata_cache (model_id, provider, context_window, max_output_tokens, input_modalities, reasoning, tool_call, source, fetched_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT (model_id) DO UPDATE SET provider = ?, context_window = ?, max_output_tokens = ?, input_modalities = ?, reasoning = ?, tool_call = ?, source = ?, fetched_at = ?',
          [
            modelId, e.provider, Math.max(1024, e.contextWindow), Math.max(256, Math.min(e.maxOutputTokens, Math.floor(Math.max(1024, e.contextWindow) * 0.5))), JSON.stringify(e.inputModalities), e.reasoning, e.toolCall, source, nowIso,
            e.provider, Math.max(1024, e.contextWindow), Math.max(256, Math.min(e.maxOutputTokens, Math.floor(Math.max(1024, e.contextWindow) * 0.5))), JSON.stringify(e.inputModalities), e.reasoning, e.toolCall, source, nowIso,
          ],
        );
      }
    }
  });
  const countRow = await db.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM model_metadata_cache');
  const totalCached = toInt(countRow.rows[0]?.n, 0);
  const labels: Record<SyncModelMetadataResult['source'], string> = {
    'models.dev': '已从 models.dev 在线同步公开模型元数据到本地缓存',
    'provided-payload': '已导入提供的公开模型元数据快照',
    'builtin-snapshot': '已使用内置 models.dev 快照填充本地缓存',
    'builtin-snapshot-fallback': '在线拉取 models.dev 未成功，已自动回退到内置 models.dev 快照（不影响使用）',
  };
  return { source, syncedCount: list.length, totalCached, message: labels[source] + '（共 ' + list.length + ' 个模型）。' };
}

/** Merges smart defaults into existing limits without dropping unrelated limit keys. */
export async function buildSmartLimitsPatch(
  db: DbExecutor,
  modelId: string,
  existingLimits: Record<string, unknown> = {},
): Promise<{ limits: Record<string, unknown>; meta: ResolvedModelMeta }> {
  const meta = await lookupModelMetadataFromCatalog(db, modelId);
  const next: Record<string, unknown> = {
    ...existingLimits,
    contextWindow: meta.contextWindow,
    maxOutputTokens: meta.maxOutputTokens,
    autoCompactThreshold: meta.autoCompactThreshold,
    autoCompactEnabled: meta.autoCompactEnabled,
    supportsVision: meta.inputModalities.includes('image'),
    supportsReasoning: meta.reasoning,
    metadataSource: meta.source,
    metadataSourceModelId: meta.sourceModelId,
    metadataProvider: meta.provider,
    metadataUpdatedAt: new Date().toISOString(),
  };
  return { limits: next, meta };
}
