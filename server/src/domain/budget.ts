import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';
import { getProjectPolicy } from './egress.js';

/**
 * P1-07 budget ledger.
 *
 * Money is always an integer in minor units. The ledger is append-only (enforced by DB triggers)
 * and its `amount` is the signed change to committed budget = held + spent + disputed:
 *   reserve +R            create a hold for a confirmed quote (R = quote.reserve_ceiling)
 *   settle  +actual       book the supplier's actual charge (may exceed the hold)
 *   release -held         retire the remaining hold
 *   refund  -X            supplier refund
 *   dispute +X            amount held pending reconciliation
 *   adjust  +/-X          manual correction
 *
 * A reservation starts `held`. `settleReservation` retires the held amount (release -held)
 * and books the actual amount (settle +actual) in one transaction; repeated calls with the
 * same actual amount are idempotent, and a different actual amount is a conflict.
 */

export type ReservationStatus = 'held' | 'settled' | 'released' | 'disputed';
export type LedgerEntryType = 'reserve' | 'settle' | 'release' | 'refund' | 'dispute' | 'adjust';

export interface QuoteItemInput {
  shotId?: string | null;
  skillId: string;
  operation: string;
  route: string;
  /** Optional disambiguators when several classifications share one route id. */
  channelId?: string;
  region?: string;
  zone: 'internal' | 'external';
  quantity: number;
  unitAmount: number;
}

export interface CreateQuoteInput {
  quoteId?: string;
  projectId: string;
  digest: string;
  rateVersion: string;
  expiresAt: string;
  reserveCeiling?: number;
  items: QuoteItemInput[];
}

export interface QuoteItemRecord {
  id: string;
  quoteId: string;
  shotId: string | null;
  skillId: string;
  operation: string;
  route: string;
  zone: 'internal' | 'external';
  routeClassificationId: string | null;
  quantity: number;
  unitAmount: number;
  amount: number;
}

export interface QuoteRecord {
  id: string;
  projectId: string;
  status: 'open' | 'confirmed' | 'expired' | 'cancelled';
  currency: string;
  totalAmount: number;
  reserveCeiling: number;
  reservedAmount: number;
  digest: string;
  rateVersion: string;
  policyVersion: number;
  expiresAt: string;
  items: QuoteItemRecord[];
}

export interface ReservationRecord {
  id: string;
  projectId: string;
  quoteId: string;
  idempotencyKey: string;
  amount: number;
  status: ReservationStatus;
  settledAmount: number | null;
}

export interface LedgerEntryRecord {
  id: string;
  projectId: string;
  reservationId: string | null;
  quoteId: string | null;
  entryType: LedgerEntryType;
  amount: number;
  currency: string;
  note: string;
  createdAt: string;
}

export interface BudgetSummary {
  projectId: string;
  budgetLimit: number;
  committed: number;
  held: number;
  spent: number;
  disputed: number;
  available: number;
}

export interface ConfirmResult {
  reservation: ReservationRecord;
  /** True when an existing reservation with the same idempotency key was returned instead of creating one. */
  replayed: boolean;
}

export interface SettleResult {
  reservation: ReservationRecord;
  /** True when the reservation was already settled with the same amount. */
  replayed: boolean;
}

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function toNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : toNumber(value);
}

interface QuoteRow {
  id: string;
  project_id: string;
  status: string;
  currency: string;
  total_amount: number | string;
  reserve_ceiling: number | string;
  reserved_amount: number | string;
  digest: string;
  rate_version: string;
  policy_version: number | string;
  expires_at: string | Date;
}

interface QuoteItemRow {
  id: string;
  quote_id: string;
  shot_id: string | null;
  skill_id: string;
  operation: string;
  route: string;
  zone: string;
  route_classification_id: string | null;
  quantity: number | string;
  unit_amount: number | string;
  amount: number | string;
}

