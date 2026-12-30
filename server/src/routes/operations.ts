import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { requireInstanceAdmin } from '../domain/identity.js';
import { getOperationsOverview, type OperationsOptions, type OpsThresholds } from '../domain/operations.js';

export interface OperationsRouteOptions {
  mediaStorageDir?: string | null;
  backupDir?: string | null;
  now?: () => Date;
  thresholds?: Partial<OpsThresholds>;
}

/**
 * P5-04 operations baseline routes: instance administrators only (never exposed to project
 * members, because queue state, ledger risk and host capacity span all tenants).
 */
export function registerOperationsRoutes(app: FastifyInstance, database: Database, routeOptions: OperationsRouteOptions = {}): void {
  app.get('/v1/admin/operations/overview', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const q = request.query as Record<string, unknown>;
    // Optional query overrides for ad-hoc SLO exploration in the dashboard.
    const overrides: Partial<OpsThresholds> = { ...(routeOptions.thresholds ?? {}) };
    const numParam = (key: string, target: keyof OpsThresholds): void => {
      const raw = q[key];
      if (raw === undefined) return;
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) overrides[target] = n;
    };
    numParam('queueLagP95Ms', 'queueLagP95Ms');
    numParam('queueBacklogMax', 'queueBacklogMax');
    numParam('pendingReviewCountMax', 'pendingReviewCountMax');
    numParam('backupWarnHours', 'backupWarnHours');
    numParam('backupCriticalHours', 'backupCriticalHours');

    const opts: OperationsOptions = {
      mediaStorageDir: routeOptions.mediaStorageDir ?? null,
      stateDir: routeOptions.backupDir ?? null,
      thresholds: overrides,
      ...(routeOptions.now !== undefined ? { now: routeOptions.now() } : {}),
    };
    return getOperationsOverview(database, opts);
  });
}
