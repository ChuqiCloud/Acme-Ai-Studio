/** OpenAPI 3.1 contract served at GET /openapi.json. Kept hand-written so it stays reviewable. */
export function buildOpenApi(version: string) {
  const errorRef = { $ref: '#/components/schemas/ErrorEnvelope' };
  const json = (schema: string) => ({ 'application/json': { schema: { $ref: '#/components/schemas/' + schema } } });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Acme AI Studio API',
      version,
      description: 'Private instance API: health/readiness, shared error contract, and P1-07 budget, reservations and append-only ledger.',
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