interface ReservationRow {
  id: string;
  project_id: string;
  quote_id: string;
  idempotency_key: string;
  amount: number | string;
  status: string;
  settled_amount: number | string | null;
}

interface LedgerRow {
  id: string;
  project_id: string;
  reservation_id: string | null;
  quote_id: string | null;
  entry_type: string;
  amount: number | string;
  currency: string;
  note: string;
  created_at: string | Date;
}

function isoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapQuote(row: QuoteRow, items: QuoteItemRow[]): QuoteRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    status: row.status as QuoteRecord['status'],
    currency: row.currency,
    totalAmount: toNumber(row.total_amount),
    reserveCeiling: toNumber(row.reserve_ceiling),
    reservedAmount: toNumber(row.reserved_amount),
    digest: row.digest,
    rateVersion: row.rate_version,
    policyVersion: toNumber(row.policy_version),
    expiresAt: isoString(row.expires_at),
    items: items.map((item) => ({
      id: item.id,
      quoteId: item.quote_id,
      shotId: item.shot_id,
      skillId: item.skill_id,
      operation: item.operation,
      route: item.route,
      zone: item.zone as QuoteItemRecord['zone'],
      routeClassificationId: item.route_classification_id ?? null,
      quantity: toNumber(item.quantity),
      unitAmount: toNumber(item.unit_amount),
      amount: toNumber(item.amount),
    })),
  };
}

function mapReservation(row: ReservationRow): ReservationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    quoteId: row.quote_id,
    idempotencyKey: row.idempotency_key,
    amount: toNumber(row.amount),
    status: row.status as ReservationStatus,
    settledAmount: toNullableNumber(row.settled_amount),
  };
}

function mapLedger(row: LedgerRow): LedgerEntryRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    reservationId: row.reservation_id,
    quoteId: row.quote_id,
    entryType: row.entry_type as LedgerEntryType,
    amount: toNumber(row.amount),
    currency: row.currency,
    note: row.note,
    createdAt: isoString(row.created_at),
  };
}

async function getQuote(db: DbExecutor, quoteId: string): Promise<QuoteRecord> {
  const quotes = await db.query<QuoteRow>('SELECT * FROM quote WHERE id = ?', [quoteId]);
  const row = quotes.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'quote not found', { quoteId });
  const items = await db.query<QuoteItemRow>('SELECT * FROM quote_item WHERE quote_id = ? ORDER BY id', [quoteId]);
  return mapQuote(row, items.rows);
}

async function requireProject(db: DbExecutor, projectId: string): Promise<void> {
  const found = await db.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [projectId]);
  if (found.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId });
}

