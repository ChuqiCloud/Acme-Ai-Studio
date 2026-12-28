import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { DomainError } from '../domain/errors.js';
import {
  confirmQuote,
  createQuote,
  getBudgetSummary,
  getQuoteRecord,
  listLedger,
  postLedgerEntry,
  releaseReservation,
  settleReservation,
} from '../domain/budget.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function idempotencyKeyFrom(headers: Record<string, unknown>, body: Record<string, unknown>): string {
  const raw = headers['idempotency-key'] ?? body.idempotencyKey;
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (typeof key !== 'string' || key.trim().length === 0 || key.length > 200) {
    throw new DomainError('VALIDATION_FAILED', 'Idempotency-Key header is required');
  }
  return key.trim();
}

/** P1-07 budget, reservations and append-only ledger routes. */
export function registerBudgetRoutes(app: FastifyInstance, database: Database): void {
  app.post('/v1/projects/:projectId/quotes', async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const quote = await createQuote(database, {
      projectId,
      digest: body.digest as string,
      rateVersion: body.rateVersion as string,
      expiresAt: body.expiresAt as string,
      ...(body.reserveCeiling === undefined ? {} : { reserveCeiling: body.reserveCeiling as number }),
      items: body.items as never,
    });
    reply.code(201);
    return quote;
  });

  app.get('/v1/quotes/:quoteId', async (request) => {
    const { quoteId } = request.params as { quoteId: string };
    return getQuoteRecord(database, quoteId);
  });

  app.post('/v1/projects/:projectId/budget/confirm', async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    if (typeof body.quoteId !== 'string') throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
    const idempotencyKey = idempotencyKeyFrom(request.headers as Record<string, unknown>, body);
    const result = await confirmQuote(database, { projectId, quoteId: body.quoteId, idempotencyKey });
    reply.code(result.replayed ? 200 : 201);
    return result;
  });

  app.post('/v1/projects/:projectId/reservations/:reservationId/settle', async (request) => {
    const { projectId, reservationId } = request.params as { projectId: string; reservationId: string };
    const body = bodyObject(request.body);
    return settleReservation(database, {
      projectId,
      reservationId,
      actualAmount: body.actualAmount as number,
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
  });

  app.post('/v1/projects/:projectId/reservations/:reservationId/release', async (request) => {
    const { projectId, reservationId } = request.params as { projectId: string; reservationId: string };
    const raw = request.body;
    const note = typeof raw === 'object' && raw !== null && typeof (raw as { note?: unknown }).note === 'string' ? (raw as { note: string }).note : undefined;
    return releaseReservation(database, { projectId, reservationId, ...(note === undefined ? {} : { note }) });
  });

  app.get('/v1/projects/:projectId/budget', async (request) => {
    const { projectId } = request.params as { projectId: string };
    return getBudgetSummary(database, projectId);
  });

  app.get('/v1/projects/:projectId/ledger', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    const limitRaw = query.limit;
    const limit = limitRaw === undefined ? 50 : Number.parseInt(String(limitRaw), 10);
    if (!Number.isFinite(limit)) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer');
    const after = typeof query.after === 'string' && query.after.length > 0 ? query.after : undefined;
    return listLedger(database, { projectId, limit, ...(after === undefined ? {} : { after }) });
  });

  app.post('/v1/projects/:projectId/ledger', async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const entry = await postLedgerEntry(database, {
      projectId,
      entryType: body.entryType as 'refund' | 'dispute' | 'adjust',
      amount: body.amount as number,
      ...(body.reservationId === undefined ? {} : { reservationId: body.reservationId as string | null }),
      ...(body.quoteId === undefined ? {} : { quoteId: body.quoteId as string | null }),
      ...(body.currency === undefined ? {} : { currency: body.currency as string }),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
    reply.code(201);
    return entry;
  });
}
