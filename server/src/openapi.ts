/** OpenAPI 3.1 contract served at GET /openapi.json. Kept hand-written so it stays reviewable. */
export function buildOpenApi(version: string) {
  const errorRef = { $ref: '#/components/schemas/ErrorEnvelope' };
  const json = (schema: string) => ({ 'application/json': { schema: { $ref: '#/components/schemas/' + schema } } });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Acme AI Studio API',
      version,
      description: 'Private instance API: health/readiness, shared error contract, P1-02 identity/sessions/project roles, P1-07 budget/ledger, and P1-08 durable jobs and outbox.',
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
      '/v1/auth/bootstrap': {
        post: {
          operationId: 'bootstrapAdmin',
          summary: 'Create the first instance administrator. Closes itself once any user exists (409).',
          requestBody: { required: true, content: json('BootstrapAdminRequest') },
          responses: {
            '201': { description: 'Administrator created with a session', content: json('AuthResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '409': { description: 'Instance already initialized', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/auth/login': {
        post: {
          operationId: 'login',
          summary: 'Authenticate with username and password; returns a revocable session token, CSRF token and HttpOnly cookie.',
          requestBody: { required: true, content: json('LoginRequest') },
          responses: {
            '200': { description: 'Session created', content: json('AuthResult') },
            '401': { description: 'Invalid credentials', content: json('ErrorEnvelope') },
            '403': { description: 'Account disabled', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/auth/logout': {
        post: {
          operationId: 'logout',
          summary: 'Revoke the current session; subsequent requests with the same token are 401.',
          responses: {
            '200': { description: 'Session revoked', content: json('LogoutResult') },
            '401': { description: 'Authentication required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/auth/me': {
        get: {
          operationId: 'getMe',
          summary: 'Current user, active session and CSRF token.',
          responses: {
            '200': { description: 'Current session', content: json('MeResult') },
            '401': { description: 'Authentication required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/users': {
        get: {
          operationId: 'listUsers',
          summary: 'List instance users (instance administrator only).',
          responses: {
            '200': { description: 'Users', content: json('UserList') },
            '403': { description: 'Administrator role required', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'createUser',
          summary: 'Create an instance user (instance administrator only).',
          requestBody: { required: true, content: json('CreateUserRequest') },
          responses: {
            '201': { description: 'User created', content: json('User') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Administrator role required', content: json('ErrorEnvelope') },
            '409': { description: 'Username taken', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/users/{userId}': {
        get: {
          operationId: 'getUser',
          parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'User', content: json('User') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
          },
        },
        patch: {
          operationId: 'updateUser',
          summary: 'Update display name, instance role or status. Disabling revokes all sessions; the last active admin cannot be demoted or disabled.',
          parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('UpdateUserRequest') },
          responses: {
            '200': { description: 'Updated user', content: json('UpdateUserResult') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
            '409': { description: 'Last active administrator', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/users/{userId}/sessions': {
        get: {
          operationId: 'listUserSessions',
          parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Sessions of the user', content: json('SessionList') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/users/{userId}/revoke-sessions': {
        post: {
          operationId: 'revokeUserSessions',
          summary: 'Revoke every active session of a user.',
          parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Sessions revoked', content: json('RevokeUserSessionsResult') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/sessions/{sessionId}/revoke': {
        post: {
          operationId: 'revokeSession',
          parameters: [{ name: 'sessionId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: false, content: json('RevokeSessionRequest') },
          responses: {
            '200': { description: 'Session revoked', content: json('RevokeSessionResult') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects': {
        get: {
          operationId: 'listProjects',
          summary: 'List only the projects the caller is explicitly a member of.',
          responses: { '200': { description: 'Accessible projects', content: json('ProjectList') } },
        },
        post: {
          operationId: 'createProject',
          summary: 'Create a private project; the caller becomes its owner.',
          requestBody: { required: true, content: json('CreateProjectRequest') },
          responses: {
            '201': { description: 'Project created', content: json('ProjectSummary') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/members': {
        get: {
          operationId: 'listProjectMembers',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Project members', content: json('ProjectMemberList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/members/{userId}': {
        put: {
          operationId: 'putProjectMember',
          summary: 'Add a member or change their project role (owner or instance administrator).',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'userId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('PutProjectMemberRequest') },
          responses: {
            '200': { description: 'Member role updated', content: json('PutProjectMemberResult') },
            '201': { description: 'Member added', content: json('PutProjectMemberResult') },
            '403': { description: 'Cannot manage members', content: json('ErrorEnvelope') },
            '409': { description: 'Cannot demote the last owner', content: json('ErrorEnvelope') },
          },
        },
        delete: {
          operationId: 'removeProjectMember',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'userId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Member removed' },
            '403': { description: 'Cannot manage members', content: json('ErrorEnvelope') },
            '404': { description: 'Member not found', content: json('ErrorEnvelope') },
            '409': { description: 'Cannot remove the last owner', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/events': {
        get: {
          operationId: 'listProjectEvents',
          summary: 'Project-scoped event feed with cursor pagination; non-members get 403.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'after', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
          ],
          responses: {
            '200': { description: 'Events', content: json('ProjectEventList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/files': {
        get: {
          operationId: 'listProjectFiles',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Files', content: json('ProjectFileList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'createProjectFile',
          summary: 'Store an immutable private project file (base64 body, max 4 MiB).',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateProjectFileRequest') },
          responses: {
            '201': { description: 'File stored', content: json('ProjectFile') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Write permission required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/files/{fileId}/content': {
        get: {
          operationId: 'getProjectFileContent',
          summary: 'Download project file bytes. Reviewers may download proxy samples only, never originals.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'fileId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'File bytes' },
            '403': { description: 'Not allowed to download this file', content: json('ErrorEnvelope') },
            '404': { description: 'File not found in this project', content: json('ErrorEnvelope') },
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
        InstanceRole: { type: 'string', enum: ['admin', 'member'] },
        UserStatus: { type: 'string', enum: ['active', 'disabled'] },
        ProjectRole: { type: 'string', enum: ['owner', 'editor', 'reviewer'] },
        User: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'username', 'displayName', 'instanceRole', 'status', 'createdAt', 'updatedAt', 'disabledAt'],
          properties: {
            id: { type: 'string' },
            username: { type: 'string' },
            displayName: { type: 'string' },
            instanceRole: { $ref: '#/components/schemas/InstanceRole' },
            status: { $ref: '#/components/schemas/UserStatus' },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
            disabledAt: { type: ['string', 'null'] },
          },
        },
        Session: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'userId', 'createdAt', 'expiresAt', 'revokedAt', 'revokedReason'],
          properties: {
            id: { type: 'string' },
            userId: { type: 'string' },
            createdAt: { type: 'string' },
            expiresAt: { type: 'string' },
            revokedAt: { type: ['string', 'null'] },
            revokedReason: { type: ['string', 'null'] },
          },
        },
        AuthResult: {
          type: 'object',
          additionalProperties: false,
          required: ['token', 'csrfToken', 'expiresAt', 'user', 'session'],
          properties: {
            token: { type: 'string' },
            csrfToken: { type: 'string' },
            expiresAt: { type: 'string' },
            user: { $ref: '#/components/schemas/User' },
            session: { $ref: '#/components/schemas/Session' },
          },
        },
        BootstrapAdminRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['username', 'password'],
          properties: {
            username: { type: 'string', minLength: 3, maxLength: 32 },
            password: { type: 'string', minLength: 8, maxLength: 200 },
            displayName: { type: 'string', maxLength: 80 },
          },
        },
        LoginRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['username', 'password'],
          properties: { username: { type: 'string' }, password: { type: 'string' } },
        },
        LogoutResult: {
          type: 'object',
          additionalProperties: false,
          required: ['revoked', 'session'],
          properties: { revoked: { const: true }, session: { $ref: '#/components/schemas/Session' } },
        },
        MeResult: {
          type: 'object',
          additionalProperties: false,
          required: ['user', 'session', 'csrfToken'],
          properties: {
            user: { $ref: '#/components/schemas/User' },
            session: { type: 'object', properties: { id: { type: 'string' }, expiresAt: { type: 'string' } } },
            csrfToken: { type: 'string' },
          },
        },
        UserList: {
          type: 'object',
          additionalProperties: false,
          required: ['users'],
          properties: { users: { type: 'array', items: { $ref: '#/components/schemas/User' } } },
        },
        CreateUserRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['username', 'password'],
          properties: {
            username: { type: 'string', minLength: 3, maxLength: 32 },
            password: { type: 'string', minLength: 8, maxLength: 200 },
            displayName: { type: 'string', maxLength: 80 },
            instanceRole: { $ref: '#/components/schemas/InstanceRole' },
          },
        },
        UpdateUserRequest: {
          type: 'object',
          additionalProperties: false,
          properties: {
            displayName: { type: 'string', maxLength: 80 },
            instanceRole: { $ref: '#/components/schemas/InstanceRole' },
            status: { $ref: '#/components/schemas/UserStatus' },
          },
        },
        UpdateUserResult: {
          type: 'object',
          additionalProperties: false,
          required: ['user', 'revokedSessions'],
          properties: { user: { $ref: '#/components/schemas/User' }, revokedSessions: { type: 'integer' } },
        },
        SessionList: {
          type: 'object',
          additionalProperties: false,
          required: ['sessions'],
          properties: { sessions: { type: 'array', items: { $ref: '#/components/schemas/Session' } } },
        },
        RevokeSessionRequest: {
          type: 'object',
          additionalProperties: false,
          properties: { reason: { type: 'string' } },
        },
        RevokeSessionResult: {
          type: 'object',
          additionalProperties: false,
          required: ['session'],
          properties: { session: { $ref: '#/components/schemas/Session' } },
        },
        RevokeUserSessionsResult: {
          type: 'object',
          additionalProperties: false,
          required: ['userId', 'revokedSessions'],
          properties: { userId: { type: 'string' }, revokedSessions: { type: 'integer' } },
        },
        ProjectSummary: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'name', 'template', 'aspect', 'status', 'budgetLimit', 'role', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            template: { type: 'string', enum: ['comic_drama', 'live_drama', 'brand_film'] },
            aspect: { type: 'string' },
            status: { type: 'string', enum: ['active', 'archived'] },
            budgetLimit: { type: 'integer' },
            role: { $ref: '#/components/schemas/ProjectRole' },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
        ProjectList: {
          type: 'object',
          additionalProperties: false,
          required: ['projects'],
          properties: { projects: { type: 'array', items: { $ref: '#/components/schemas/ProjectSummary' } } },
        },
        CreateProjectRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            template: { type: 'string', enum: ['comic_drama', 'live_drama', 'brand_film'] },
            aspect: { type: 'string' },
            budgetLimit: { type: 'integer', minimum: 0 },
          },
        },
        ProjectMember: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'userId', 'username', 'displayName', 'role', 'createdAt', 'updatedAt'],
          properties: {
            projectId: { type: 'string' },
            userId: { type: 'string' },
            username: { type: 'string' },
            displayName: { type: 'string' },
            role: { $ref: '#/components/schemas/ProjectRole' },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
        ProjectMemberList: {
          type: 'object',
          additionalProperties: false,
          required: ['members'],
          properties: { members: { type: 'array', items: { $ref: '#/components/schemas/ProjectMember' } } },
        },
        PutProjectMemberRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['role'],
          properties: { role: { $ref: '#/components/schemas/ProjectRole' } },
        },
        PutProjectMemberResult: {
          type: 'object',
          additionalProperties: false,
          required: ['member', 'created'],
          properties: { member: { $ref: '#/components/schemas/ProjectMember' }, created: { type: 'boolean' } },
        },
        ProjectEvent: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'type', 'actorUserId', 'payload', 'createdAt'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            type: { type: 'string' },
            actorUserId: { type: ['string', 'null'] },
            payload: { type: 'object' },
            createdAt: { type: 'string' },
          },
        },
        ProjectEventList: {
          type: 'object',
          additionalProperties: false,
          required: ['events', 'nextCursor'],
          properties: {
            events: { type: 'array', items: { $ref: '#/components/schemas/ProjectEvent' } },
            nextCursor: { type: ['string', 'null'] },
          },
        },
        ProjectFile: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'name', 'mediaKind', 'contentType', 'byteSize', 'checksum', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            name: { type: 'string' },
            mediaKind: { type: 'string', enum: ['original', 'proxy'] },
            contentType: { type: 'string' },
            byteSize: { type: 'integer' },
            checksum: { type: 'string' },
            createdBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
          },
        },
        ProjectFileList: {
          type: 'object',
          additionalProperties: false,
          required: ['files'],
          properties: { files: { type: 'array', items: { $ref: '#/components/schemas/ProjectFile' } } },
        },
        CreateProjectFileRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'contentType', 'contentBase64'],
          properties: {
            name: { type: 'string', maxLength: 200 },
            mediaKind: { type: 'string', enum: ['original', 'proxy'] },
            contentType: { type: 'string' },
            contentBase64: { type: 'string' },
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