/** Creates an `open` quote. Quotes never reserve budget (P1-07: 报价不占用预算). */
export async function createQuote(db: Database, input: CreateQuoteInput): Promise<QuoteRecord> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (!nonEmpty(input.digest)) throw new DomainError('VALIDATION_FAILED', 'digest is required');
  if (!nonEmpty(input.rateVersion)) throw new DomainError('VALIDATION_FAILED', 'rateVersion is required');
  if (!nonEmpty(input.expiresAt) || Number.isNaN(Date.parse(input.expiresAt))) {
    throw new DomainError('VALIDATION_FAILED', 'expiresAt must be an ISO-8601 timestamp');
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'items must contain at least one item');
  }
  const items: QuoteItemInput[] = input.items.map((item, index) => {
    if (!nonEmpty(item.skillId) || !nonEmpty(item.operation) || !nonEmpty(item.route)) {
      throw new DomainError('VALIDATION_FAILED', `items[${index}] requires skillId, operation and route`);
    }
    if (item.zone !== 'internal' && item.zone !== 'external') {
      throw new DomainError('VALIDATION_FAILED', `items[${index}].zone must be internal or external`);
    }
    if (!isSafeInt(item.quantity) || item.quantity <= 0) {
      throw new DomainError('VALIDATION_FAILED', `items[${index}].quantity must be a positive integer`);
    }
    if (!isSafeInt(item.unitAmount) || item.unitAmount < 0) {
      throw new DomainError('VALIDATION_FAILED', `items[${index}].unitAmount must be a non-negative integer`);
    }
    return item;
  });
  const totalAmount = items.reduce((sum, item) => sum + item.quantity * item.unitAmount, 0);
  const reserveCeiling = input.reserveCeiling ?? totalAmount;
  if (!isSafeInt(reserveCeiling) || reserveCeiling < 0) {
    throw new DomainError('VALIDATION_FAILED', 'reserveCeiling must be a non-negative integer');
  }
  if (reserveCeiling < totalAmount) {
    throw new DomainError('VALIDATION_FAILED', 'reserveCeiling must be at least the quote total', { totalAmount, reserveCeiling });
  }
  const quoteId = input.quoteId ?? randomUUID();
  const expiresAt = new Date(input.expiresAt).toISOString();
  return db.transaction(async (tx) => {
    await requireProject(tx, input.projectId);
    const policy = await getProjectPolicy(tx, input.projectId);
    for (const item of items) {
      if (item.shotId) {
        const shot = await tx.query<{ project_id: string }>('SELECT project_id FROM shot WHERE id = ?', [item.shotId]);
        if (shot.rows.length === 0) throw new DomainError('NOT_FOUND', 'shot not found', { shotId: item.shotId });
        if (shot.rows[0]?.project_id !== input.projectId) {
          throw new DomainError('VALIDATION_FAILED', 'shot belongs to another project', { shotId: item.shotId });
        }
      }
    }
    // P1-06: every quote item must name a classified route. Claimed zone and channel/region must
    // match the server-side classification, and internal-only projects may not quote external
    // or unclassified routes.
    const resolved: Array<{ item: QuoteItemInput; classificationId: string }> = [];
    for (const item of items) {
      const clauses = ['route_id = ?'];
      const params: unknown[] = [item.route];
      if (item.channelId !== undefined) { clauses.push('channel_id = ?'); params.push(item.channelId); }
      if (item.region !== undefined) { clauses.push('region = ?'); params.push(item.region); }
      const found = await tx.query<{ id: string; zone: string; channel_id: string; region: string }>(
        'SELECT id, zone, channel_id, region FROM route_classification WHERE ' + clauses.join(' AND '),
        params,
      );
      if (found.rows.length === 0) {
        throw new DomainError('FORBIDDEN', 'route is not classified', { code: 'ROUTE_UNCLASSIFIED', routeId: item.route, projectId: input.projectId });
      }
      if (found.rows.length > 1) {
        throw new DomainError('VALIDATION_FAILED', 'route id is ambiguous across channels or regions; specify channelId and region', { code: 'ROUTE_AMBIGUOUS', routeId: item.route });
      }
      const classification = found.rows[0]!;
      if (classification.zone !== item.zone) {
        throw new DomainError('VALIDATION_FAILED', 'quote item zone does not match the route classification', {
          code: 'ROUTE_ZONE_MISMATCH', routeId: item.route, claimedZone: item.zone, classifiedZone: classification.zone,
        });
      }
      if (policy.egressPolicy === 'internal_only' && classification.zone !== 'internal') {
        throw new DomainError('FORBIDDEN', 'project is internal_only; external routes are blocked', {
          code: 'EGRESS_BLOCKED', projectId: input.projectId, egressPolicy: policy.egressPolicy, policyVersion: policy.policyVersion,
          routeId: item.route, channelId: classification.channel_id, zone: classification.zone,
        });
      }
      resolved.push({ item, classificationId: classification.id });
    }
    await tx.query(
      'INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, policy_version, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [quoteId, input.projectId, totalAmount, reserveCeiling, input.digest, input.rateVersion, policy.policyVersion, expiresAt],
    );
    for (const { item, classificationId } of resolved) {
      await tx.query(
        'INSERT INTO quote_item (id, quote_id, shot_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [randomUUID(), quoteId, item.shotId ?? null, item.skillId, item.operation, item.route, item.zone, classificationId, item.quantity, item.unitAmount, item.quantity * item.unitAmount],
      );
    }
    return getQuote(tx, quoteId);
  });
}

