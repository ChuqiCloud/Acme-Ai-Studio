/** OpenAPI 3.1 contract served at GET /openapi.json. Kept hand-written so it stays reviewable. */
export function buildOpenApi(version: string) {
  const errorRef = { $ref: '#/components/schemas/ErrorEnvelope' };
  const json = (schema: string) => ({ 'application/json': { schema: { $ref: '#/components/schemas/' + schema } } });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Acme AI Studio API',
      version,
      description: 'Private instance API: health/readiness, shared error contract, P1-07 budget/ledger, and P1-08 durable jobs and outbox.',
    },
    servers: [{ url: '/' }],
    paths: {
      '/health/live': {
        get: {
          operationId: 'getLiveness',
          summary: 'Liveness probe; returns 200 even when the database is unavailable.',
          responses: {
            '200': { description: 'Process is alive', content: json('Liveness') },
          },
        },
      },
      '/health/ready': {
        get: {
          operationId: 'getReadiness',
          summary: 'Readiness probe; verifies the database connection when one is configured.',
          responses: {
            '200': { description: 'Ready', content: json('Readiness') },
            '503': { description: 'Not ready', content: json('Readiness') },
          },
        },
      },
      '/v1/projects/{projectId}/quotes': {
        post: {
          operationId: 'createQuote',
          summary: 'Create an open quote with itemized integer amounts. Quotes never reserve budget.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateQuoteRequest') },
          responses: {
            '201': { description: 'Quote created', content: json('Quote') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Project or shot not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/quotes/{quoteId}': {
        get: {
          operationId: 'getQuote',
          parameters: [{ name: 'quoteId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Quote with items', content: json('Quote') },
            '404': { description: 'Quote not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/budget/confirm': {
        post: {
          operationId: 'confirmQuote',
          summary: 'Confirm a quote once and reserve its ceiling. Idempotency-Key replays return the same reservation.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 200 } },
          ],
          requestBody: { required: true, content: json('ConfirmQuoteRequest') },
          responses: {
            '201': { description: 'Reservation created', content: json('ConfirmResult') },
            '200': { description: 'Same key and quote replayed', content: json('ConfirmResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
            '409': { description: 'Quote expired, consumed or key reused', content: json('ErrorEnvelope') },
            '422': { description: 'Insufficient available budget', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/reservations/{reservationId}/settle': {
        post: {
          operationId: 'settleReservation',
          summary: 'Retire the hold and book the actual supplier charge. Replays with the same amount are idempotent.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'reservationId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('SettleRequest') },
          responses: {
            '200': { description: 'Reservation settled or already settled with the same amount', content: json('SettleResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
            '409': { description: 'Reservation not held or settled with another amount', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/reservations/{reservationId}/release': {
        post: {
          operationId: 'releaseReservation',
          summary: 'Release the remaining held amount. Releasing a released reservation is a no-op replay.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'reservationId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Reservation released', content: json('Reservation') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
            '409': { description: 'Reservation not held', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/budget': {
        get: {
          operationId: 'getBudget',
          summary: 'Budget summary derived from the append-only ledger.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Budget summary', content: json('BudgetSummary') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/ledger': {
        get: {
          operationId: 'listLedger',
          summary: 'List append-only ledger entries oldest first; use nextCursor as after for the next page.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
            { name: 'after', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Ledger page', content: json('LedgerPage') },
            '400': { description: 'Invalid cursor or limit', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'postLedgerEntry',
          summary: 'Append a manual refund (negative), dispute (positive) or adjust (non-zero) entry.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('ManualLedgerEntry') },
          responses: {
            '201': { description: 'Entry appended', content: json('LedgerEntry') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Project, reservation or quote not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/jobs': {
        get: {
          operationId: 'listJobs',
          summary: 'List project jobs newest first; filter by state; use nextCursor as after for the next page.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'state', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
            { name: 'after', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Job page', content: json('JobPage') },
            '400': { description: 'Invalid filter or cursor', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'enqueueJob',
          summary: 'Create a queued job and its transactional outbox wakeup row in one transaction. Same project + idempotencyKey + input replays; different input conflicts.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('EnqueueJobRequest') },
          responses: {
            '201': { description: 'Job queued', content: json('EnqueueJobResult') },
            '200': { description: 'Same key and input replayed', content: json('EnqueueJobResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Project or reservation not found', content: json('ErrorEnvelope') },
            '409': { description: 'Idempotency key reused with another input', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/jobs/{jobId}': {
        get: {
          operationId: 'getJob',
          summary: 'Read a job with its submission attempts.',
          parameters: [{ name: 'jobId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Job with attempts', content: json('JobWithAttempts') },
            '404': { description: 'Job not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/jobs/{jobId}/cancel': {
        post: {
          operationId: 'cancelJob',
          summary: 'Cancel a queued job that has not been dispatched. Dispatched or acceptance_unknown jobs are conflicts.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'jobId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: false, content: json('CancelJobRequest') },
          responses: {
            '200': { description: 'Job cancelled', content: json('Job') },
            '404': { description: 'Job not found', content: json('ErrorEnvelope') },
            '409': { description: 'Job already dispatched or acceptance is unknown', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/jobs/{jobId}/reconcile': {
        post: {
          operationId: 'reconcileJob',
          summary: 'Resolve an acceptance_unknown job: adopt a remote id, mark not accepted (requeue), or close as failed.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'jobId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('ReconcileJobRequest') },
          responses: {
            '200': { description: 'Job resolved', content: json('Job') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Job not found', content: json('ErrorEnvelope') },
            '409': { description: 'Job is not acceptance_unknown or remote id is already attached elsewhere', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/jobs/recover': {
        post: {
          operationId: 'recoverExpiredJobLeases',
          summary: 'Sweep expired worker leases. Submitting jobs park as acceptance_unknown; accepted/collecting jobs become due again.',
          requestBody: { required: false, content: json('RecoverRequest') },
          responses: { '200': { description: 'Recovery summary', content: json('RecoverResult') } },
        },
      },
      '/v1/admin/jobs/cleanup': {
        post: {
          operationId: 'cleanupJobs',
          summary: 'Prune terminal jobs older than the retention window and dispatched outbox rows.',
          requestBody: { required: false, content: json('CleanupRequest') },
          responses: { '200': { description: 'Cleanup summary', content: json('CleanupResult') } },
        },
      },
      '/v1/admin/outbox': {
        get: {
          operationId: 'listOutbox',
          summary: 'List transactional outbox rows (oldest first); pending=true hides dispatched rows.',
          parameters: [
            { name: 'pending', in: 'query', schema: { type: 'boolean' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
          ],
          responses: { '200': { description: 'Outbox messages', content: json('OutboxList') } },
        },
      },
      '/v1/admin/outbox/{id}': {
        get: {
          operationId: 'getOutboxMessage',
          summary: 'Read one outbox message with delivery state.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Outbox message', content: json('OutboxMessage') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
          },
        },
      },
    },
    components: {
      schemas: {
        Liveness: {
          type: 'object',
          additionalProperties: false,
          required: ['status', 'requestId'],
          properties: { status: { const: 'ok' }, requestId: { type: 'string' } },
        },
        Readiness: {
          type: 'object',
          additionalProperties: false,
          required: ['status', 'checks', 'requestId'],
          properties: {
            status: { enum: ['ready', 'not_ready'] },
            checks: {
              type: 'object',
              additionalProperties: false,
              required: ['database'],
              properties: { database: { enum: ['ok', 'not_configured', 'unavailable'] } },
            },
            requestId: { type: 'string' },
          },
        },
        QuoteItem: {
          type: 'object',
          additionalProperties: false,
          required: ['shotId', 'skillId', 'operation', 'route', 'zone', 'quantity', 'unitAmount'],
          properties: {
            shotId: { type: ['string', 'null'] },
            skillId: { type: 'string' },
            operation: { type: 'string' },
            route: { type: 'string' },
            zone: { enum: ['internal', 'external'] },
            quantity: { type: 'integer', minimum: 1 },
            unitAmount: { type: 'integer', minimum: 0 },
          },
        },
        CreateQuoteRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['digest', 'rateVersion', 'expiresAt', 'items'],
          properties: {
            digest: { type: 'string' },
            rateVersion: { type: 'string' },
            expiresAt: { type: 'string', format: 'date-time' },
            reserveCeiling: { type: 'integer', minimum: 0 },
            items: { type: 'array', minItems: 1, items: { $ref: '#/components/schemas/QuoteItem' } },
          },
        },
        QuoteItemRecord: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'quoteId', 'shotId', 'skillId', 'operation', 'route', 'zone', 'quantity', 'unitAmount', 'amount'],
          properties: {
            id: { type: 'string' },
            quoteId: { type: 'string' },
            shotId: { type: ['string', 'null'] },
            skillId: { type: 'string' },
            operation: { type: 'string' },
            route: { type: 'string' },
            zone: { enum: ['internal', 'external'] },
            quantity: { type: 'integer' },
            unitAmount: { type: 'integer' },
            amount: { type: 'integer' },
          },
        },
        Quote: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'status', 'currency', 'totalAmount', 'reserveCeiling', 'reservedAmount', 'digest', 'rateVersion', 'expiresAt', 'items'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            status: { enum: ['open', 'confirmed', 'expired', 'cancelled'] },
            currency: { type: 'string' },
            totalAmount: { type: 'integer' },
            reserveCeiling: { type: 'integer' },
            reservedAmount: { type: 'integer' },
            digest: { type: 'string' },
            rateVersion: { type: 'string' },
            expiresAt: { type: 'string' },
            items: { type: 'array', items: { $ref: '#/components/schemas/QuoteItemRecord' } },
          },
        },
        ConfirmQuoteRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['quoteId'],
          properties: { quoteId: { type: 'string' } },
        },
        Reservation: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'quoteId', 'idempotencyKey', 'amount', 'status', 'settledAmount'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            quoteId: { type: 'string' },
            idempotencyKey: { type: 'string' },
            amount: { type: 'integer' },
            status: { enum: ['held', 'settled', 'released', 'disputed'] },
            settledAmount: { type: ['integer', 'null'] },
          },
        },
        ConfirmResult: {
          type: 'object',
          additionalProperties: false,
          required: ['reservation', 'replayed'],
          properties: { reservation: { $ref: '#/components/schemas/Reservation' }, replayed: { type: 'boolean' } },
        },
        SettleRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['actualAmount'],
          properties: { actualAmount: { type: 'integer', minimum: 0 }, note: { type: 'string' } },
        },
        SettleResult: {
          type: 'object',
          additionalProperties: false,
          required: ['reservation', 'replayed'],
          properties: { reservation: { $ref: '#/components/schemas/Reservation' }, replayed: { type: 'boolean' } },
        },
        LedgerEntry: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'reservationId', 'quoteId', 'entryType', 'amount', 'currency', 'note', 'createdAt'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            reservationId: { type: ['string', 'null'] },
            quoteId: { type: ['string', 'null'] },
            entryType: { enum: ['reserve', 'settle', 'release', 'refund', 'dispute', 'adjust'] },
            amount: { type: 'integer' },
            currency: { type: 'string' },
            note: { type: 'string' },
            createdAt: { type: 'string' },
          },
        },
        LedgerPage: {
          type: 'object',
          additionalProperties: false,
          required: ['entries', 'nextCursor'],
          properties: { entries: { type: 'array', items: { $ref: '#/components/schemas/LedgerEntry' } }, nextCursor: { type: ['string', 'null'] } },
        },
        ManualLedgerEntry: {
          type: 'object',
          additionalProperties: false,
          required: ['entryType', 'amount'],
          properties: {
            entryType: { enum: ['refund', 'dispute', 'adjust'] },
            amount: { type: 'integer' },
            note: { type: 'string' },
            reservationId: { type: ['string', 'null'] },
            quoteId: { type: ['string', 'null'] },
            currency: { type: 'string' },
          },
        },
        BudgetSummary: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'budgetLimit', 'committed', 'held', 'spent', 'disputed', 'available'],
          properties: {
            projectId: { type: 'string' },
            budgetLimit: { type: 'integer' },
            committed: { type: 'integer' },
            held: { type: 'integer' },
            spent: { type: 'integer' },
            disputed: { type: 'integer' },
            available: { type: 'integer' },
          },
        },
        JobState: {
          enum: ['queued', 'submitting', 'accepted', 'acceptance_unknown', 'collecting', 'succeeded', 'failed', 'rejected', 'cancelled', 'expired'],
        },
        Job: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'reservationId', 'kind', 'idempotencyKey', 'state', 'payload', 'inputDigest', 'attemptNo', 'remoteId', 'resultRef', 'resultChecksum', 'nextRunAt', 'leaseOwner', 'leaseExpiresAt', 'errorCode', 'errorMessage', 'createdAt', 'updatedAt', 'completedAt'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            reservationId: { type: ['string', 'null'] },
            kind: { type: 'string' },
            idempotencyKey: { type: 'string' },
            state: { $ref: '#/components/schemas/JobState' },
            payload: { type: 'object' },
            inputDigest: { type: 'string' },
            attemptNo: { type: 'integer' },
            remoteId: { type: ['string', 'null'] },
            resultRef: { type: ['string', 'null'] },
            resultChecksum: { type: ['string', 'null'] },
            nextRunAt: { type: 'string' },
            leaseOwner: { type: ['string', 'null'] },
            leaseExpiresAt: { type: ['string', 'null'] },
            errorCode: { type: ['string', 'null'] },
            errorMessage: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
            completedAt: { type: ['string', 'null'] },
          },
        },
        JobAttempt: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'jobId', 'attemptNo', 'inputDigest', 'state', 'remoteId', 'errorCode', 'errorMessage', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' },
            jobId: { type: 'string' },
            attemptNo: { type: 'integer' },
            inputDigest: { type: 'string' },
            state: { enum: ['started', 'submitted', 'accepted', 'rejected', 'failed', 'unknown'] },
            remoteId: { type: ['string', 'null'] },
            errorCode: { type: ['string', 'null'] },
            errorMessage: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
        JobWithAttempts: {
          allOf: [
            { $ref: '#/components/schemas/Job' },
            {
              type: 'object',
              additionalProperties: false,
              required: ['attempts'],
              properties: { attempts: { type: 'array', items: { $ref: '#/components/schemas/JobAttempt' } } },
            },
          ],
        },
        JobPage: {
          type: 'object',
          additionalProperties: false,
          required: ['jobs', 'nextCursor'],
          properties: { jobs: { type: 'array', items: { $ref: '#/components/schemas/Job' } }, nextCursor: { type: ['string', 'null'] } },
        },
        EnqueueJobRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['idempotencyKey', 'kind'],
          properties: {
            idempotencyKey: { type: 'string', maxLength: 200 },
            kind: { type: 'string' },
            payload: { type: 'object' },
            inputDigest: { type: 'string' },
            reservationId: { type: ['string', 'null'] },
          },
        },
        EnqueueJobResult: {
          type: 'object',
          additionalProperties: false,
          required: ['job', 'replayed', 'outboxId'],
          properties: {
            job: { $ref: '#/components/schemas/Job' },
            replayed: { type: 'boolean' },
            outboxId: { type: ['string', 'null'] },
          },
        },
        CancelJobRequest: {
          type: 'object',
          additionalProperties: false,
          properties: { reason: { type: 'string' } },
        },
        ReconcileJobRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['resolution'],
          properties: {
            resolution: { enum: ['adopted', 'not_accepted', 'failed'] },
            remoteId: { type: 'string' },
            note: { type: 'string' },
          },
        },
        RecoverRequest: {
          type: 'object',
          additionalProperties: false,
          properties: { now: { type: 'string', format: 'date-time' }, limit: { type: 'integer', minimum: 1, maximum: 1000 } },
        },
        RecoverResult: {
          type: 'object',
          additionalProperties: false,
          required: ['recoveredCount', 'recovered', 'unknownAcceptances'],
          properties: {
            recoveredCount: { type: 'integer' },
            recovered: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['jobId', 'fromState', 'toState'],
                properties: { jobId: { type: 'string' }, fromState: { $ref: '#/components/schemas/JobState' }, toState: { $ref: '#/components/schemas/JobState' } },
              },
            },
            unknownAcceptances: { type: 'integer' },
          },
        },
        CleanupRequest: {
          type: 'object',
          additionalProperties: false,
          properties: {
            now: { type: 'string', format: 'date-time' },
            retentionMs: { type: 'integer', minimum: 0 },
            outboxRetentionMs: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: 10000 },
          },
        },
        CleanupResult: {
          type: 'object',
          additionalProperties: false,
          required: ['jobsDeleted', 'outboxDeleted'],
          properties: { jobsDeleted: { type: 'integer' }, outboxDeleted: { type: 'integer' } },
        },
        OutboxMessage: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'topic', 'payload', 'attempts', 'availableAt', 'claimedBy', 'claimedUntil', 'dispatchedAt', 'lastError', 'dedupeKey', 'createdAt'],
          properties: {
            id: { type: 'string' },
            topic: { type: 'string' },
            payload: {},
            attempts: { type: 'integer' },
            availableAt: { type: ['string', 'null'] },
            claimedBy: { type: ['string', 'null'] },
            claimedUntil: { type: ['string', 'null'] },
            dispatchedAt: { type: ['string', 'null'] },
            lastError: { type: ['string', 'null'] },
            dedupeKey: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
          },
        },
        OutboxList: {
          type: 'object',
          additionalProperties: false,
          required: ['messages'],
          properties: { messages: { type: 'array', items: { $ref: '#/components/schemas/OutboxMessage' } } },
        },
        ErrorEnvelope: {
          type: 'object',
          additionalProperties: false,
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              additionalProperties: false,
              required: ['code', 'message', 'requestId'],
              properties: {
                code: {
                  enum: [
                    'VALIDATION_FAILED', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT',
                    'REQUOTE_REQUIRED', 'BUDGET_EXCEEDED', 'RATE_LIMITED', 'UPSTREAM_UNAVAILABLE', 'INTERNAL_ERROR',
                  ],
                },
                message: { type: 'string' },
                requestId: { type: 'string' },
                details: {},
              },
            },
          },
        },
      },
    },
  };
}
