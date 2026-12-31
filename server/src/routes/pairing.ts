import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  claimPairingCode,
  createPairingCode,
  formatPairingCode,
  listPairingCodes,
} from '../domain/pairing.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * P4-03 pairing claim throttle (in-memory sliding window per client address). A six-character
 * code has ~8.9e8 combinations, so without a guess limit a fast caller could enumerate codes
 * while one is pending. Failures are counted per address; a successful claim clears the counter.
 * The window is small and fixed so tests can drive it with an injected clock.
 */
export interface ClaimThrottle {
  allow(address: string, nowMs: number): boolean;
  recordFailure(address: string, nowMs: number): void;
  clear(address: string): void;
}

export function createClaimThrottle(maxFailures = 20, windowMs = 60_000): ClaimThrottle {
  const failures = new Map<string, number[]>();
  return {
    allow(address, nowMs) {
      const list = failures.get(address);
      if (list === undefined) return true;
      const cutoff = nowMs - windowMs;
      while (list.length > 0 && (list[0] as number) <= cutoff) list.shift();
      if (list.length === 0) {
        failures.delete(address);
        return true;
      }
      return list.length < maxFailures;
    },
    recordFailure(address, nowMs) {
      const list = failures.get(address) ?? [];
      list.push(nowMs);
      failures.set(address, list);
      if (failures.size > 4096) {
        // Bound memory: drop the oldest inserted address.
        const first = failures.keys().next().value;
        if (typeof first === 'string') failures.delete(first);
      }
    },
    clear(address) {
      failures.delete(address);
    },
  };
}

function clientAddress(request: FastifyRequest): string {
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.ip || request.socket?.remoteAddress || 'unknown';
}

/**
 * P4-03 device pairing routes:
 * - POST /v1/auth/pairing-codes         signed-in user creates a one-time code (shown as QR + 6 chars)
 * - GET  /v1/auth/pairing-codes         the caller's own pairing rows with status (never the code)
 * - GET  /v1/auth/pairing-codes/:id     status of one of the caller's pairing rows
 * - POST /v1/auth/pairing/claim         public: the phone exchanges a code for a revocable session
 */
export function registerPairingRoutes(app: FastifyInstance, database: Database, clock: () => Date = () => new Date()): void {
  const throttle = createClaimThrottle();

  app.post('/v1/auth/pairing-codes', async (request, reply) => {
    const actor = requireActor(request);
    const raw = request.body;
    const body = raw === undefined || raw === null ? {} : bodyObject(raw);
    const created = await createPairingCode(database, actor, {
      ...(body.ttlMs === undefined ? {} : { ttlMs: body.ttlMs as number }),
      now: clock(),
    });
    reply.code(201);
    return {
      pairing: {
        id: created.id,
        code: created.code,
        displayCode: formatPairingCode(created.code),
        createdAt: created.createdAt,
        expiresAt: created.expiresAt,
      },
    };
  });

  app.get('/v1/auth/pairing-codes', async (request) => {
    const actor = requireActor(request);
    return { pairings: await listPairingCodes(database, actor) };
  });

  app.get('/v1/auth/pairing-codes/:pairingId', async (request) => {
    const actor = requireActor(request);
    const { pairingId } = request.params as { pairingId: string };
    const all = await listPairingCodes(database, actor, 100);
    const found = all.find((row) => row.id === pairingId);
    if (found === undefined) throw new DomainError('NOT_FOUND', 'pairing code not found', { pairingId });
    return { pairing: found };
  });

  app.post('/v1/auth/pairing/claim', async (request) => {
    const address = clientAddress(request);
    const nowMs = clock().getTime();
    if (!throttle.allow(address, nowMs)) {
      throw new DomainError('RATE_LIMITED', 'too many failed pairing attempts; wait a minute and retry', { code: 'PAIRING_RATE_LIMITED', windowMs: 60_000 });
    }
    const body = bodyObject(request.body);
    try {
      const result = await claimPairingCode(database, {
        code: body.code,
        ...(body.deviceName === undefined ? {} : { deviceName: body.deviceName }),
        ...(body.platform === undefined ? {} : { platform: body.platform }),
        sessionTtlMs: 90 * 24 * 60 * 60 * 1000,
        now: clock(),
      });
      throttle.clear(address);
      return result;
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
        throttle.recordFailure(address, nowMs);
      }
      throw error;
    }
  });
}