export async function getQuoteRecord(db: DbExecutor, quoteId: string): Promise<QuoteRecord> {
  return getQuote(db, quoteId);
}

/**
 * Confirms a quote once and reserves its ceiling. Same project + idempotency key with the same
 * quote returns the existing reservation (a replay); the same key with another quote or another
 * project's quote is a conflict. Insufficient available budget is BUDGET_EXCEEDED.
 */
export async function confirmQuote(
  db: Database,
  input: { quoteId: string; projectId: string; idempotencyKey: string; now?: Date },
): Promise<ConfirmResult> {
  if (!nonEmpty(input.quoteId)) throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (!nonEmpty(input.idempotencyKey)) throw new DomainError('VALIDATION_FAILED', 'idempotencyKey is required');
  const now = input.now ?? new Date();
  const rowLock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
  return db.transaction(async (tx) => {
    // Serialize confirmations per project: PostgreSQL locks the project row; SQLite serializes
    // transactions on its single connection.
    const project = await tx.query<{ budget_limit: number | string }>('SELECT budget_limit FROM project WHERE id = ?' + rowLock, [input.projectId]);
    if (project.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });

    const existing = await tx.query<ReservationRow>(
      'SELECT * FROM budget_reservation WHERE project_id = ? AND idempotency_key = ?',
      [input.projectId, input.idempotencyKey],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].quote_id !== input.quoteId) {
        throw new DomainError('CONFLICT', 'idempotency key was already used for another quote', { idempotencyKey: input.idempotencyKey });
      }
      return { reservation: mapReservation(existing.rows[0]), replayed: true };
    }

    const quote = await getQuote(tx, input.quoteId);
    if (quote.projectId !== input.projectId) {
      throw new DomainError('VALIDATION_FAILED', 'quote belongs to another project', { quoteId: quote.id });
    }
    if (quote.status === 'confirmed') {
      throw new DomainError('CONFLICT', 'quote was already consumed', { quoteId: quote.id });
    }
    if (quote.status !== 'open') {
      throw new DomainError('CONFLICT', `quote is ${quote.status}`, { status: quote.status });
    }
    // A frozen graph quote carries its own re-check contract (P2-05 / P2-06). It may only be
    // confirmed through the batch endpoint, which re-checks freshness and writes the outbox row;
    // the generic quote path would reserve it without either.
    const frozen = await tx.query<{ skill_plan_digest: string | null }>('SELECT skill_plan_digest FROM quote WHERE id = ?', [input.quoteId]);
    if (frozen.rows[0]?.skill_plan_digest != null) {
      throw new DomainError('CONFLICT', 'a frozen skill quote must be confirmed through the batch endpoint', {
        code: 'FROZEN_QUOTE_REQUIRES_BATCH_CONFIRMATION', quoteId: input.quoteId,
      });
    }
    if (Date.parse(quote.expiresAt) <= now.getTime()) {
      throw new DomainError('CONFLICT', 'quote has expired', { expiresAt: quote.expiresAt });
    }
    // P1-06: re-read the project policy and every item's classification at confirmation time. If
    // the project became internal_only after the quote was built, or a route is no longer allowed,
    // the whole quote is blocked and must be re-quoted.
    const policy = await getProjectPolicy(tx, input.projectId);
    if (quote.policyVersion !== policy.policyVersion) {
      throw new DomainError('CONFLICT', 'project policy changed since the quote was created', {
        code: 'POLICY_CHANGED', quotePolicyVersion: quote.policyVersion, currentPolicyVersion: policy.policyVersion, egressPolicy: policy.egressPolicy,
      });
    }
    for (const item of quote.items) {
      if (item.routeClassificationId === null) {
        throw new DomainError('FORBIDDEN', 'quote items must reference a classified route', { code: 'ROUTE_UNCLASSIFIED', routeId: item.route });
      }
      const cls = await tx.query<{ id: string; zone: string; channel_id: string; region: string }>('SELECT id, zone, channel_id, region FROM route_classification WHERE id = ?', [item.routeClassificationId]);
      const classification = cls.rows[0];
      if (!classification) {
        throw new DomainError('CONFLICT', 'route classification no longer exists', { code: 'ROUTE_UNCLASSIFIED', routeId: item.route });
      }
      if (classification.zone !== item.zone) {
        throw new DomainError('CONFLICT', 'route classification changed since the quote was created', { code: 'ROUTE_ZONE_MISMATCH', routeId: item.route });
      }
      if (policy.egressPolicy === 'internal_only' && classification.zone !== 'internal') {
        throw new DomainError('FORBIDDEN', 'project is internal_only; external routes are blocked', {
          code: 'EGRESS_BLOCKED', projectId: input.projectId, egressPolicy: policy.egressPolicy, policyVersion: policy.policyVersion,
          routeId: item.route, channelId: classification.channel_id, zone: classification.zone,
        });
      }
    }
    const budgetLimit = toNumber(project.rows[0]?.budget_limit ?? 0);
    const committed = await committedBudget(tx, input.projectId);
    const available = budgetLimit - committed;
    if (quote.reserveCeiling > available) {
      throw new DomainError('BUDGET_EXCEEDED', 'reserve exceeds available project budget', {
        required: quote.reserveCeiling,
        available,
        budgetLimit,
        committed,
      });
    }

    const reservationId = randomUUID();
    if (quote.reserveCeiling <= 0) {
      // budget_reservation.amount must be positive; a zero-cost quote needs no hold and cannot be confirmed here.
      throw new DomainError('VALIDATION_FAILED', 'quote has a zero reserve ceiling and needs no reservation', { reserveCeiling: quote.reserveCeiling });
    }
    await tx.query(
      'INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount) VALUES (?, ?, ?, ?, ?)',
      [reservationId, input.projectId, input.quoteId, input.idempotencyKey, quote.reserveCeiling],
    );
    await tx.query("UPDATE quote SET status = 'confirmed', reserved_amount = ? WHERE id = ?", [quote.reserveCeiling, input.quoteId]);
    await appendLedgerInternal(tx, {
      projectId: input.projectId,
      reservationId,
      quoteId: input.quoteId,
      entryType: 'reserve',
      amount: quote.reserveCeiling,
      note: 'quote confirmed, reserved ceiling ' + quote.reserveCeiling,
    });
    const created = await tx.query<ReservationRow>('SELECT * FROM budget_reservation WHERE id = ?', [reservationId]);
    return { reservation: mapReservation(created.rows[0] as ReservationRow), replayed: false };
  });
}

