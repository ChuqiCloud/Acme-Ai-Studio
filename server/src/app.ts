import { randomBytes, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Database } from './db/database.js';
import type { MediaStore } from './media/store.js';
import type { SecretBox } from './secrets.js';
import { createSecretBoxFromEnv } from './secrets.js';
import { SERVER_VERSION, type ClientPolicy } from './config.js';
import { ApiError, errorBody, statusFor } from './errors.js';
import { DomainError } from './domain/errors.js';
import { REDACT_PATHS, scrub, scrubText } from './logging.js';
import { buildOpenApi } from './openapi.js';
import { registerAssetGovernanceRoutes, registerBudgetRoutes, registerChannelRoutes, registerContentRoutes, registerContinuityRoutes, registerContinuityQcRoutes, registerReviewCollabRoutes, registerConversationRoutes, registerEgressRoutes, registerIdentityRoutes, registerImageGenerationRoutes, registerJobRoutes, registerVideoWorkspaceRoutes, registerPairingRoutes, registerVendorContractRoutes, registerVideoRoutes, registerMediaRoutes, registerProjectRoutes, registerProjectBriefRoutes, registerSkillRoutes, registerBookLibraryRoutes, registerWorkspaceMemoryRoutes, registerShotAdoptionRoutes, registerCutTimelineRoutes, registerRenderRoutes, registerReviewRoutes, registerSyncOverviewRoutes, registerOperationsRoutes, registerNleMultitrackRoutes, registerModelCompareRoutes, registerSkillStudioRoutes, registerStoryboardRoutes, registerScriptVersionRoutes, registerImageRefRoutes, registerCharacterDossierRoutes, type OperationsRouteOptions } from './routes/index.js';
import { registerAuthHook } from './auth.js';
import { registerDesktopCors } from './desktop-cors.js';
import type { StreamFn } from '@earendil-works/pi-agent-core';

export type DatabaseCheck = () => Promise<'ok' | 'unavailable'>;

