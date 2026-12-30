import type { DbExecutor } from '../db/database.js';
import type { RateItemRecord, RateUnit, RateVersionRecord } from './channels.js';
import { getRateVersion } from './channels.js';

/**
 * Unified pricing model (preview hardening).
 *
 * Product principle: COST IS ACCOUNTED AND DISPLAYED, NEVER A HARD SPENDING GATE.
 * The server cannot read a supplier's real wallet balance. Project budgets never block quotes,
 * confirmations, or generation jobs, and administrator rate-card edits never block an already
 * quoted or enqueued job. Instead:
 *   - quote and settlement share ONE formula and ONE frozen rate row, selected by
 *     (channel, modelId, operation, unit);
 *   - each node is priced against the jobs that will actually be dispatched (four character-view
 *     image jobs apply minimumCharge four times, matching the four job_charge rows);
 *   - rate_version / modelId / unit / unitAmount / minimumCharge are frozen into
 *     quote_node_pricing at quote time and copied into job_pricing_freeze when each job is enqueued.
 */

export interface RateSpec {
  rateVersion: string;
  unit: RateUnit;
  unitAmount: number;
  minimumCharge: number;
  currency: string;
  modelId?: string;
}

export function defaultUnitForOperation(operation: string): RateUnit {
  if (operation.startsWith('image.')) return 'image';
  if (operation.startsWith('video.')) return 'second';
  if (operation.startsWith('text.')) return 'token';
  return 'request';
}

/**
 * Selects a rate row for (modelId, operation, unit).
 * Model-specific rows win first: variant === modelId, or spec.modelId === modelId (and optional
 * spec.modelVersion). When a model has no dedicated row, the channel default row is used
 * (variant === 'default', or legacy rows without a modelId in spec). A row pinned to a DIFFERENT
 * model via spec.modelId is never used as a fallback.
 */
export function pickRateItem(
  version: RateVersionRecord,
  operation: string,
  unit: RateUnit,
  modelId?: string | null,
  modelVersion?: string | null,
): RateItemRecord | null {
  const matching = version.items
    .filter((item) => item.operation === operation)
    .sort((a, b) => a.variant.localeCompare(b.variant));
  if (matching.length === 0) return null;
  const canonicalUnit = defaultUnitForOperation(operation);
  const preferredUnits: RateUnit[] = unit === canonicalUnit ? [unit] : [unit, canonicalUnit];
  for (const u of preferredUnits) {
    const exactUnit = matching.filter((item) => item.unit === u);
    const pool = exactUnit.length > 0 ? exactUnit : (u === unit ? matching : []);
    if (pool.length === 0) continue;
    const byModelSpec = modelId
      ? pool.filter((item) => item.spec.modelId === modelId && (item.spec.modelVersion === undefined || item.spec.modelVersion === modelVersion || !modelVersion))
      : [];
    if (byModelSpec.length > 0) return byModelSpec[0]!;
    const byVariant = modelId ? pool.filter((item) => item.variant === modelId && item.spec.modelId === undefined) : [];
    if (byVariant.length > 0) return byVariant[0]!;
    const generic = pool.filter((item) => item.spec.modelId === undefined);
    if (generic.length === 0) continue;
    return generic.find((item) => item.variant === 'default') ?? generic[0]!;
  }
  return null;
}

/**
 * Amount for ONE job. Matches settleVideoJobBilling:
 * - never accepted by upstream (units === 0 from upstream_evidence) -> 0;
 * - otherwise max(units * unitAmount, minimumCharge) when units > 0.
 */
export function computeJobAmount(spec: { unitAmount: number; minimumCharge: number }, units: number): number {
  const u = Math.max(0, Math.ceil(units));
  if (u === 0) return 0;
  return Math.max(u * spec.unitAmount, spec.minimumCharge);
}

/** How many separate vendor jobs a node expands into (mirrors batch-run.unitCountFor). */
export function jobsForOperation(operation: string, quantity: number): number {
  if (operation === 'image.generate' || operation === 'image.reference') {
    return Math.min(64, Math.max(1, Math.trunc(Number.isFinite(quantity) ? quantity : 1)));
  }
  return 1;
}