/**
 * Settles a held reservation: retires the hold (if any is still held) and books the actual
 * supplier charge. The actual amount may differ from the hold (overage is recorded truthfully).
 * Repeating with the same actual amount returns the reservation; a different amount conflicts.
 */
export async function settleReservation(
  db: Database,
  input: { reservationId: string; projectId: string; actualAmount: number; note?: string },
): Promise<SettleResult> {
  if (!nonEmpty(input.reservationId)) throw new DomainError('VALIDATION_FAILED', 'reservationId is required');
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (!isSafeInt(input.actualAmount) || input.actualAmount < 0) {
    throw new DomainError('VALIDATION_FAILED', 'actualAmount must be a non-negative integer');
  }
  const rowLock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
  return db.transaction(async (tx) => {
    const found = await tx.query<ReservationRow>('SELECT * FROM budget_reservation WHERE id = ?' + rowLock, [input.reservationId]);
    const row = found.rows[0];
    if (!row || row.project_id !== input.projectId) {
      throw new DomainError('NOT_FOUND', 'reservation not found', { reservationId: input.reservationId });
    }
    const reservation = mapReservation(row);
    if (reservation.status === 'settled') {
      if (reservation.settledAmount === input.actualAmount) return { reservation, replayed: true };
      throw new DomainError('CONFLICT', 'reservation was already settled with another amount', {
        settledAmount: reservation.settledAmount,
        actualAmount: input.actualAmount,
      });
    }
    if (reservation.status !== 'held') {
      throw new DomainError('CONFLICT', `reservation is ${reservation.status}`, { status: reservation.status });
    }
    if (reservation.amount > 0) {
      await appendLedgerInternal(tx, {
        projectId: reservation.projectId,
        reservationId: reservation.id,
        quoteId: reservation.quoteId,
        entryType: 'release',
        amount: -reservation.amount,
        note: 'retire hold ' + reservation.amount,
      });
    }
    if (input.actualAmount > 0) {
      await appendLedgerInternal(tx, {
        projectId: reservation.projectId,
        reservationId: reservation.id,
        quoteId: reservation.quoteId,
        entryType: 'settle',
        amount: input.actualAmount,
        note: input.note ?? 'actual supplier charge ' + input.actualAmount,
      });
    }
    await tx.query("UPDATE budget_reservation SET status = 'settled', settled_amount = ? WHERE id = ?", [input.actualAmount, reservation.id]);
    const updated = await tx.query<ReservationRow>('SELECT * FROM budget_reservation WHERE id = ?', [reservation.id]);
    return { reservation: mapReservation(updated.rows[0] as ReservationRow), replayed: false };
  });
}

