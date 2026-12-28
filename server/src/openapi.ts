/** OpenAPI 3.1 contract served at GET /openapi.json. Kept hand-written so it stays reviewable. */
export function buildOpenApi(version: string) {
  const errorRef = { $ref: '#/components/schemas/ErrorEnvelope' };
  return {
    openapi: '3.1.0',
    info: {
      title: 'Acme AI Studio API',
      version,
      description: 'Private instance API skeleton: health/readiness plus shared error contract. Domain routes arrive with P1-02+.',
    },
    servers: [{ url: '/' }],
    paths: {
      '/health/live': {
        get: {
          operationId: 'getLiveness',
          summary: 'Liveness probe; returns 200 even when the database is unavailable.',
          responses: {
            '200': { description: 'Process is alive', content: { 'application/json': { schema: { $ref: '#/components/schemas/Liveness' } } } },
          },
        },
      },
      '/health/ready': {
        get: {
          operationId: 'getReadiness',
          summary: 'Readiness probe; verifies the database connection when one is configured.',
          responses: {
            '200': { description: 'Ready', content: { 'application/json': { schema: { $ref: '#/components/schemas/Readiness' } } } },
            '503': { description: 'Not ready', content: { 'application/json': { schema: { $ref: '#/components/schemas/Readiness' } } } },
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
          properties: {
            status: { const: 'ok' },
            requestId: { type: 'string' },
          },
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