/**
 * Exact node estimate using the same per-job formula settlement applies.
 * - Single-job node (video duration, one local/text request): keeps business quantity and
 *   effective unitAmount = listed < minimumCharge ? ceil(minimumCharge / quantity) : unitAmount.
 * - Multi-job node (image count N -> N image jobs of 1 image each): each job costs
 *   perJob = max(unitAmount, minimumCharge), so line quantity = N (jobs = image count),
 *   line unitAmount = perJob, and total = N * perJob equals the sum of the N job_charge rows.
 */
export function priceNodeLine(
  spec: Pick<RateSpec, 'unit' | 'unitAmount' | 'minimumCharge'>,
  quantity: number,
  operation: string,
): { lineQuantity: number; lineUnitAmount: number; jobsPerNode: number; unitsPerJob: number; unitAmount: number; amount: number } {
  const totalQty = Math.max(1, Math.trunc(quantity));
  const jobs = jobsForOperation(operation, totalQty);
  if (jobs === 1) {
    const listed = totalQty * spec.unitAmount;
    if (listed >= spec.minimumCharge) {
      return { lineQuantity: totalQty, lineUnitAmount: spec.unitAmount, jobsPerNode: 1, unitsPerJob: totalQty, unitAmount: spec.unitAmount, amount: listed };
    }
    const perJobAmount = computeJobAmount(spec, totalQty);
    if (perJobAmount % totalQty === 0) {
      return { lineQuantity: totalQty, lineUnitAmount: perJobAmount / totalQty, jobsPerNode: 1, unitsPerJob: totalQty, unitAmount: spec.unitAmount, amount: perJobAmount };
    }
    // Non-divisible minimum charge on a single job: express as 1 job line so amount == settled amount
    // exactly. The business duration stays frozen in quote_node_pricing.units_per_job.
    return { lineQuantity: 1, lineUnitAmount: perJobAmount, jobsPerNode: 1, unitsPerJob: totalQty, unitAmount: spec.unitAmount, amount: perJobAmount };
  }
  const perJobAmount = computeJobAmount(spec, 1);
  return { lineQuantity: jobs, lineUnitAmount: perJobAmount, jobsPerNode: jobs, unitsPerJob: 1, unitAmount: spec.unitAmount, amount: jobs * perJobAmount };
}

export async function findChannelRateSpec(
  db: DbExecutor,
  channelId: string,
  operation: string,
  options: { modelId?: string | null; modelVersion?: string | null; preferredUnit?: RateUnit | null; rateVersion?: string | null } = {},
): Promise<RateSpec | null> {
  let version = options.rateVersion ?? null;
  if (version === null) {
    const ch = await db.query<{ rate_table_version: string | null }>(
      'SELECT rate_table_version FROM provider_channel WHERE id = ?', [channelId],
    );
    version = ch.rows[0]?.rate_table_version ?? null;
  }
  if (!version) return null;
  const rv = await getRateVersion(db, channelId, version);
  const preferredUnit = options.preferredUnit ?? defaultUnitForOperation(operation);
  const item = pickRateItem(rv, operation, preferredUnit, options.modelId ?? null, options.modelVersion ?? null);
  if (item === null) return null;
  return {
    rateVersion: rv.version,
    unit: item.unit,
    unitAmount: item.unitAmount,
    minimumCharge: item.minimumCharge,
    currency: rv.currency,
    ...(options.modelId ? { modelId: options.modelId } : {}),
  };
}

/** Writes one frozen node pricing row (append-only). */
export async function insertQuoteNodePricing(
  tx: DbExecutor,
  row: {
    quoteId: string; nodeKey: string; operation: string; modelId?: string | null; spec: RateSpec;
    jobsPerNode: number; unitsPerJob: number; estimatedTotal: number; nowIso: string;
  },
): Promise<void> {
  await tx.query(
    'INSERT INTO quote_node_pricing (quote_id, node_key, operation, model_id, rate_version, unit, unit_amount, minimum_charge, currency, jobs_per_node, units_per_job, estimated_total, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.quoteId, row.nodeKey, row.operation, row.modelId ?? '', row.spec.rateVersion, row.spec.unit, row.spec.unitAmount,
      row.spec.minimumCharge, row.spec.currency, row.jobsPerNode, row.unitsPerJob, row.estimatedTotal, row.nowIso,
    ],
  );
}