/** Releases the remaining held amount (e.g. cancelled before dispatch). Settled/released is a no-op replay. */
export async function releaseReservation(
  db: Database,
  input: { reservationId: string; projectId: string; note?: string },
): Promise<ReservationRecord> {
  if (!nonEmpty(input.reservationId) || !nonEmpty(input.projectId)) {
    throw new DomainError('VALIDATION_FAILED', 'reservationId and projectId are required');
  }
  const rowLock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
  return db.transaction(async (tx) => {
    const found = await tx.query<ReservationRow>('SELECT * FROM budget_reservation WHERE id = ?' + rowLock, [input.reservationId]);
    const row = found.rows[0];
    if (!row || row.project_id !== input.projectId) {
      throw new DomainError('NOT_FOUND', 'reservation not found', { reservationId: input.reservationId });
    }
    const reservation = mapReservation(row);
    if (reservation.status === 'released') return reservation;
    if (reservation.status !== 'held') {
      throw new DomainError('CONFLICT', `reservation is ${reservation.status}`, { status: reservation.status });
    }
    await appendLedgerInternal(tx, {
      projectId: reservation.projectId,
      reservationId: reservation.id,
      quoteId: reservation.quoteId,
      entryType: 'release',
      amount: -reservation.amount,
      note: input.note ?? 'reservation released',
    });
    await tx.query("UPDATE budget_reservation SET status = 'released' WHERE id = ?", [reservation.id]);
    return { ...reservation, status: 'released' };
  });
}

export async function appendLedgerInternal(
  tx: DbExecutor,
  entry: {
    projectId: string;
    reservationId?: string | null;
    quoteId?: string | null;
    entryType: LedgerEntryType;
    amount: number;
    currency?: string;
    note?: string;
    id?: string;
  },
): Promise<void> {
  await tx.query(
    'INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, currency, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      entry.id ?? randomUUID(),
      entry.projectId,
      entry.reservationId ?? null,
      entry.quoteId ?? null,
      entry.entryType,
      entry.amount,
      entry.currency ?? 'CNY',
      entry.note ?? '',
    ],
  );
}