export interface AppOptions {
  version?: string;
  /** P4-05: minimum/latest client versions advertised to desktop and mobile through /health/live. */
  clientPolicy?: ClientPolicy | undefined;
  logLevel?: string;
  /** When omitted, /health/ready reports database: 'not_configured' and the API still starts. */
  checkDatabase?: DatabaseCheck;
  /** When provided, domain routes (P1-07 budget/ledger) are registered and readiness pings it. */
  database?: Database;
  /** Media object store used by the P1-04 upload and derivative routes; required with database. */
  mediaStore?: MediaStore;
  /** P1-05 credential cipher; defaults to ACME_SECRET_KEY or .studio/master.key when omitted. */
  secretBox?: SecretBox;
  logger?: boolean;
  /** Test hook: replaces the Pi provider stream for planning turns (no network). */
  planningStreamFn?: StreamFn;
  /** Test hook: replaces the Pi provider stream for continuity QC vision calls (no network). */
  visionStreamFn?: (model: unknown, context: unknown, options?: unknown) => unknown;
  /** P4-03 test hook: clock used by pairing code issue/claim (defaults to the wall clock). */
  clock?: () => Date;
  /** Test hook: receives every already-scrubbed log line written by the logger. */
  logSink?: { write(line: string): void };
  /** P3-09 render engine overrides (binary paths, process runner for tests). */
  render?: { ffmpegPath?: string | undefined; ffprobePath?: string | undefined; timeoutMs?: number | undefined; runProcess?: import('./domain/render-engine.js').RenderProcessRunner | undefined; mp4Runner?: import('./domain/render.js').RenderServiceOptions['mp4Runner'] | undefined };
  /** P5-04 operations overview overrides (media dir for capacity, backup metadata dir, clock, thresholds). */
  ops?: OperationsRouteOptions;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function buildApp(options: AppOptions = {}): FastifyInstance {
  const version = options.version ?? SERVER_VERSION;
  const sink = options.logSink ?? { write: (line: string) => { process.stdout.write(line); } };
  const loggerOptions = {
    level: options.logLevel ?? 'info',
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    stream: {
      write(line: string) {
        try {
          sink.write(JSON.stringify(scrub(JSON.parse(line))) + '\n');
        } catch {
          sink.write(scrubText(line));
        }
      },
    },
  };
  const serverOptions: FastifyServerOptions = {
    logger: options.logger === false ? false : loggerOptions,
    genReqId(req) {
      const header = req.headers['x-request-id'];
      if (typeof header === 'string' && REQUEST_ID_PATTERN.test(header)) return header;
      return randomUUID();
    },
    logController: new Fastify.LogController({ requestIdLogLabel: 'requestId', disableRequestLogging: true }),
  };
  const app = Fastify(serverOptions);

  app.addHook('onRequest', async (request) => {
    (request as unknown as { startedAt: number }).startedAt = Date.now();
    (request as unknown as { routePattern: string }).routePattern = '';
  });
  app.addHook('onResponse', async (request, reply) => {
    const startedAt = (request as unknown as { startedAt: number }).startedAt ?? Date.now();
    const routePattern = request.routeOptions.url ?? '';
    request.log.info(
      {
        method: request.method,
        route: routePattern || '(unmatched)',
        url: request.url.split('?')[0],
        statusCode: reply.statusCode,
        durationMs: Date.now() - startedAt,
      },
      'request completed',
    );
  });

  app.setErrorHandler((error, request, reply) => {
    const requestId = String(request.id);
    if (error instanceof ApiError) {
      reply.code(error.statusCode).send(errorBody(error.code, error.message, requestId, error.details));
      return;
    }
    if (error instanceof DomainError) {
      reply.code(statusFor(error.code)).send(errorBody(error.code, error.message, requestId, error.details));
      return;
    }
    const status = typeof (error as { statusCode?: number }).statusCode === 'number' ? (error as { statusCode: number }).statusCode : 500;
    if (status === 413) {
      reply.code(413).send(errorBody('PAYLOAD_TOO_LARGE', 'request body is too large', requestId));
      return;
    }
    if (status >= 400 && status < 500) {
      reply.code(400).send(errorBody('VALIDATION_FAILED', 'request is invalid', requestId));
      return;
    }
    request.log.error({ err: { name: (error as Error).name, code: (error as { code?: string }).code } }, 'unhandled error');
    reply.code(500).send(errorBody('INTERNAL_ERROR', 'internal error', requestId));
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send(errorBody('NOT_FOUND', 'route not found', String(request.id)));
  });

  app.get('/health/live', async (request) => ({
    status: 'ok' as const,
    version,
    requestId: String(request.id),
    ...(options.clientPolicy === undefined ? {} : { clientPolicy: options.clientPolicy }),
  }));

  app.get('/health/ready', async (request, reply) => {
    const requestId = String(request.id);
    let database: 'ok' | 'not_configured' | 'unavailable' = 'not_configured';
    const check = options.checkDatabase ?? (options.database ? () => options.database!.ping() : undefined);
    if (check) {
      try {
        database = await check();
      } catch {
        database = 'unavailable';
      }
    }
    const ready = database === 'ok' || database === 'not_configured';
    reply.code(ready ? 200 : 503);
    return { status: ready ? ('ready' as const) : ('not_ready' as const), checks: { database }, requestId };
  });

  app.get('/openapi.json', async () => buildOpenApi(version));

  if (options.database) {
    // P4-02: the Tauri desktop shell calls this API cross-origin from its own WebView origin.
    registerDesktopCors(app);
    // P1-02: every /v1 route below requires an active session unless explicitly public.
    registerAuthHook(app, options.database);
    registerIdentityRoutes(app, options.database);
    registerPairingRoutes(app, options.database, options.clock);
    registerProjectRoutes(app, options.database, options.mediaStore);
    registerContentRoutes(app, options.database);
    if (options.mediaStore) registerMediaRoutes(app, options.database, options.mediaStore);
    registerBudgetRoutes(app, options.database);
    registerJobRoutes(app, options.database);
    const secretBox = options.secretBox ?? (process.env.ACME_SECRET_KEY ? createSecretBoxFromEnv() : createSecretBoxFromEnv({ key: randomBytes(32) }));
    registerChannelRoutes(app, options.database, secretBox);
    registerEgressRoutes(app, options.database);
    registerAssetGovernanceRoutes(app, options.database);
    registerImageGenerationRoutes(app, options.database);
    registerVideoRoutes(app, options.database, secretBox);
    registerVideoWorkspaceRoutes(app, options.database);
    registerShotAdoptionRoutes(app, options.database);
    registerCutTimelineRoutes(app, options.database);
    registerRenderRoutes(app, options.database, {
      ...(options.mediaStore === undefined ? {} : { mediaStore: options.mediaStore }),
      ...(options.render ?? {}),
    });
    registerReviewRoutes(app, options.database, options.mediaStore);
    registerVendorContractRoutes(app, options.database, secretBox);
    registerSkillRoutes(app, options.database);
    registerBookLibraryRoutes(app, options.database, options.mediaStore);
    registerWorkspaceMemoryRoutes(app, options.database);
    registerContinuityRoutes(app, options.database);
    registerContinuityQcRoutes(app, options.database, {
      ...(secretBox === undefined ? {} : { secretBox }),
      ...(options.mediaStore === undefined ? {} : { mediaStore: options.mediaStore }),
      ...(options.planningStreamFn === undefined ? {} : { planningStreamFn: options.planningStreamFn }),
      ...(options.visionStreamFn === undefined ? {} : { visionStreamFn: options.visionStreamFn }),
    });
    registerReviewCollabRoutes(app, options.database);
    registerNleMultitrackRoutes(app, options.database, options.mediaStore);
    registerModelCompareRoutes(app, options.database, options.mediaStore);
    registerSkillStudioRoutes(app, options.database);
    registerStoryboardRoutes(app, options.database);
    registerScriptVersionRoutes(app, options.database);
    registerImageRefRoutes(app, options.database);
    registerCharacterDossierRoutes(app, options.database, {
      ...(options.mediaStore ? { mediaStore: options.mediaStore } : {}),
      ...(options.render?.ffmpegPath ? { ffmpegPath: options.render.ffmpegPath } : {}),
    });
    registerSyncOverviewRoutes(app, options.database, options.mediaStore);
    const opsMediaDir = options.ops?.mediaStorageDir ?? (typeof (options.mediaStore as unknown as { rootDir?: unknown } | undefined)?.rootDir === 'string' ? (options.mediaStore as unknown as { rootDir: string }).rootDir : null);
    registerOperationsRoutes(app, options.database, { ...(options.ops ?? {}), mediaStorageDir: opsMediaDir });
    registerConversationRoutes(app, options.database, secretBox, {
      ...(options.planningStreamFn === undefined ? {} : { planningStreamFn: options.planningStreamFn }),
      ...(options.visionStreamFn === undefined ? {} : { visionStreamFn: options.visionStreamFn }),
      ...(options.mediaStore === undefined ? {} : { mediaStore: options.mediaStore }),
    });
    registerProjectBriefRoutes(app, options.database, secretBox, {
      ...(options.planningStreamFn === undefined ? {} : { planningStreamFn: options.planningStreamFn }),
      ...(options.mediaStore === undefined ? {} : { mediaStore: options.mediaStore }),
    });
  }

  return app;
}