export interface FrozenJobPricingRow {
  job_id: string; project_id: string; channel_id: string; model_id: string; operation: string;
  rate_version: string; unit: RateUnit; unit_amount: number | string; minimum_charge: number | string; currency: string;
}

export async function readJobPricingFreeze(db: DbExecutor, jobId: string): Promise<FrozenJobPricingRow | null> {
  const rows = await db.query<FrozenJobPricingRow>('SELECT * FROM job_pricing_freeze WHERE job_id = ?', [jobId]);
  return rows.rows[0] ?? null;
}

function isPostgresExecutor(tx: DbExecutor): boolean {
  return (tx as DbExecutor & { kind?: string }).kind === 'postgres';
}

/** Freezes pricing for one job (append-only). Idempotent under concurrent callers on both drivers. */
export async function freezeJobPricing(
  tx: DbExecutor,
  row: { jobId: string; projectId: string; channelId: string; modelId?: string | null; operation: string; spec: RateSpec; nowIso: string },
): Promise<void> {
  const params = [
    row.jobId, row.projectId, row.channelId, row.modelId ?? '', row.operation, row.spec.rateVersion, row.spec.unit,
    row.spec.unitAmount, row.spec.minimumCharge, row.spec.currency, row.nowIso,
  ];
  if (isPostgresExecutor(tx)) {
    // PostgreSQL append-only guards reject UPDATE/DELETE/TRUNCATE only, so native conflict handling is safe and race-free.
    await tx.query(
      'INSERT INTO job_pricing_freeze (job_id, project_id, channel_id, model_id, operation, rate_version, unit, unit_amount, minimum_charge, currency, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (job_id) DO NOTHING',
      params,
    );
    return;
  }
  // SQLite BEFORE INSERT no-replace triggers fire before ON CONFLICT handling: pre-check then plain INSERT.
  const existing = await tx.query<{ job_id: string }>('SELECT job_id FROM job_pricing_freeze WHERE job_id = ?', [row.jobId]);
  if (existing.rows.length > 0) return;
  await tx.query(
    'INSERT INTO job_pricing_freeze (job_id, project_id, channel_id, model_id, operation, rate_version, unit, unit_amount, minimum_charge, currency, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    params,
  );
}

/**
 * Freezes the pricing of a channel-bound job at enqueue time.
 * When the channel has no rate for this model/operation, a marker row with rate_version = '' is
 * stored: settlement treats that job as permanently unpriced (rateMissing, amount 0) rather than
 * retroactively billing it if an administrator publishes a rate later.
 */
export async function freezeJobPricingAtEnqueue(
  tx: DbExecutor,
  input: {
    jobId: string; projectId: string; channelId: string; operation: string;
    modelId?: string | null; modelVersion?: string | null; preferredUnit?: RateUnit | null;
    spec?: RateSpec | null; nowIso: string;
  },
): Promise<void> {
  let spec = input.spec ?? null;
  if (spec === null) {
    spec = await findChannelRateSpec(tx, input.channelId, input.operation, {
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.modelVersion !== undefined ? { modelVersion: input.modelVersion } : {}),
      ...(input.preferredUnit != null ? { preferredUnit: input.preferredUnit } : {}),
    });
  }
  if (spec === null) {
    await freezeJobPricing(tx, {
      jobId: input.jobId, projectId: input.projectId, channelId: input.channelId, modelId: input.modelId ?? '',
      operation: input.operation,
      spec: {
        rateVersion: '', unit: input.preferredUnit ?? defaultUnitForOperation(input.operation),
        unitAmount: 0, minimumCharge: 0, currency: 'CNY',
      },
      nowIso: input.nowIso,
    });
    return;
  }
  await freezeJobPricing(tx, {
    jobId: input.jobId, projectId: input.projectId, channelId: input.channelId,
    ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
    operation: input.operation, spec, nowIso: input.nowIso,
  });
}