async function committedBudget(tx: DbExecutor, projectId: string): Promise<number> {
  const row = await tx.query<{ total: number | string | null }>('SELECT SUM(amount) AS total FROM ledger_entry WHERE project_id = ?', [projectId]);
  return toNumber(row.rows[0]?.total ?? 0);
}

/** Budget summary derived from the ledger and project limit. */
export async function getBudgetSummary(db: DbExecutor, projectId: string): Promise<BudgetSummary> {
  const project = await db.query<{ budget_limit: number | string }>('SELECT budget_limit FROM project WHERE id = ?', [projectId]);
  if (project.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId });
  const budgetLimit = toNumber(project.rows[0]?.budget_limit ?? 0);
  const byType = await db.query<{ entry_type: string; total: number | string | null }>(
    'SELECT entry_type, SUM(amount) AS total FROM ledger_entry WHERE project_id = ? GROUP BY entry_type',
    [projectId],
  );
  let held = 0;
  let spent = 0;
  let disputed = 0;
  let committed = 0;
  for (const row of byType.rows) {
    const total = toNumber(row.total ?? 0);
    committed += total;
    if (row.entry_type === 'reserve' || row.entry_type === 'release') held += total;
    else if (row.entry_type === 'settle' || row.entry_type === 'refund') spent += total;
    else if (row.entry_type === 'dispute') disputed += total;
  }
  return { projectId, budgetLimit, committed, held, spent, disputed, available: budgetLimit - committed };
}

/** Manual ledger entries: refund (negative), dispute (positive), adjust (non-zero either sign). */
export async function postLedgerEntry(
  db: Database,
  input: {
    projectId: string;
    reservationId?: string | null;
    quoteId?: string | null;
    entryType: 'refund' | 'dispute' | 'adjust';
    amount: number;
    currency?: string;
    note?: string;
  },
): Promise<LedgerEntryRecord> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (!isSafeInt(input.amount) || input.amount === 0) {
    throw new DomainError('VALIDATION_FAILED', 'amount must be a non-zero integer');
  }
  if (input.entryType === 'refund' && input.amount > 0) {
    throw new DomainError('VALIDATION_FAILED', 'refund amount must be negative (frees committed budget)');
  }
  if (input.entryType === 'dispute' && input.amount < 0) {
    throw new DomainError('VALIDATION_FAILED', 'dispute amount must be positive (commits budget pending reconciliation)');
  }
  if (input.entryType !== 'refund' && input.entryType !== 'dispute' && input.entryType !== 'adjust') {
    throw new DomainError('VALIDATION_FAILED', 'entryType must be refund, dispute or adjust');
  }
  const currency = input.currency ?? 'CNY';
  if (!/^[A-Za-z]{3}$/.test(currency)) {
    throw new DomainError('VALIDATION_FAILED', 'currency must be a 3-letter code');
  }
  // P5-03: a manual budget adjustment/dispute/refund must carry a human-readable audit note so
  // every budget change has traceable justification (no unaudited spend/credit).
  if (typeof input.note !== 'string' || input.note.trim().length === 0 || input.note.length > 500) {
    throw new DomainError('VALIDATION_FAILED', 'note is required for a manual ledger entry (1-500 characters)', { field: 'note' });
  }
  return db.transaction(async (tx) => {
    await requireProject(tx, input.projectId);
    const mixed = await tx.query<{ currency: string }>('SELECT DISTINCT currency FROM ledger_entry WHERE project_id = ?', [input.projectId]);
    if (mixed.rows.some((row) => row.currency !== currency)) {
      throw new DomainError('VALIDATION_FAILED', 'project ledger already uses another currency', { currency, existing: mixed.rows.map((r) => r.currency) });
    }
    if (input.reservationId) {
      const res = await tx.query<{ project_id: string }>('SELECT project_id FROM budget_reservation WHERE id = ?', [input.reservationId]);
      if (res.rows.length === 0) throw new DomainError('NOT_FOUND', 'reservation not found', { reservationId: input.reservationId });
      if (res.rows[0]?.project_id !== input.projectId) {
        throw new DomainError('VALIDATION_FAILED', 'reservation belongs to another project', { reservationId: input.reservationId });
      }
    }
    if (input.quoteId) {
      const quote = await tx.query<{ project_id: string }>('SELECT project_id FROM quote WHERE id = ?', [input.quoteId]);
      if (quote.rows.length === 0) throw new DomainError('NOT_FOUND', 'quote not found', { quoteId: input.quoteId });
      if (quote.rows[0]?.project_id !== input.projectId) {
        throw new DomainError('VALIDATION_FAILED', 'quote belongs to another project', { quoteId: input.quoteId });
      }
      if (input.reservationId) {
        const resQuote = await tx.query<{ quote_id: string }>('SELECT quote_id FROM budget_reservation WHERE id = ?', [input.reservationId]);
        if (resQuote.rows[0] && resQuote.rows[0].quote_id !== input.quoteId) {
          throw new DomainError('VALIDATION_FAILED', 'quote does not match the reservation', { quoteId: input.quoteId, reservationQuote: resQuote.rows[0].quote_id });
        }
      }
    }
    if (input.entryType === 'refund' && input.reservationId) {
      const res = await tx.query<{ status: string; settled_amount: number | string | null }>('SELECT status, settled_amount FROM budget_reservation WHERE id = ?', [input.reservationId]);
      const settled = res.rows[0];
      if (!settled || settled.status !== 'settled') {
        throw new DomainError('VALIDATION_FAILED', 'refund requires a settled reservation', { reservationId: input.reservationId });
      }
      const settledAmount = toNumber(settled.settled_amount ?? 0);
      const refunds = await tx.query<{ total: number | string | null }>(
        "SELECT SUM(amount) AS total FROM ledger_entry WHERE reservation_id = ? AND entry_type = 'refund'",
        [input.reservationId],
      );
      const alreadyRefunded = Math.abs(toNumber(refunds.rows[0]?.total ?? 0));
      if (alreadyRefunded + Math.abs(input.amount) > settledAmount) {
        throw new DomainError('VALIDATION_FAILED', 'refund exceeds the settled amount', { settledAmount, alreadyRefunded, requested: Math.abs(input.amount) });
      }
    }
    const id = randomUUID();
    await appendLedgerInternal(tx, {
      id,
      projectId: input.projectId,
      reservationId: input.reservationId ?? null,
      quoteId: input.quoteId ?? null,
      entryType: input.entryType,
      amount: input.amount,
      currency,
      note: input.note ?? '',
    });
    const row = await tx.query<LedgerRow>('SELECT * FROM ledger_entry WHERE id = ?', [id]);
    return mapLedger(row.rows[0] as LedgerRow);
  });
}

export async function listLedger(
  db: DbExecutor,
  input: { projectId: string; limit?: number; after?: string },
): Promise<{ entries: LedgerEntryRecord[]; nextCursor: string | null }> {
  const limit = input.limit ?? 50;
  if (!isSafeInt(limit) || limit < 1 || limit > 200) {
    throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  }
  const project = await db.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [input.projectId]);
  if (project.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
  // Offset cursor: entries can share a timestamp (same millisecond on SQLite), so a keyset on
  // (created_at, id) would skip rows; the ledger is append-only and small per project.
  let offset = 0;
  if (input.after !== undefined) {
    if (!/^[0-9]{1,9}$/.test(input.after)) throw new DomainError('VALIDATION_FAILED', 'after must be a cursor from a previous page');
    offset = Number.parseInt(input.after, 10);
  }
  const rows = await db.query<LedgerRow>(
    'SELECT * FROM ledger_entry WHERE project_id = ? ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?',
    [input.projectId, limit + 1, offset],
  );
  const page = rows.rows.slice(0, limit);
  const nextCursor = rows.rows.length > limit ? String(offset + limit) : null;
  return { entries: page.map(mapLedger), nextCursor };
}
