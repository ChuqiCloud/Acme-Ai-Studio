/** OpenAPI 3.1 contract served at GET /openapi.json. Kept hand-written so it stays reviewable. */
export function buildOpenApi(version: string) {
  const errorRef = { $ref: '#/components/schemas/ErrorEnvelope' };
  const json = (schema: string) => ({ 'application/json': { schema: { $ref: '#/components/schemas/' + schema } } });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Acme AI Studio API',
      version,
      description: 'Private instance API: health/readiness, shared error contract, P1-02 identity/sessions/project roles, P1-04 private media, P1-05 channels/credentials/capabilities/rates, P1-06 egress policy and route classification, P1-07 budget/ledger, P1-08 durable jobs and outbox, P1-09 skill registry with manifest validation, per-project grants and version rollback, P2-01 agent conversations with streaming events, idempotent turns, draft plans and gated paid planning, and P2-02 structured plan schemas with locked source text, locked ad facts, preserved invalid drafts and repair hints.',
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
          summary: 'Append a manual refund (negative), dispute (positive) or adjust (non-zero) entry; audit note is required.',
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
      '/v1/projects/{projectId}/job-charges': {
        get: {
          operationId: 'listJobCharges',
          summary: 'List the append-only per-item video job charges of a project (newest first, up to 100). Any member may read.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Job charges', content: json('JobChargeList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/jobs/{jobId}/charge': {
        get: {
          operationId: 'getJobCharge',
          summary: 'Read the settled charge row of one job; 404 until the job reaches a terminal state and is settled.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'jobId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Job charge', content: json('JobCharge') },
            '404': { description: 'Job or charge not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/jobs/{jobId}/cancel-upstream': {
        post: {
          operationId: 'cancelUpstreamJob',
          summary: 'Cancel a video job: a queued job is cancelled locally; an accepted job is cancelled at the vendor only when its adapter supports it (Seedance/Ark queued tasks). Refusals are 409 NOT_CANCELLABLE and leave the job running; cancellation is never a refund.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'jobId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Cancellation outcome', content: json('CancelUpstreamResult') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
            '404': { description: 'Job not found in this project', content: json('ErrorEnvelope') },
            '409': { description: 'Job cannot be cancelled (NOT_CANCELLABLE or wrong state)', content: json('ErrorEnvelope') },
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
      '/v1/auth/pairing-codes': {
        post: {
          operationId: 'createPairingCode',
          summary: 'Issue a one-time six-character pairing code for the signed-in user (shown as QR payload and typed code). Only the sha256 digest is stored; earlier pending codes are cancelled.',
          requestBody: { required: false, content: json('CreatePairingCodeRequest') },
          responses: {
            '201': { description: 'Pairing code issued once', content: json('CreatePairingCodeResult') },
            '400': { description: 'Validation failed (ttlMs out of range)', content: json('ErrorEnvelope') },
            '401': { description: 'Authentication required', content: json('ErrorEnvelope') },
          },
        },
        get: {
          operationId: 'listPairingCodes',
          summary: 'List the caller\'s recent pairing rows with status (never the code or its hash).',
          responses: {
            '200': { description: 'Pairing rows', content: json('PairingList') },
            '401': { description: 'Authentication required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/auth/pairing-codes/{pairingId}': {
        get: {
          operationId: 'getPairingCode',
          summary: 'Status of one of the caller\'s pairing rows.',
          parameters: [{ name: 'pairingId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Pairing row', content: json('PairingEnvelope') },
            '404': { description: 'Unknown pairing id for this caller', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/auth/pairing/claim': {
        post: {
          operationId: 'claimPairingCode',
          summary: 'Public: the phone exchanges a one-time pairing code for an ordinary revocable session of the issuing user. Single use within its TTL; repeated failures from one address are rate limited (429).',
          requestBody: { required: true, content: json('ClaimPairingRequest') },
          responses: {
            '200': { description: 'Pairing claimed; returns a session token', content: json('AuthResult') },
            '401': { description: 'PAIRING_CODE_INVALID (unknown, used, cancelled or expired)', content: json('ErrorEnvelope') },
            '403': { description: 'Issuing account is disabled', content: json('ErrorEnvelope') },
            '429': { description: 'PAIRING_RATE_LIMITED', content: json('ErrorEnvelope') },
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
      '/v1/projects/{projectId}/episodes': {
        get: {
          operationId: 'listEpisodes',
          summary: 'List episodes of a project ordered by episode number.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Episode list', content: json('EpisodeList') },
            '403': { description: 'Project read permission required', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'createEpisode',
          summary: 'Create an episode. episodeNo defaults to the next free number in the project.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateEpisodeRequest') },
          responses: {
            '201': { description: 'Episode created', content: json('Episode') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '409': { description: 'Episode number already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/episodes/{episodeId}': {
        get: {
          operationId: 'getEpisode',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'episodeId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Episode', content: json('Episode') },
            '404': { description: 'Episode not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/scenes': {
        get: {
          operationId: 'listScenes',
          summary: 'List scenes of a project, optionally filtered by episodeId.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'episodeId', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Scene list', content: json('SceneList') },
          },
        },
        post: {
          operationId: 'createScene',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateSceneRequest') },
          responses: {
            '201': { description: 'Scene created', content: json('Scene') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '409': { description: 'Scene number already exists in this episode', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/scenes/{sceneId}': {
        get: {
          operationId: 'getScene',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'sceneId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Scene', content: json('Scene') },
            '404': { description: 'Scene not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/script-revisions': {
        get: {
          operationId: 'listScriptRevisions',
          summary: 'List immutable script revisions with their paragraphs, optionally filtered by episodeId.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'episodeId', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Script revision list', content: json('ScriptRevisionList') },
          },
        },
        post: {
          operationId: 'createScriptRevision',
          summary: 'Append a new immutable script revision with ordered paragraphs. Rewrites keep the old revision.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateScriptRevisionRequest') },
          responses: {
            '201': { description: 'Script revision created', content: json('ScriptRevision') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Episode or parent revision not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/script-revisions/{revisionId}': {
        get: {
          operationId: 'getScriptRevision',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Script revision with paragraphs', content: json('ScriptRevision') },
            '404': { description: 'Revision not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/script-revisions/{revisionId}/paragraphs/{paragraphId}/usages': {
        get: {
          operationId: 'listParagraphUsages',
          summary: 'Reverse lookup: shots that cite this paragraph of the script revision.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'paragraphId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Paragraph text and citing shots', content: json('ParagraphUsages') },
            '404': { description: 'Paragraph not found in this project revision', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/media-objects': {
        get: {
          operationId: 'listMediaObjects',
          summary: 'List immutable media objects (metadata only; bytes stay private behind the file download route).',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Media object list', content: json('MediaObjectList') },
          },
        },
        post: {
          operationId: 'createMediaObject',
          summary: 'Register an immutable media object for an already stored project file (checksum and size are copied from the file).',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateMediaObjectRequest') },
          responses: {
            '201': { description: 'Media object created', content: json('MediaObject') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '409': { description: 'A media object already exists for this file', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/media-objects/{mediaObjectId}': {
        get: {
          operationId: 'getMediaObject',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'mediaObjectId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Media object', content: json('MediaObject') },
            '404': { description: 'Media object not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets': {
        get: {
          operationId: 'listAssets',
          summary: 'List the asset library with every immutable revision, optionally filtered by kind.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'kind', in: 'query', required: false, schema: { $ref: '#/components/schemas/AssetKind' } },
          ],
          responses: {
            '200': { description: 'Asset list', content: json('AssetList') },
          },
        },
        post: {
          operationId: 'createAsset',
          summary: 'Create an asset with its first immutable revision.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateAssetRequest') },
          responses: {
            '201': { description: 'Asset created', content: json('Asset') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}': {
        get: {
          operationId: 'getAsset',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Asset with revisions', content: json('Asset') },
            '404': { description: 'Asset not found in this project', content: json('ErrorEnvelope') },
          },
        },
        patch: {
          operationId: 'updateAsset',
          summary: 'Rename or redescribe the asset library entry. Existing revisions are never altered.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('UpdateAssetRequest') },
          responses: {
            '200': { description: 'Asset updated', content: json('Asset') },
            '404': { description: 'Asset not found in this project', content: json('ErrorEnvelope') },
          },
        },
        delete: {
          operationId: 'deleteAsset',
          summary: 'Delete an asset only when no shot binds any of its revisions; otherwise 409 with the referencing shots.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Asset deleted' },
            '404': { description: 'Asset not found in this project', content: json('ErrorEnvelope') },
            '409': { description: 'Asset is referenced by shots (ASSET_IN_USE)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/revisions': {
        get: {
          operationId: 'listAssetRevisions',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Asset revision list', content: json('AssetRevisionList') },
          },
        },
        post: {
          operationId: 'createAssetRevision',
          summary: 'Append an immutable asset revision referencing immutable media objects.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('CreateAssetRevisionRequest') },
          responses: {
            '201': { description: 'Asset revision created', content: json('AssetRevision') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Asset or media object not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/asset-revisions/{revisionId}': {
        get: {
          operationId: 'getAssetRevision',
          summary: 'Read one asset revision together with the shots that bind it.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Asset revision with referencedByShots', content: json('AssetRevisionDetail') },
            '404': { description: 'Asset revision not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/asset-governance': {
        get: {
          operationId: 'listProjectAssetGovernance',
          summary: 'Effective licence and final revision for every asset in the project.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Asset governance list', content: json('AssetGovernanceList') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/governance': {
        get: {
          operationId: 'getAssetGovernance',
          summary: 'Licence history, effective licence per revision and the final look version of one asset.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Asset governance view', content: json('AssetGovernanceView') },
            '404': { description: 'Asset not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/revisions/{revisionId}/license': {
        post: {
          operationId: 'setAssetRevisionLicense',
          summary: 'Append a licence decision for one immutable revision. The latest row is effective; revoking blocks any route, internal_only blocks external routes.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('SetAssetLicenseRequest') },
          responses: {
            '201': { description: 'Licence decision appended', content: json('AssetLicenseChange') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Asset revision not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/revisions/{revisionId}/finalize': {
        post: {
          operationId: 'finalizeAssetRevision',
          summary: 'Append a finalization generation; the asset final look version becomes this revision.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('FinalizeAssetRevisionRequest') },
          responses: {
            '201': { description: 'Finalization appended', content: json('AssetFinalization') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Asset revision not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/image-capabilities': {
        get: {
          operationId: 'listVerifiedImageCapabilities',
          summary: 'Image generation catalog of a project: only routes and parameters that passed real verification are returned; unverified ones are omitted.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Verified image routes and their parameter support', content: json('ImageCapabilityList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/image-generations': {
        get: {
          operationId: 'listImageGenerations',
          summary: 'Recent image generations of a project, newest first, each with its candidates and their current state.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Image generations', content: json('ImageGenerationList') } },
        },
        post: {
          operationId: 'createImageGeneration',
          summary: 'Freeze a text-to-image or image-to-image request after checking the route operation and every supplied parameter against real verification. One candidate job is enqueued per variant; reference order is part of the frozen request hash; a candidate failure never overwrites the referenced original.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateImageGenerationRequest') },
          responses: {
            '201': { description: 'Generation accepted with pending candidates', content: json('ImageGeneration') },
            '400': { description: 'Validation failed or a parameter or capability was not verified (IMAGE_* codes)', content: json('ErrorEnvelope') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/image-generations/{generationId}': {
        get: {
          operationId: 'readImageGeneration',
          summary: 'One image generation with its candidates; a ready candidate is final and its file is a new immutable media object.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'generationId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Image generation', content: json('ImageGeneration') },
            '404': { description: 'Generation not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/shots': {
        get: {
          operationId: 'listShots',
          summary: 'List shots ordered by stable shot number, optionally filtered by sceneId, episodeId or status.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'sceneId', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'episodeId', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'status', in: 'query', required: false, schema: { $ref: '#/components/schemas/ShotStatus' } },
          ],
          responses: {
            '200': { description: 'Shot list', content: json('ShotList') },
          },
        },
        post: {
          operationId: 'createShot',
          summary: 'Create a shot with a stable id and readable shotNo (auto-assigned when omitted), optional source spans and asset bindings.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateShotRequest') },
          responses: {
            '201': { description: 'Shot created', content: json('Shot') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '409': { description: 'Shot number already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/shots/{shotId}': {
        get: {
          operationId: 'getShot',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'shotId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Shot with source spans and bindings', content: json('Shot') },
            '404': { description: 'Shot not found in this project', content: json('ErrorEnvelope') },
          },
        },
        patch: {
          operationId: 'updateShot',
          summary: 'Optimistic edit: requires expectedLockVersion. A stale version returns 409 with changedFields and currentValues.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'shotId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('UpdateShotRequest') },
          responses: {
            '200': { description: 'Shot updated and a revision appended', content: json('Shot') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Shot not found in this project', content: json('ErrorEnvelope') },
            '409': { description: 'Version conflict with changed fields (VERSION_CONFLICT)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/shots/{shotId}/revisions': {
        get: {
          operationId: 'listShotRevisions',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'shotId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Immutable shot revisions', content: json('ShotRevisionList') },
            '404': { description: 'Shot not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/cut': {
        get: {
          operationId: 'getCutState',
          summary: 'Rough cut timeline: latest immutable revision plus every past snapshot summary. Reading never writes state.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Latest cut revision and revision history', content: json('CutState') },
            '403': { description: 'Project read permission required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/cut/revisions': {
        post: {
          operationId: 'createCutRevision',
          summary: 'Append the next immutable cut revision. Clip order (timeline position) is independent of shot numbers; trims and subtitle cues are stored in integer frames.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateCutRevisionRequest' } } } },
          responses: {
            '201': { description: 'Cut revision appended', content: json('CutRevision') },
            '400': { description: 'CUT_INVALID, CUT_SHORTAGE_UNRESOLVED, CUT_TRIM_OUT_OF_RANGE, CUT_CUE_CLIP_NOT_FOUND, CUT_CUE_OUT_OF_RANGE, CANDIDATE_NOT_IN_SHOT or CANDIDATE_NOT_READY', content: json('ErrorEnvelope') },
            '403': { description: 'Content write permission required', content: json('ErrorEnvelope') },
            '404': { description: 'CUT_SHOT_NOT_FOUND', content: json('ErrorEnvelope') },
            '409': { description: 'CUT_CONFLICT: the parent revision is no longer the latest', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/cut/revisions/{revisionId}': {
        get: {
          operationId: 'getCutRevision',
          summary: 'One past cut snapshot in full, including its untrimmed definition.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Cut revision snapshot', content: json('CutRevision') },
            '404': { description: 'CUT_REVISION_NOT_FOUND', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/cut/revisions/{revisionId}/srt': {
        get: {
          operationId: 'exportCutSrt',
          summary: 'SRT for one snapshot. Clip cues follow their clip; SRT milliseconds are converted once from integer frames.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'SubRip subtitle document (UTF-8)', content: { 'application/x-subrip': { schema: { type: 'string' } } } },
            '404': { description: 'CUT_REVISION_NOT_FOUND', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/cut/revisions/{revisionId}/manifest': {
        get: {
          operationId: 'exportCutManifest',
          summary: 'Media manifest of used files, source in/out points, resolved cues and exact durations.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'revisionId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Media manifest', content: json('MediaManifest') },
            '404': { description: 'CUT_REVISION_NOT_FOUND', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/renders': {
        get: {
          operationId: 'listRenders',
          summary: 'Render history for a project, newest first, with status, output count and report verdict.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Render snapshots', content: json('RenderList') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'createRender',
          summary: 'Freeze the selected (or latest) cut revision and render it: real ffmpeg MP4 probed against the plan, or a portable project package ZIP with manifest, SRT, project.json and media.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateRenderRequest') },
          responses: {
            '201': { description: 'Render snapshot with outputs and report (status may be failed with RENDER_* details)', content: json('Render') },
            '400': { description: 'RENDER_INVALID or RENDER_REVISION_REQUIRED', content: json('ErrorEnvelope') },
            '403': { description: 'FORBIDDEN: content_write is required', content: json('ErrorEnvelope') },
            '404': { description: 'CUT_REVISION_NOT_FOUND', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/renders/{renderId}': {
        get: {
          operationId: 'getRender',
          summary: 'One render snapshot with its immutable outputs and probe report.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'renderId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Render snapshot', content: json('Render') },
            '404': { description: 'RENDER_NOT_FOUND', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/renders/{renderId}/outputs/{outputId}/content': {
        get: {
          operationId: 'downloadRenderOutput',
          summary: 'Download one render output. MP4 and package downloads need file_download; SRT and manifest need read.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'renderId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'outputId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Output bytes (Content-Type of the output, X-Content-Checksum header)', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
            '404': { description: 'RENDER_OUTPUT_NOT_FOUND', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/review/candidates/{candidateId}/preview': {
        get: {
          operationId: 'getReviewCandidatePreview',
          summary: 'Single-shot review preview (P4-03): stream the ready image candidate for a reviewer (read permission). Prefers the immutable thumbnail derivative; otherwise serves the candidate image itself. Binary response.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'candidateId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Image bytes', content: { 'image/*': { schema: { type: 'string', format: 'binary' } } } },
            '404': { description: 'CANDIDATE_NOT_FOUND or CANDIDATE_PREVIEW_UNAVAILABLE', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/review': {
        get: {
          operationId: 'getProjectReviewState',
          summary: 'Project review state: per-shot summaries (latest reviewer assignment, latest decision, annotation counts, needsRecheck), per-candidate summaries, and every candidate or cut annotation with its stale flag.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Whole-project review state', content: json('ProjectReviewState') },
            '403': { description: 'FORBIDDEN: read permission is required', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/shots/{shotId}/review-assignments': {
        post: {
          operationId: 'assignReviewer',
          summary: 'Assign one active project member as the reviewer of an exact ready candidate version of a shot. Appends an assignment row and notifies the assignee unless they assigned themselves; older assignment rows stay as history.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'shotId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('AssignReviewerRequest') },
          responses: {
            '201': { description: 'Assignment appended', content: json('AssignReviewerResult') },
            '400': { description: 'REVIEW_INVALID, CANDIDATE_NOT_IN_SHOT, CANDIDATE_NOT_READY or REVIEW_ASSIGNEE_NOT_MEMBER', content: json('ErrorEnvelope') },
            '403': { description: 'FORBIDDEN: content_write is required', content: json('ErrorEnvelope') },
            '404': { description: 'SHOT_NOT_FOUND', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/review/annotations': {
        post: {
          operationId: 'createReviewAnnotation',
          summary: 'Append a review annotation anchored to the exact candidate version (shotId + candidateId + sourceFrame) or to a saved cut revision (cutRevisionId + sequenceFrame). When expectedAdoptionId is given and the shot adoption pointer moved, the call is refused with 409 REVIEW_VERSION_CHANGED so the reviewer re-compares. P4-04 offline drafts pass clientAnnotationId plus expectedCandidateVersion/expectedLatestCandidateVersion: a retry with the same key replays with 200 and replayed=true (no duplicate row, no second notification); a moved version is 409 REVIEW_VERSION_CHANGED; a reused key with different content is 409 REVIEW_IDEMPOTENCY_KEY_REUSED.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateReviewAnnotationRequest') },
          responses: {
            '201': { description: 'Annotation appended', content: json('CreateReviewAnnotationResult') },
            '200': { description: 'Same clientAnnotationId replayed the original annotation', content: json('CreateReviewAnnotationResult') },
            '400': { description: 'REVIEW_INVALID, CANDIDATE_NOT_IN_SHOT or CUT_REVISION_NOT_FOUND', content: json('ErrorEnvelope') },
            '403': { description: 'FORBIDDEN: review_write is required', content: json('ErrorEnvelope') },
            '404': { description: 'SHOT_NOT_FOUND or CUT_REVISION_NOT_FOUND', content: json('ErrorEnvelope') },
            '409': { description: 'REVIEW_VERSION_CHANGED: the shot adoption pointer moved since the reviewer looked at it', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/shots/{shotId}/review-decisions': {
        post: {
          operationId: 'decideReview',
          summary: 'Append an approved or rejected decision for a ready candidate of a shot, recording the candidate version and the adoption pointer it was judged against. A moved pointer with a stale expectedAdoptionId is a 409 REVIEW_VERSION_CHANGED; older decisions stay untouched. P4-04 offline drafts pass clientDecisionId plus expectedCandidateVersion/expectedLatestCandidateVersion: a retry with the same key replays with 200 and replayed=true; a moved version is 409 REVIEW_VERSION_CHANGED; a reused key with different content is 409 REVIEW_IDEMPOTENCY_KEY_REUSED.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'shotId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('DecideReviewRequest') },
          responses: {
            '201': { description: 'Decision appended with the refreshed shot summary', content: json('DecideReviewResult') },
            '200': { description: 'Same clientDecisionId replayed the original decision', content: json('DecideReviewResult') },
            '400': { description: 'REVIEW_INVALID, CANDIDATE_NOT_IN_SHOT or CANDIDATE_NOT_READY', content: json('ErrorEnvelope') },
            '403': { description: 'FORBIDDEN: review_write is required', content: json('ErrorEnvelope') },
            '404': { description: 'SHOT_NOT_FOUND', content: json('ErrorEnvelope') },
            '409': { description: 'REVIEW_VERSION_CHANGED: the shot version changed; re-compare before deciding', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/notifications': {
        get: {
          operationId: 'listNotifications',
          summary: 'The caller\'s own in-app notifications, newest first. Payloads stay symbolic (ids, versions, frames) and never carry annotation text or decision reasons.',
          parameters: [
            { name: 'unreadOnly', in: 'query', required: false, schema: { type: 'boolean' } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200 } },
          ],
          responses: {
            '200': { description: 'Notification list with unread count', content: json('NotificationList') },
            '400': { description: 'Validation failed (limit out of range)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/notifications/{notificationId}/read': {
        post: {
          operationId: 'markNotificationRead',
          summary: 'Mark one of the caller\'s notifications read by appending a notification_read row. Reading an already-read notification is idempotent.',
          parameters: [{ name: 'notificationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Notification with readAt set and whether it was already read', content: json('MarkNotificationReadResult') },
            '404': { description: 'NOTIFICATION_NOT_FOUND (unknown id or not addressed to the caller)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/notifications/read-all': {
        post: {
          operationId: 'markAllNotificationsRead',
          summary: 'Mark every unread notification of the caller read.',
          responses: {
            '200': { description: 'How many notifications were newly marked read', content: json('MarkAllNotificationsReadResult') },
          },
        },
      },
      '/v1/projects/{projectId}/pro-shots': {
        get: {
          operationId: 'listProShots',
          summary: 'Professional mode table: every shot with its linked generations, candidates and current adoption pointer. Reading never writes state.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Shots with candidates and pointer', content: json('ProShotList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/shots/{shotId}/adoption': {
        get: {
          operationId: 'getShotAdoption',
          summary: 'The effective adoption pointer (latest row) and append-only history of one shot.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'shotId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Shot adoption state', content: json('ShotAdoptionState') },
            '404': { description: 'Shot not found in this project', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'adoptShotCandidate',
          summary: 'Adopt one ready candidate of a generation linked to this shot. Appends a pointer row; earlier rows, candidates and the cut history stay intact. A stale expectedAdoptionId is a 409 ADOPTION_CONFLICT; re-adopting the current pointer is a 409 ADOPTION_UNCHANGED.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'shotId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('AdoptCandidateRequest') },
          responses: {
            '201': { description: 'Adoption appended', content: json('AdoptCandidateResult') },
            '400': { description: 'Candidate not ready or not linked to this shot (CANDIDATE_NOT_READY, CANDIDATE_NOT_IN_SHOT)', content: json('ErrorEnvelope') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
            '404': { description: 'Shot or candidate not found', content: json('ErrorEnvelope') },
            '409': { description: 'Pointer conflict or unchanged adoption', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/uploads': {
        get: {
          operationId: 'listUploads',
          summary: 'List upload sessions of a project with their resume state.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Upload list', content: json('UploadList') } },
        },
        post: {
          operationId: 'createUpload',
          summary: 'Start a resumable upload: declares name, contentType, byteSize, chunkSize and optional whole-file sha256.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateUploadRequest') },
          responses: {
            '201': { description: 'Upload session created', content: json('UploadSession') },
            '400': { description: 'Validation failed (unsupported type, bad chunkSize)', content: json('ErrorEnvelope') },
            '413': { description: 'Declared byteSize exceeds the maximum upload size', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/uploads/{uploadId}': {
        get: {
          operationId: 'getUpload',
          summary: 'Resume state: uploadedParts, missingParts, receivedBytes and the resulting media object when completed.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'uploadId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Upload session and media', content: json('UploadDetail') },
            '404': { description: 'Upload not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/uploads/{uploadId}/parts/{partNo}': {
        put: {
          operationId: 'putUploadPart',
          summary: 'Upload one fixed-size part (base64). Identical replays are idempotent; different bytes for the same part conflict.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'uploadId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'partNo', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } },
          ],
          requestBody: { required: true, content: json('PutUploadPartRequest') },
          responses: {
            '201': { description: 'Part stored', content: json('PutUploadPartResult') },
            '200': { description: 'Identical part replayed', content: json('PutUploadPartResult') },
            '400': { description: 'Wrong part size, or partNo outside the upload plan', content: json('ErrorEnvelope') },
            '413': { description: 'Part body exceeds the request limit', content: json('ErrorEnvelope') },
            '409': { description: 'Part already exists with different content, or upload is not in progress', content: json('ErrorEnvelope') },
            '422': { description: 'Part checksum mismatch (CHECKSUM_MISMATCH)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/uploads/{uploadId}/complete': {
        post: {
          operationId: 'completeUpload',
          summary: 'Assemble parts in order into a new immutable media object, verify declared size and whole-file checksum, and store the project file plus media object metadata. Replay returns the same result.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'uploadId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '201': { description: 'Upload completed', content: json('CompleteUploadResult') },
            '200': { description: 'Completion replayed', content: json('CompleteUploadResult') },
            '409': { description: 'Upload is incomplete (UPLOAD_INCOMPLETE) or aborted', content: json('ErrorEnvelope') },
            '422': { description: 'Whole-file checksum or size mismatch (CHECKSUM_MISMATCH); the upload stays in progress', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/uploads/{uploadId}/abort': {
        post: {
          operationId: 'abortUpload',
          summary: 'Abort an in-progress upload and drop its parts.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'uploadId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Upload aborted', content: json('AbortUploadResult') },
            '409': { description: 'Completed uploads cannot be aborted', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/media-objects/{mediaObjectId}/derivatives': {
        get: {
          operationId: 'listMediaDerivatives',
          summary: 'List immutable derivatives (thumbnail, playback_proxy) of one media object.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'mediaObjectId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Derivative list', content: json('MediaDerivativeList') } },
        },
        post: {
          operationId: 'createMediaDerivative',
          summary: 'Attach an immutable thumbnail or playback proxy to a media object; one per kind. The bytes go to the media object store.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'mediaObjectId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('CreateMediaDerivativeRequest') },
          responses: {
            '201': { description: 'Derivative created', content: json('MediaDerivative') },
            '400': { description: 'Validation failed (kind/contentType mismatch, empty content)', content: json('ErrorEnvelope') },
            '413': { description: 'Derivative exceeds the maximum derivative size', content: json('ErrorEnvelope') },
            '409': { description: 'A derivative of this kind already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/media-objects/{mediaObjectId}/derivatives/{derivativeId}/content': {
        get: {
          operationId: 'getMediaDerivativeContent',
          summary: 'Download derivative bytes: thumbnails need read; playback proxies need file_download.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'mediaObjectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'derivativeId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Derivative bytes' },
            '403': { description: 'Not allowed to download this derivative', content: json('ErrorEnvelope') },
            '404': { description: 'Derivative not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels': {
        get: {
          operationId: 'listChannels',
          summary: 'List channels (admin). Credentials appear only as status and masked hint.',
          responses: { '200': { description: 'Channels', content: json('ChannelList') }, '403': { description: 'Admin role required', content: json('ErrorEnvelope') } },
        },
        post: {
          operationId: 'createChannel',
          summary: 'Create a channel with protocol, fixed base URL, region, limits and optional encrypted credential.',
          requestBody: { required: true, content: json('CreateChannelRequest') },
          responses: {
            '201': { description: 'Channel created (no plaintext credential)', content: json('Channel') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Admin role required', content: json('ErrorEnvelope') },
            '409': { description: 'Channel name already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels/{channelId}': {
        get: {
          operationId: 'getChannel',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Channel', content: json('Channel') },
            '404': { description: 'Channel not found', content: json('ErrorEnvelope') },
          },
        },
        patch: {
          operationId: 'updateChannel',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('UpdateChannelRequest') },
          responses: {
            '200': { description: 'Channel updated', content: json('Channel') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Channel not found', content: json('ErrorEnvelope') },
            '409': { description: 'Channel name already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels/{channelId}/keys': {
        get: {
          operationId: 'listChannelKeys',
          summary: 'List credential metadata for a channel (masked hint and status only).',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Keys', content: json('ChannelKeyList') },
            '404': { description: 'Channel not found', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'setChannelKey',
          summary: 'Store the initial credential for a channel. Plaintext is encrypted at rest and never returned.',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('SetChannelKeyRequest') },
          responses: {
            '201': { description: 'Key stored', content: json('ChannelKeyResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '409': { description: 'Channel already has an active key', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels/{channelId}/keys/rotate': {
        post: {
          operationId: 'rotateChannelKey',
          summary: 'Rotate the active credential; the old key is retired and both events are audited.',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('RotateChannelKeyRequest') },
          responses: {
            '201': { description: 'Key rotated', content: json('ChannelKeyResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Channel not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels/{channelId}/keys/disable': {
        post: {
          operationId: 'disableChannelKey',
          summary: 'Disable the active credential and clear the channel credential reference (audited).',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: false, content: json('DisableChannelKeyRequest') },
          responses: {
            '200': { description: 'Key disabled', content: json('ChannelKeyResult') },
            '409': { description: 'No active key', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels/{channelId}/key-audit': {
        get: {
          operationId: 'listChannelKeyAudit',
          summary: 'Append-only credential lifecycle audit (created, rotated, disabled).',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Audit events', content: json('KeyAuditList') } },
        },
      },
      '/v1/admin/channels/{channelId}/rates': {
        get: {
          operationId: 'listRateVersions',
          summary: 'List all published rate-card versions for a channel (newest first).',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Rate versions', content: json('RateVersionList') } },
        },
        post: {
          operationId: 'publishRateVersion',
          summary: 'Publish a new immutable rate-card version and adopt it on the channel; earlier versions stay readable.',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('PublishRateRequest') },
          responses: {
            '201': { description: 'Rate version published', content: json('PublishRateResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '409': { description: 'Version already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels/{channelId}/rates/{version}': {
        get: {
          operationId: 'getRateVersion',
          parameters: [
            { name: 'channelId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'version', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Rate version', content: json('RateVersion') },
            '404': { description: 'Not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/capabilities': {
        get: {
          operationId: 'listCapabilities',
          summary: 'List route capabilities, optionally filtered by channelId and status.',
          parameters: [
            { name: 'channelId', in: 'query', schema: { type: 'string' } },
            { name: 'status', in: 'query', schema: { enum: ['pending_verification', 'trial', 'enabled', 'paused', 'retired'] } },
          ],
          responses: { '200': { description: 'Capabilities', content: json('CapabilityList') } },
        },
      },
      '/v1/admin/channels/{channelId}/capabilities': {
        post: {
          operationId: 'createCapability',
          summary: 'Register a route capability keyed by channel, model, version, operation and region.',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateCapabilityRequest') },
          responses: {
            '201': { description: 'Capability created', content: json('Capability') },
            '400': { description: 'Validation failed or verification timestamp missing', content: json('ErrorEnvelope') },
            '409': { description: 'Capability key already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/capabilities/{capabilityId}': {
        get: {
          operationId: 'getCapability',
          parameters: [{ name: 'capabilityId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Capability', content: json('Capability') },
            '404': { description: 'Capability not found', content: json('ErrorEnvelope') },
          },
        },
        patch: {
          operationId: 'updateCapability',
          summary: 'Update capability status, documentation, verification time, tests, limits or trial projects.',
          parameters: [{ name: 'capabilityId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('UpdateCapabilityRequest') },
          responses: {
            '200': { description: 'Capability updated', content: json('Capability') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Capability or trial project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/capabilities/{capabilityId}/model-context': {
        patch: {
          operationId: 'updateCapabilityModelContext',
          summary: 'Update model context window, max output tokens and auto-compaction settings (merges limits).',
          parameters: [{ name: 'capabilityId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ModelContextLimitsPatch' } } } },
          responses: { '200': { description: 'Capability updated', content: json('Capability') } },
        },
      },
      '/v1/admin/capabilities/{capabilityId}/apply-model-metadata': {
        post: {
          operationId: 'applyModelMetadataDefaults',
          summary: 'Smart-fill model context defaults from models.dev metadata (cache or built-in snapshot).',
          parameters: [{ name: 'capabilityId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } },
          responses: { '200': { description: 'Capability updated', content: json('Capability') } },
        },
      },
      '/v1/admin/capabilities/{capabilityId}/status': {
        post: {
          operationId: 'setCapabilityStatus',
          summary: 'Transition a capability status; trial and enabled require lastVerifiedAt.',
          parameters: [{ name: 'capabilityId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CapabilityStatusRequest') },
          responses: {
            '200': { description: 'Capability status updated', content: json('Capability') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '404': { description: 'Capability not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/model-metadata/lookup': {
        get: {
          operationId: 'lookupModelMetadata',
          summary: 'Look up public model context metadata (user limits > cache > models.dev snapshot > default).',
          parameters: [{ name: 'modelId', in: 'query', required: false, schema: { type: 'string' } }, { name: 'capabilityId', in: 'query', required: false, schema: { type: 'string' } }],
          responses: { '200': { description: 'Model metadata', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/v1/admin/model-metadata/sync': {
        post: {
          operationId: 'syncModelMetadata',
          summary: 'Sync public model metadata from models.dev into local cache (falls back to built-in snapshot on failure).',
          requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } },
          responses: { '200': { description: 'Sync result', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/v1/admin/contracts/definitions': {
        get: {
          operationId: 'getContractDefinitions',
          summary: 'Operation x input combination catalog with contract suite and adapter versions.',
          responses: {
            '200': { description: 'Contract definitions', content: json('ContractDefinitions') },
            '403': { description: 'Administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/contracts/matrix': {
        get: {
          operationId: 'getContractMatrix',
          summary: 'Per capability, each operation x input combination with its latest contract run and verification state.',
          parameters: [{ name: 'channelId', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Contract matrix', content: json('ContractMatrix') },
            '403': { description: 'Administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/contracts/runs': {
        get: {
          operationId: 'listContractRuns',
          summary: 'Append-only contract run history, newest first.',
          parameters: [
            { name: 'channelId', in: 'query', schema: { type: 'string' } },
            { name: 'capabilityId', in: 'query', schema: { type: 'string' } },
            { name: 'operation', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } },
          ],
          responses: {
            '200': { description: 'Contract runs', content: json('ContractRunList') },
            '403': { description: 'Administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/contracts/runs/{runId}': {
        get: {
          operationId: 'getContractRun',
          summary: 'One contract run with its per-case evidence.',
          parameters: [{ name: 'runId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Contract run', content: json('ContractRun') },
            '403': { description: 'Administrator only', content: json('ErrorEnvelope') },
            '404': { description: 'Contract run not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/channels/{channelId}/contracts/run': {
        post: {
          operationId: 'runVendorContract',
          summary: 'Run one operation x input combination contract against the channel through the real adapter; passing writes tokens and lastVerifiedAt back to the capability, failing pauses an enabled or trial capability unless noPause is set.',
          parameters: [{ name: 'channelId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('RunContractRequest') },
          responses: {
            '200': { description: 'Contract executed', content: json('RunContractResult') },
            '400': { description: 'Validation failed or unsupported combination', content: json('ErrorEnvelope') },
            '403': { description: 'Administrator only', content: json('ErrorEnvelope') },
            '404': { description: 'Channel or capability not found', content: json('ErrorEnvelope') },
            '409': { description: 'Channel disabled', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/policy': {
        get: {
          operationId: 'getProjectPolicy',
          summary: 'Read the project egress policy (external_allowed or internal_only) and its append-only revision history.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Policy with revisions', content: json('ProjectPolicyDetail') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
        put: {
          operationId: 'setProjectPolicy',
          summary: 'Change the project egress policy. Tightening to internal_only is allowed for an owner; loosening back to external_allowed requires an instance administrator. Repeating the current policy is a no-op.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('SetProjectPolicyRequest') },
          responses: {
            '200': { description: 'Policy updated or unchanged', content: json('SetProjectPolicyResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Only an owner or administrator may change the policy; loosening requires an administrator', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/routes': {
        get: {
          operationId: 'listAllowedRoutes',
          summary: 'Classified routes on active channels that the project may currently use under its egress policy.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Allowed routes and current policy', content: json('AllowedRouteList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/route-classifications': {
        get: {
          operationId: 'listRouteClassifications',
          summary: 'List concrete route classifications; optionally filter by zone or channelId. Instance administrators only.',
          parameters: [
            { name: 'zone', in: 'query', schema: { enum: ['internal', 'external'] } },
            { name: 'channelId', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Route classifications', content: json('RouteClassificationList') },
            '400': { description: 'Invalid zone filter', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'classifyRoute',
          summary: 'Classify one concrete route (routeId + channelId + region). The zone is derived only from the registered channel and is immutable.',
          requestBody: { required: true, content: json('ClassifyRouteRequest') },
          responses: {
            '201': { description: 'Route classified', content: json('RouteClassification') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Channel not found', content: json('ErrorEnvelope') },
            '409': { description: 'Route is already classified', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skills': {
        get: {
          operationId: 'listSkillReleases',
          summary: 'List skill releases (built-in and team) with optional packageId, status and origin filters. Instance administrators only.',
          parameters: [
            { name: 'packageId', in: 'query', schema: { type: 'string' } },
            { name: 'status', in: 'query', schema: { enum: ['draft', 'sandbox', 'published', 'disabled', 'retired'] } },
            { name: 'origin', in: 'query', schema: { enum: ['builtin', 'team'] } },
          ],
          responses: {
            '200': { description: 'Skill releases', content: json('SkillReleaseList') },
            '400': { description: 'Invalid filter', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skills/import': {
        post: {
          operationId: 'importSkillRelease',
          summary: 'Import a team skill release after declarative manifest validation. Invalid manifests, unknown tools, unknown permissions and external references are rejected. Instance administrators only.',
          requestBody: { required: true, content: json('ImportSkillRequest') },
          responses: {
            '201': { description: 'Skill release imported as draft or sandbox', content: json('SkillRelease') },
            '400': { description: 'Manifest validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '409': { description: 'Package version already exists', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skills/{releaseId}': {
        get: {
          operationId: 'getSkillRelease',
          summary: 'Read one skill release. Instance administrators only.',
          parameters: [{ name: 'releaseId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Skill release', content: json('SkillRelease') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Release not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skills/{releaseId}/status': {
        post: {
          operationId: 'setSkillReleaseStatus',
          summary: 'Move a skill release through its lifecycle (draft, sandbox, published, disabled, retired). Invalid transitions are rejected. Instance administrators only.',
          parameters: [{ name: 'releaseId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('SkillStatusRequest') },
          responses: {
            '200': { description: 'Release status updated', content: json('SkillRelease') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Release not found', content: json('ErrorEnvelope') },
            '409': { description: 'Invalid status transition', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skills/{releaseId}/audit': {
        get: {
          operationId: 'listSkillAudit',
          summary: 'Append-only audit trail for one skill release. Instance administrators only.',
          parameters: [{ name: 'releaseId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Audit entries', content: json('SkillAuditList') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Release not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skill-grants': {
        get: {
          operationId: 'listSkillGrants',
          summary: 'List project grants of skill releases. Instance administrators only.',
          parameters: [
            { name: 'projectId', in: 'query', schema: { type: 'string' } },
            { name: 'releaseId', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Skill grants', content: json('SkillGrantList') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'grantSkillToProject',
          summary: 'Grant a published skill release to a project. Repeating an active grant is a no-op. Instance administrators only.',
          requestBody: { required: true, content: json('GrantSkillRequest') },
          responses: {
            '201': { description: 'Grant created or re-activated', content: json('SkillGrantResult') },
            '200': { description: 'Grant already active', content: json('SkillGrantResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Project or release not found', content: json('ErrorEnvelope') },
            '409': { description: 'Release is not published', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skill-grants/revoke': {
        post: {
          operationId: 'revokeSkillGrant',
          summary: 'Revoke a project grant. Clears any pin to the same release. Instance administrators only.',
          requestBody: { required: true, content: json('RevokeSkillGrantRequest') },
          responses: {
            '200': { description: 'Grant revoked or already revoked', content: json('SkillGrantResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Grant not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skill-pins': {
        get: {
          operationId: 'listSkillPins',
          summary: 'List a project\'s pinned skill releases. Instance administrators only.',
          parameters: [{ name: 'projectId', in: 'query', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Skill pins', content: json('SkillPinList') },
            '400': { description: 'projectId is required', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'pinSkillRelease',
          summary: 'Pin a project to a published release granted to it (version rollback or explicit selection). Historical batches and releases are not modified. Instance administrators only.',
          requestBody: { required: true, content: json('PinSkillRequest') },
          responses: {
            '201': { description: 'Pin created or changed', content: json('SkillPinResult') },
            '200': { description: 'Pin already set', content: json('SkillPinResult') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator required or release not granted to the project', content: json('ErrorEnvelope') },
            '404': { description: 'Project or release not found', content: json('ErrorEnvelope') },
            '409': { description: 'Release is not published', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/skill-pins/{projectId}/{packageId}': {
        delete: {
          operationId: 'unpinSkillRelease',
          summary: 'Remove a project pin; the project falls back to its newest usable granted release. Instance administrators only.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'packageId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Pin removed or absent', content: json('SkillUnpinResult') },
            '403': { description: 'Instance administrator required', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skills': {
        get: {
          operationId: 'listProjectSkills',
          summary: 'Skill packages visible to a project member: built-in published packages plus team packages granted to this project, with versions, pin state and disabled reasons.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Visible skills and pins', content: json('ProjectSkillList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skills/{packageId}': {
        get: {
          operationId: 'resolveEffectiveSkill',
          summary: 'Resolve the effective release a project may use for a package (pinned release when usable, otherwise the newest usable granted release), or a specific granted version.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'packageId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'version', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Effective skill release', content: json('SkillRelease') },
            '403': { description: 'Not a project member or package/version unavailable', content: json('ErrorEnvelope') },
            '404': { description: 'Project or package not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/character-dossier/slots': {
        get: {
          operationId: 'getCharacterDossierSlots',
          summary: 'List character dossier slot definitions, default expression labels, output dimensions and themes. Local layout only (zero model quota).',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Slot catalog', content: { 'application/json': { schema: { type: 'object' } } } },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/character-dossier': {
        post: {
          operationId: 'composeCharacterDossier',
          summary: 'Compose a 2560x1440 Character Dossier PNG locally with ffmpeg from project-owned slot images and profile fields. Free and local (no vendor model calls); optionally writes attributes.dossier and curated reference images into one asset revision.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CharacterDossierRequest' } } } },
          responses: {
            '200': { description: 'Composed dossier PNG metadata', content: { 'application/json': { schema: { $ref: '#/components/schemas/CharacterDossierResult' } } } },
            '400': { description: 'Validation failed (e.g. missing hero or non-image slot)', content: json('ErrorEnvelope') },
            '403': { description: 'Missing content_write on project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-plans': {
        post: {
          operationId: 'compileSkillPlan',
          summary: 'Compile selected skill packages into a deterministic DAG for the shot range: stable node keys and ordinals, dependency edges, reuse keys, shared versus per-shot nodes, output-slot conflicts, cycles and located missing inputs. Read-only: it never quotes, reserves or submits.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CompileSkillPlanRequest') },
          responses: {
            '200': { description: 'Compiled plan (confirmable is false when any issue blocks it)', content: json('CompiledSkillPlan') },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'Not a project member or package unavailable', content: json('ErrorEnvelope') },
            '404': { description: 'Project or package not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-quotes': {
        post: {
          operationId: 'createSkillQuote',
          summary: 'Freeze a quote for one compiled skill selection. The server re-compiles the graph and resolves every node route, rate version, price, quantity, input licence and step ceiling itself; the client only names the project and the packages. Atomic: any node without a usable route or published rate fails the whole quote with a located reason, so a partial quote can never reserve too little budget. Nothing is reserved here.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateFrozenQuoteRequest') },
          responses: {
            '201': { description: 'Frozen quote with nodes, priced items and input edges', content: json('FrozenQuote') },
            '400': { description: 'Validation failed or a node cannot be priced (details.code QUOTE_NOT_PRICED)', content: json('ErrorEnvelope') },
            '403': { description: 'Not a project member or a node route is not allowed', content: json('ErrorEnvelope') },
            '404': { description: 'Project, skill or asset not found', content: json('ErrorEnvelope') },
            '409': { description: 'The compiled plan is not confirmable (details.code PLAN_NOT_CONFIRMABLE)', content: json('ErrorEnvelope') },
            '422': { description: 'The quote exceeds the remaining project budget', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-quotes/{quoteId}': {
        get: {
          operationId: 'getSkillQuote',
          summary: 'Read one frozen quote with its compiled nodes, priced items, input edges and the budget it was priced against. Requires budget_view.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'quoteId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Frozen quote', content: json('FrozenQuote') },
            '403': { description: 'No budget visibility', content: json('ErrorEnvelope') },
            '404': { description: 'Quote not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-quotes/{quoteId}/freshness': {
        get: {
          operationId: 'checkSkillQuoteFreshness',
          summary: 'Re-check everything a frozen quote was bound to: expiry, project policy and egress policy version, the caller permission version, the budget, each item route and each package effective release. Reports the differences so a client can show exactly what changed instead of executing a stale quote.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'quoteId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Freshness report (fresh is false with the located differences)', content: json('FrozenQuoteFreshness') },
            '403': { description: 'No budget visibility', content: json('ErrorEnvelope') },
            '404': { description: 'Quote not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-quotes/{quoteId}/dispatch': {
        get: {
          operationId: 'verifySkillQuoteDispatch',
          summary: 'Re-verify a confirmed frozen quote against the live database before a worker submits it. Each frozen node is checked for the exact release version, the project grant, the frozen per-step ceiling, the licence of every input edge (including the exact approved asset revision), the egress policy and the route capability. The result splits the batch into dispatchable nodes and blocked nodes, each with a fixed code, the field that moved, the frozen and live values and a remedy. Read-only: it never mutates the quote, the reservation or the ledger, and a blocked node keeps its hold.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'quoteId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'reservationId', in: 'query', required: false, schema: { type: 'string' }, description: 'Echoed back so a worker can prove which reservation it is about to spend.' },
          ],
          responses: {
            '200': { description: 'Dispatch verification with the submittable and blocked nodes', content: json('DispatchVerification') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
            '404': { description: 'Quote not found in this project', content: json('ErrorEnvelope') },
            '409': { description: 'The quote is not confirmed yet (QUOTE_NOT_CONFIRMED)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-quotes/{quoteId}/batch': {
        post: {
          operationId: 'startSkillQuoteBatch',
          summary: 'Turn one confirmed quote into a batch: create it once (a repeat reads the same batch and enqueues nothing), copy the frozen dependency edges, and enqueue one job per node that has no unmet dependency. Nodes the dispatch gate blocks stay in the batch as blocked.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'quoteId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '201': { description: 'Batch created', content: json('BatchProgress') },
            '200': { description: 'The existing batch for this quote was returned', content: json('BatchProgress') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
            '409': { description: 'The quote is not confirmed (QUOTE_NOT_CONFIRMED)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/batches': {
        get: {
          operationId: 'listBatches',
          summary: 'Batch summaries of a project, newest first, so a reloaded page resumes work started from another browser session.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Batch summaries without node detail' } },
        },
      },
      '/v1/projects/{projectId}/batches/{batchId}': {
        get: {
          operationId: 'readBatchProgress',
          summary: 'Whole-batch progress: node states, settled count, produced candidates, blocked and cancelled nodes, and ready-to-submit nodes. Safe to poll on reconnect.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'batchId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Batch progress', content: json('BatchProgress') },
            '404': { description: 'Batch not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/batches/{batchId}/cancel': {
        post: {
          operationId: 'cancelBatch',
          summary: 'Cancel the batch. Only work that has not been submitted is cancelled; a node already submitting is reported in leftRunning and a succeeded candidate is kept. Descendants of a cancelled node become blocked. No refund is written here: cancellation never implies a refund.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'batchId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Cancelled batch with cancelledNodes and leftRunning' },
            '404': { description: 'Batch not found in this project', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/batches/{batchId}/nodes/{nodeKey}/settle': {
        post: {
          operationId: 'settleBatchNode',
          summary: 'Record a worker outcome for one node. A success keeps its private result reference and becomes final; a failure lets only its dependants block while siblings continue. Reporting success twice is a no-op and never withdraws a produced candidate; a blocked or cancelled node cannot be resettled (409 BATCH_NODE_SETTLED).',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'batchId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'nodeKey', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('SettleBatchNodeRequest') },
          responses: {
            '200': { description: 'Updated batch progress', content: json('BatchProgress') },
            '409': { description: 'The node is already settled (BATCH_NODE_SETTLED)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-quotes/{quoteId}/requote': {
        post: {
          operationId: 'requoteSkillQuote',
          summary: 'Re-quote a frozen quote from its own frozen selection (range, pinned versions, external inputs, buffer, node limit) after anything it was bound to moved. The new quote is priced by the same server-side pipeline and the old quote is marked superseded in the same transaction, so it can never be confirmed afterwards. A confirmed quote is reserved work and cannot be re-quoted (409 QUOTE_ALREADY_CONFIRMED).',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'quoteId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: false, content: json('RequoteRequest') },
          responses: {
            '201': { description: 'New frozen quote; the old quote is superseded', content: json('FrozenQuote') },
            '400': { description: 'Validation failed, the plan can no longer be compiled, or a node cannot be priced', content: json('ErrorEnvelope') },
            '403': { description: 'Not a project member or a route is not allowed', content: json('ErrorEnvelope') },
            '404': { description: 'Quote not found in this project', content: json('ErrorEnvelope') },
            '409': { description: 'The quote is confirmed, or the compiled plan is not confirmable (details.code PLAN_NOT_CONFIRMABLE)', content: json('ErrorEnvelope') },
            '422': { description: 'The re-quote exceeds the remaining project budget', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-quotes/{quoteId}/confirm': {
        post: {
          operationId: 'confirmSkillQuoteBatch',
          summary: 'Confirm one frozen quote as a batch: reserve its full ceiling once, atomically, and write the dispatch intent to the outbox in the same transaction; the worker\'s outbox drain consumes that batch.confirm row and creates the batch even if the client never calls POST .../batch. The quote digest, actor, permission version, project and egress policy version, rate versions, routes, effective skill releases and the remaining budget are re-checked inside the transaction, so a quote that moved is refused with REQUOTE_REQUIRED and the located differences instead of running on stale terms. The Idempotency-Key header is required: the same key with the same quote returns the existing reservation (200, replayed true), the same key with another quote is 409, and a different key for an already confirmed quote is 409.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'quoteId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' }, description: 'Client-chosen key, 1..200 characters. Repeats replay the same reservation.' },
          ],
          requestBody: { required: false, content: json('ConfirmBatchRequest') },
          responses: {
            '201': { description: 'Batch confirmed: reservation held, ledger entry and outbox row written', content: json('BatchConfirmation') },
            '200': { description: 'Replay: the same idempotency key returned the existing reservation', content: json('BatchConfirmation') },
            '400': { description: 'Validation failed (missing key, empty batch, zero cost)', content: json('ErrorEnvelope') },
            '403': { description: 'No budget_confirm permission', content: json('ErrorEnvelope') },
            '404': { description: 'Quote not found in this project', content: json('ErrorEnvelope') },
            '409': { description: 'The quote moved (details.code QUOTE_STALE with differences), was already confirmed with another key, or the key was reused for another quote', content: json('ErrorEnvelope') },
            '422': { description: 'The reserve ceiling exceeds the available project budget', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/batch-confirmations/{idempotencyKey}': {
        get: {
          operationId: 'getBatchConfirmation',
          summary: 'Read the batch a client already confirmed with this idempotency key, so a reconnecting tab can restore the exact reserved batch instead of confirming again. Requires budget_view.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'idempotencyKey', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Batch confirmation', content: json('BatchConfirmation') },
            '403': { description: 'No budget visibility', content: json('ErrorEnvelope') },
            '404': { description: 'No batch was confirmed with this key', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/skill-presets': {
        get: {
          operationId: 'listSkillPresets',
          summary: 'List the three built-in skill combinations (full / art / shoot) and the immutable project preset revisions, newest first.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Built-in combinations and saved project revisions' }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') } },
        },
        post: {
          operationId: 'saveSkillPreset',
          summary: 'Save a project skill preset as a new immutable revision (named skill set, parameter defaults, scope and stop point). A stale baseVersion returns the current revision with merged true instead of overwriting.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '201': { description: 'New preset revision' },
            '200': { description: 'Version conflict: current revision returned for merge' },
            '400': { description: 'Validation failed', content: json('ErrorEnvelope') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/asset-candidates': {
        get: {
          operationId: 'listAssetCandidates',
          summary: 'List produced skill artifacts that can be adopted as asset revisions (character sheets and scene refs), optionally filtered by batchId or output slot. Every candidate carries the frozen input versions it was built from.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'batchId', in: 'query', schema: { type: 'string' } },
            { name: 'slot', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Candidates with input lineage' }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') } },
        },
      },
      '/v1/projects/{projectId}/asset-candidates/{artifactId}/adopt': {
        post: {
          operationId: 'adoptAssetCandidate',
          summary: 'Adopt one produced candidate as a new immutable asset revision linked to the candidate media object. The parent asset is never mutated; a character sheet candidate requires a character asset and a scene ref requires a scene asset.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'artifactId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '201': { description: 'Adopted asset revision' },
            '400': { description: 'Candidate kind does not match the asset kind (CANDIDATE_KIND_MISMATCH)', content: json('ErrorEnvelope') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
            '404': { description: 'Artifact or asset not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/batches/{batchId}/lineage': {
        get: {
          operationId: 'listBatchLineage',
          summary: 'Every artifact a batch produced, ordered by node and unit, each with the frozen input versions, resolved upstream refs and the stored file and media object identifiers.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'batchId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Artifacts with lineage' }, '404': { description: 'Batch not found in this project', content: json('ErrorEnvelope') } },
        },
      },
      '/v1/artifacts/{artifactId}/impact': {
        get: {
          operationId: 'getArtifactImpact',
          summary: 'Query which downstream nodes and shots depend on one artifact, whether those shots are already in a cut and whether it was adopted as an asset revision. Read-only: it never creates a repair plan.',
          parameters: [{ name: 'artifactId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Downstream impact report' },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
            '404': { description: 'Artifact not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/setting-card': {
        get: {
          operationId: 'getSettingCard',
          summary: 'Setting card for one asset: immutable revisions with lock and final flags, every shot bound to the asset with its produced board/video artifacts and cut use, and the shared setup artifacts produced from its revisions.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Setting card', content: json('ContinuitySettingCard') }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') }, '404': { description: 'Asset not found', content: json('ErrorEnvelope') } },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/impact': {
        get: {
          operationId: 'previewAssetImpact',
          summary: 'Downstream preview for replacing an asset look: every shot bound to the revision (with its board/video artifacts and whether it is in a cut), the empty shots explicitly left unchanged and the cut revisions that would be affected. Read-only.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'revisionId', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Impact preview', content: json('ImpactPreview') }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') }, '404': { description: 'Asset not found', content: json('ErrorEnvelope') } },
        },
      },
      '/v1/projects/{projectId}/asset-locks': {
        get: {
          operationId: 'listAssetLocks',
          summary: 'Append-only asset lock ledger for the project (optionally filtered by asset), newest sequence first per asset.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Lock ledger', content: json('AssetLockList') }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') } },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/lock': {
        post: {
          operationId: 'lockAssetRevision',
          summary: 'Append a lock row pinning one asset to one exact revision. While locked, binding another revision of the asset (shot edit, repair plan or quote external input) is refused with ASSET_LOCKED.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json('LockAssetRequest') },
          responses: {
            '201': { description: 'Lock appended', content: json('AssetLock') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
            '404': { description: 'Asset or revision not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/assets/{assetId}/unlock': {
        post: {
          operationId: 'unlockAsset',
          summary: 'Append an unlock row for a locked asset; the pinned revision is kept on the row so the history stays legible.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'assetId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: false, content: json('UnlockAssetRequest') },
          responses: {
            '201': { description: 'Unlock appended', content: json('AssetLock') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
            '409': { description: 'Asset is not locked (ASSET_NOT_LOCKED)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/repair-plans': {
        get: {
          operationId: 'listRepairPlans',
          summary: 'Frozen partial repair plans of the project, newest first, each with its redo/reuse node decisions and the repair quote it created.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Repair plans', content: json('RepairPlanList') }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') } },
        },
        post: {
          operationId: 'createRepairPlan',
          summary: 'Create a partial repair plan for a changed asset revision or produced artifact. The server derives the affected scope from frozen records; only the ticked node keys are redone, every other in-scope node is frozen as reused, a repair quote is created for the ticked items only and no cut revision is modified.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: json('CreateRepairPlanRequest'),
          },
          responses: {
            '201': { description: 'Repair plan with its repair quote', content: json('RepairPlan') },
            '400': { description: 'A ticked node is not affected by the change (REPAIR_NODE_NOT_AFFECTED)', content: json('ErrorEnvelope') },
            '403': { description: 'No content_write permission', content: json('ErrorEnvelope') },
            '409': { description: 'No dispatched batch, or the asset is locked to the revision being repaired (REPAIR_BASE_MISSING, ASSET_LOCKED)', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/repair-plans/{planId}': {
        get: {
          operationId: 'getRepairPlan',
          summary: 'One frozen repair plan with its redo/reuse node decisions and repair quote id.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'planId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Repair plan', content: json('RepairPlan') }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') }, '404': { description: 'Plan not found in this project', content: json('ErrorEnvelope') } },
        },
      },
      '/v1/projects/{projectId}/artifact-versions': {
        get: {
          operationId: 'listArtifactVersions',
          summary: 'Version history of produced artifacts across batches, oldest first, with the quote/batch that produced each version and the asset revision it was adopted as. Filterable by nodeKey or shotId.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'nodeKey', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'shotId', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Artifact versions', content: json('ArtifactVersionList') }, '403': { description: 'Not a project member', content: json('ErrorEnvelope') } },
        },
      },
      '/v1/projects/{projectId}/conversations': {
        get: {
          operationId: 'listConversations',
          summary: 'List conversations for a project, newest activity last. Project members only.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Conversation list', content: json('ConversationList') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
        post: {
          operationId: 'createConversation',
          summary: 'Create a conversation under a project with an unguessable server-side identifier.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: false, content: json('ConversationCreateRequest') },
          responses: {
            '201': { description: 'Conversation created', content: json('Conversation') },
            '403': { description: 'Content write permission required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/conversations/{conversationId}': {
        get: {
          operationId: 'getConversation',
          summary: 'Read one conversation. Access is re-evaluated against the project ACL on every request.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Conversation', content: json('Conversation') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
            '404': { description: 'Conversation not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/conversations/{conversationId}/context': {
        get: {
          operationId: 'getConversationContextSummary',
          summary: 'Read persisted cross-turn context summary cursor and resolved model context metadata.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Context summary state', content: json('ConversationContextSummary') } },
        },
      },
      '/v1/conversations/{conversationId}/compact': {
        post: {
          operationId: 'compactConversationContext',
          summary: 'Manually compact older uncompacted history into a persisted local summary without deleting messages.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { keepRecentMessages: { type: 'integer' }, focus: { type: 'string' } } } } } },
          responses: { '200': { description: 'Compaction result', content: json('ConversationCompactionResult') } },
        },
      },
      '/v1/conversations/{conversationId}/archive': {
        post: {
          operationId: 'archiveConversation',
          summary: 'Archive a conversation; archived conversations keep their history and reject new turns.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Archived conversation', content: json('Conversation') },
            '403': { description: 'Content write permission required', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/conversations/{conversationId}/shot-scope': {
        get: {
          operationId: 'readConversationShotScope',
          summary: 'Read the authoritative shot scope of a conversation. Read-only tools and drafts can only reference shots inside this scope.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Current scope', content: json('ConversationShotScopeResult') } },
        },
        put: {
          operationId: 'setConversationShotScope',
          summary: 'Narrow or reset the conversation shot scope. Requires content_write; every shot id must belong to the project; the context version is bumped so stale scopes are visibly outdated.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('SetConversationShotScopeRequest') },
          responses: { '200': { description: 'Updated scope', content: json('ConversationShotScopeResult') } },
        },
      },
      '/v1/conversations/{conversationId}/planning': {
        get: {
          operationId: 'getConversationPlanning',
          summary: 'Planning preflight for a conversation: configured route, active token rate, per-turn and conversation remaining allowance. Paid planning is disabled when no route, rate or allowance is configured.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Planning preflight', content: json('PlanningPreflight') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/conversations/{conversationId}/messages': {
        post: {
          operationId: 'submitConversationMessage',
          summary: 'Submit a user message as a idempotent turn keyed by clientMessageId. Returns 202 and runs planning in the background, or 200 with replayed=true when the same clientMessageId was already accepted (no duplicate inference). Blocked planning records a failed turn and a planning_blocked event and returns 409 with details.code.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('TurnSubmission') },
          responses: {
            '200': { description: 'Idempotent replay of an existing turn', content: json('TurnSubmissionResponse') },
            '202': { description: 'Turn accepted; events stream through the conversation event log', content: json('TurnSubmissionResponse') },
            '409': { description: 'Paid planning blocked or not configured', content: json('ErrorEnvelope') },
          },
        },
        get: {
          operationId: 'listConversationMessages',
          summary: 'Read persisted conversation messages in sequence order.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } },
          ],
          responses: {
            '200': { description: 'Message page', content: json('ConversationMessageList') },
          },
        },
      },
      '/v1/conversations/{conversationId}/turns': {
        get: {
          operationId: 'listConversationTurns',
          summary: 'List turns of a conversation with status, usage and planning cost.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Turn list', content: json('ConversationTurnList') },
          },
        },
      },
      '/v1/conversations/{conversationId}/turns/{turnId}': {
        get: {
          operationId: 'getConversationTurn',
          summary: 'Read a single turn.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'turnId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Turn', content: json('ConversationTurn') },
            '404': { description: 'Turn not found in this conversation', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/conversations/{conversationId}/turns/{turnId}/cancel': {
        post: {
          operationId: 'cancelConversationTurn',
          summary: 'Cancel a queued or running turn. The in-process adapter aborts its model stream; a terminal turn is returned unchanged.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'turnId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Cancelled turn', content: json('ConversationTurn') },
          },
        },
      },
      '/v1/conversations/{conversationId}/events': {
        get: {
          operationId: 'readConversationEvents',
          summary: 'Cursor-based event log for resumable streaming. Pass the last seen event id as after (or a sequence as afterSeq); reconnects never re-run inference or resubmit turns.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'after', in: 'query', schema: { type: 'string' } },
            { name: 'afterSeq', in: 'query', schema: { type: 'integer', minimum: 0 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } },
            { name: 'turnId', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Event page with nextCursor', content: json('ConversationEventPage') },
          },
        },
      },
      '/v1/conversations/{conversationId}/plans': {
        get: {
          operationId: 'listConversationPlans',
          summary: 'List draft, accepted and superseded planning drafts produced by tools.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Plan list', content: json('ConversationPlanList') },
          },
        },
      },
      '/v1/conversations/{conversationId}/plans/{planId}/accept': {
        post: {
          operationId: 'acceptConversationPlan',
          summary: 'Accept the current draft plan. Drafts are immutable; accepting superseded drafts is rejected.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'planId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Accepted plan', content: json('ConversationPlan') },
            '409': { description: 'Plan was superseded', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/conversations/{conversationId}/tool-audit': {
        get: {
          operationId: 'listConversationToolAudit',
          summary: 'Read-only tool invocation audit: actor, tool, object id/version, route and result code. Prompt bodies and signed URLs are not recorded.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } },
          ],
          responses: {
            '200': { description: 'Tool audit entries', content: json('ToolAuditList') },
          },
        },
      },
      '/v1/conversations/{conversationId}/draft-validation': {
        post: {
          operationId: 'validateConversationDraft',
          summary: 'Validate a structured draft (script, shots, production plan, per-shot inputs, skill plan) against its schema, locked source text and locked facts. Invalid JSON or schema failures are preserved as draft attempts with repair hints and never supersede an existing draft.',
          parameters: [{ name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('DraftValidationRequest') },
          responses: {
            '200': { description: 'Validation result with preserved attempt when rejected', content: json('DraftValidationResult') },
          },
        },
      },
      '/v1/conversations/{conversationId}/draft-attempts': {
        get: {
          operationId: 'listConversationDraftAttempts',
          summary: 'Append-only log of draft attempts, including rejected drafts with their raw payload, issues and repair hints.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'outcome', in: 'query', schema: { enum: ['accepted', 'invalid_json', 'schema_invalid', 'locked_content_modified'] } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } },
          ],
          responses: { '200': { description: 'Draft attempts', content: json('DraftAttemptList') } },
        },
      },
      '/v1/projects/{projectId}/locked-spans': {
        get: {
          operationId: 'listLockedSpans',
          summary: 'List locked source text spans (dialogue, ad copy, confirmed facts) derived from stored script paragraphs.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'revisionId', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Locked spans', content: json('LockedSpanList') } },
        },
        post: {
          operationId: 'createLockedSpan',
          summary: 'Lock a half-open range of a stored script paragraph. The excerpt and hash are read from the stored paragraph; callers cannot lock invented text. Requires content_write.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateLockedSpanRequest') },
          responses: {
            '201': { description: 'Locked span', content: json('LockedSpan') },
            '400': { description: 'Invalid range or excerpt mismatch', content: json('ErrorEnvelope') },
            '403': { description: 'Reviewer or non-member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/locked-facts': {
        get: {
          operationId: 'listLockedFacts',
          summary: 'List locked facts (ad copy, brand claims, confirmed canon) that drafts may not rewrite.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Locked facts', content: json('LockedFactList') } },
        },
        post: {
          operationId: 'createLockedFact',
          summary: 'Lock a confirmed fact. Locking the same label and value is idempotent; a different value is a new immutable version. Requires content_write.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json('CreateLockedFactRequest') },
          responses: {
            '201': { description: 'Locked fact', content: json('LockedFact') },
            '400': { description: 'Invalid fact', content: json('ErrorEnvelope') },
            '403': { description: 'Reviewer or non-member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/agent/planning-config': {
        get: {
          operationId: 'getPlanningConfig',
          summary: 'Instance administrator: read the paid planning route, limits and operation.',
          responses: {
            '200': { description: 'Planning config', content: json('PlanningConfigEnvelope') },
            '403': { description: 'Instance administrator only', content: json('ErrorEnvelope') },
          },
        },
        put: {
          operationId: 'updatePlanningConfig',
          summary: 'Instance administrator: update the paid planning route and limits. Changes are appended to the immutable planning config audit log.',
          requestBody: { required: true, content: json('PlanningConfigUpdate') },
          responses: {
            '200': { description: 'Updated planning config', content: json('PlanningConfigEnvelope') },
            '403': { description: 'Instance administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/agent/planning-config/audit': {
        get: {
          operationId: 'listPlanningConfigAudit',
          summary: 'Instance administrator: append-only audit of planning config changes.',
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } }],
          responses: {
            '200': { description: 'Planning config audit entries', content: json('PlanningConfigAuditList') },
          },
        },
      },
      '/v1/admin/agent/safety': {
        get: {
          operationId: 'getAgentSafety',
          summary: 'Instance administrator: read the Agent instance switch, telemetry retention window and audit detail mode.',
          responses: {
            '200': { description: 'Agent safety state', content: json('AgentSafetyEnvelope') },
            '403': { description: 'Instance administrator only', content: json('ErrorEnvelope') },
          },
        },
        put: {
          operationId: 'updateAgentSafety',
          summary: 'Instance administrator: switch the Agent off or on and set the retention policy. Changes append the planning config audit log; history, plans and audit rows are kept.',
          requestBody: { required: true, content: json('AgentSafetyUpdate') },
          responses: {
            '200': { description: 'Updated safety state', content: json('AgentSafetyEnvelope') },
            '400': { description: 'Invalid policy value', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/agent/metrics': {
        get: {
          operationId: 'readAgentToolMetrics',
          summary: 'Instance administrator: tool-call and turn metrics over a window. Counts and result codes only.',
          parameters: [
            { name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'until', in: 'query', schema: { type: 'string', format: 'date-time' } },
          ],
          responses: {
            '200': { description: 'Agent metrics', content: json('AgentMetricsEnvelope') },
            '403': { description: 'Instance administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/agent/metrics/prune': {
        post: {
          operationId: 'pruneAgentTelemetry',
          summary: 'Instance administrator: prune telemetry older than the retention window. Audit rows, conversations and plans are never pruned.',
          requestBody: { required: false, content: json('AgentMetricsPruneRequest') },
          responses: {
            '200': { description: 'Prune summary', content: json('AgentMetricsPruneResult') },
            '403': { description: 'Instance administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/conversations/{conversationId}/agent-metrics': {
        get: {
          operationId: 'readConversationAgentMetrics',
          summary: 'Project members (read): tool-call and turn metrics for one conversation.',
          parameters: [
            { name: 'conversationId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' } },
          ],
          responses: {
            '200': { description: 'Conversation metrics', content: json('AgentMetricsEnvelope') },
            '403': { description: 'Not a project member', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/sync-overview': {
        get: {
          operationId: 'getProjectSyncOverview',
          summary: 'Cross-client sync overview (P4-06): one read-only aggregate for the PC workspace and the phone. Returns the project summary and caller role, the effective skill combination with presets and pins, the caller\'s latest frozen quote with its live freshness report and approval scope (null without budget_view), every setting card with its produced artifacts and inline preview target, the allowed egress routes, and the shots still waiting on review or repair.',
          parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Cross-client sync overview', content: json('SyncOverview') },
            '403': { description: 'FORBIDDEN: read permission is required', content: json('ErrorEnvelope') },
            '404': { description: 'Project not found', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/admin/operations/overview': {
        get: {
          operationId: 'getOperationsOverview',
          summary: 'Instance administrator only (P5-04): operations baseline covering queue depth/latency, pending-review and over-budget costs, collection failures, expired temporary links, storage headroom, backup freshness and structured recovery alerts.',
          parameters: [
            { name: 'queueLagP95Ms', in: 'query', schema: { type: 'number', minimum: 0 } },
            { name: 'queueBacklogMax', in: 'query', schema: { type: 'number', minimum: 0 } },
            { name: 'pendingReviewCountMax', in: 'query', schema: { type: 'number', minimum: 0 } },
            { name: 'backupWarnHours', in: 'query', schema: { type: 'number', minimum: 0 } },
            { name: 'backupCriticalHours', in: 'query', schema: { type: 'number', minimum: 0 } },
          ],
          responses: {
            '200': { description: 'Operations overview with structured alerts', content: json('OperationsOverview') },
            '401': { description: 'Unauthenticated', content: json('ErrorEnvelope') },
            '403': { description: 'Instance administrator only', content: json('ErrorEnvelope') },
          },
        },
      },
      '/v1/projects/{projectId}/setting-artifacts/{artifactId}/preview': {
        get: {
          operationId: 'getSettingArtifactPreview',
          summary: 'Inline image preview (P4-06) of a produced setting artifact (characterSheet or sceneRefs) for any project member with read permission. Prefers an immutable thumbnail derivative, otherwise streams the artifact image with private, no-store caching. Preview only; never grants original-file download.',
          parameters: [
            { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'artifactId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Image bytes', content: { 'image/*': { schema: { type: 'string', format: 'binary' } } } },
            '404': { description: 'SETTING_ARTIFACT_NOT_FOUND or SETTING_ARTIFACT_PREVIEW_UNAVAILABLE', content: json('ErrorEnvelope') },
          },
        },
      },
    },
    components: {
      schemas: {
        OperationsOverview: {
          type: 'object', additionalProperties: true,
          required: ['version', 'generatedAt', 'databaseKind', 'status', 'thresholds', 'queue', 'costs', 'collection', 'storage', 'backups', 'recovery', 'alerts'],
          properties: {
            version: { type: 'string' }, generatedAt: { type: 'string' }, databaseKind: { enum: ['postgres', 'sqlite'] },
            status: { enum: ['ok', 'warning', 'critical'] },
            thresholds: { type: 'object', additionalProperties: true },
            queue: { type: 'object', additionalProperties: true },
            costs: { type: 'object', additionalProperties: true },
            collection: { type: 'object', additionalProperties: true },
            storage: { type: 'object', additionalProperties: true },
            backups: { type: 'object', additionalProperties: true },
            recovery: { type: 'object', additionalProperties: true },
            alerts: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['code', 'severity', 'category', 'message', 'remedy', 'details'],
                properties: {
                  code: { type: 'string' }, severity: { enum: ['info', 'warning', 'critical'] },
                  category: { enum: ['queue', 'cost', 'collection', 'storage', 'backup', 'recovery'] },
                  message: { type: 'string' }, remedy: { type: 'string' },
                  details: { type: 'object', additionalProperties: true },
                },
              },
            },
          },
        },
        SyncOverview: {
          type: 'object', additionalProperties: false,
          required: ['version', 'generatedAt', 'project', 'combination', 'approvalScope', 'settingCards', 'egress', 'repairShots', 'counts'],
          properties: {
            version: { type: 'string' }, generatedAt: { type: 'string', format: 'date-time' },
            project: {
              type: 'object', additionalProperties: false,
              required: ['id', 'name', 'template', 'aspect', 'status', 'budgetLimit', 'egressPolicy', 'policyVersion', 'role'],
              properties: {
                id: { type: 'string' }, name: { type: 'string' }, template: { type: 'string' }, aspect: { type: 'string' },
                status: { type: 'string' }, budgetLimit: { type: 'integer' }, egressPolicy: { type: 'string' },
                policyVersion: { type: 'integer' }, role: { enum: ['owner', 'editor', 'reviewer'] },
              },
            },
            combination: {
              type: 'object', additionalProperties: false,
              required: ['skills', 'pins', 'presets', 'builtinPresets'],
              properties: {
                skills: {
                  type: 'array',
                  items: {
                    type: 'object', additionalProperties: false,
                    required: ['packageId', 'title', 'description', 'kind', 'scope', 'origin', 'releaseId', 'version', 'status', 'pinned', 'permissions', 'versions'],
                    properties: {
                      packageId: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' },
                      kind: { type: 'string' }, scope: { type: 'string' }, origin: { type: 'string' },
                      releaseId: { type: 'string' }, version: { type: 'string' }, status: { type: 'string' },
                      pinned: { type: 'boolean' }, permissions: { type: 'array', items: { type: 'string' } },
                      versions: { type: 'array', items: { type: 'object' } },
                    },
                  },
                },
                pins: { type: 'array', items: { type: 'object' } },
                presets: { type: 'array', items: { type: 'object' } },
                builtinPresets: { type: 'array', items: { type: 'object' } },
              },
            },
            approvalScope: {
              type: ['object', 'null'],
              description: 'Caller\'s latest frozen quote with live freshness; null for roles without budget_view.',
              properties: {
                quoteId: { type: 'string' }, status: { type: 'string' }, currency: { type: 'string' },
                totalAmount: { type: 'integer' }, reserveCeiling: { type: 'integer' }, digest: { type: 'string' },
                skillPlanDigest: { type: ['string', 'null'] }, scopeMode: { enum: ['project', 'shots'] },
                scopeShotIds: { type: 'array', items: { type: 'string' } },
                shotIds: { type: 'array', items: { type: 'string' } },
                shots: { type: 'array', items: { type: 'object' } },
                nodeCount: { type: 'integer' }, selection: { type: 'array', items: { type: 'object' } },
                expiresAt: { type: 'string' }, quotedAt: { type: ['string', 'null'] },
                actorUserId: { type: ['string', 'null'] }, supersededByQuoteId: { type: ['string', 'null'] },
                fresh: { type: 'boolean' }, checkedAt: { type: 'string' },
                differences: { type: 'array', items: { type: 'object' } },
                canConfirm: { type: 'boolean' }, canRequote: { type: 'boolean' },
                blockingReasons: { type: 'array', items: { type: 'string' } },
                batchId: { type: ['string', 'null'] }, budget: { type: 'object' },
              },
            },
            settingCards: { type: 'array', items: { type: 'object' } },
            egress: {
              type: 'object', additionalProperties: false,
              required: ['egressPolicy', 'policyVersion', 'updatedAt', 'routes'],
              properties: {
                egressPolicy: { type: 'string' }, policyVersion: { type: 'integer' }, updatedAt: { type: 'string' },
                routes: { type: 'array', items: { type: 'object' } },
              },
            },
            repairShots: { type: 'array', items: { type: 'object' } },
            counts: {
              type: 'object', additionalProperties: false,
              required: ['skills', 'settingCards', 'routes', 'repairShots'],
              properties: {
                skills: { type: 'integer' }, settingCards: { type: 'integer' },
                routes: { type: 'integer' }, repairShots: { type: 'integer' },
              },
            },
          },
        },
        Channel: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'name', 'protocol', 'baseUrl', 'region', 'zone', 'concurrencyLimit', 'rateLimitPerMinute', 'availableAccounts', 'keyRef', 'keyStatus', 'keyMaskedHint', 'rateTableVersion', 'dataPolicy', 'status', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            protocol: { enum: ['openai_compatible', 'anthropic_compatible', 'xai_video', 'runway', 'luma', 'gemini', 'deepseek', 'internal_http', 'mock_vendor', 'ark_video'] },
            baseUrl: { type: 'string' },
            region: { type: 'string' },
            zone: { enum: ['internal', 'external'] },
            concurrencyLimit: { type: 'integer' },
            rateLimitPerMinute: { type: 'integer' },
            availableAccounts: { type: 'array', items: { type: 'string' } },
            keyRef: { type: ['string', 'null'] },
            keyStatus: { enum: ['active', 'disabled', 'rotated', null] },
            keyMaskedHint: { type: ['string', 'null'] },
            rateTableVersion: { type: ['string', 'null'] },
            dataPolicy: { type: 'object' },
            status: { enum: ['active', 'disabled'] },
            apiKey: { type: 'string', description: 'Optional new API key to set/rotate atomically with channel config; never returned.' },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
        ChannelList: {
          type: 'object',
          additionalProperties: false,
          required: ['channels'],
          properties: { channels: { type: 'array', items: { $ref: '#/components/schemas/Channel' } } },
        },
        CreateChannelRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'protocol', 'baseUrl', 'region', 'concurrencyLimit', 'rateLimitPerMinute'],
          properties: {
            name: { type: 'string', maxLength: 120 },
            protocol: { enum: ['openai_compatible', 'anthropic_compatible', 'xai_video', 'runway', 'luma', 'gemini', 'deepseek', 'internal_http', 'mock_vendor', 'ark_video'] },
            baseUrl: { type: 'string' },
            region: { type: 'string', maxLength: 64 },
            zone: { enum: ['internal', 'external'] },
            concurrencyLimit: { type: 'integer', minimum: 1 },
            rateLimitPerMinute: { type: 'integer', minimum: 1 },
            availableAccounts: { type: 'array', items: { type: 'string' } },
            dataPolicy: { type: 'object' },
            apiKey: { type: 'string', writeOnly: true },
            keyLabel: { type: 'string' },
          },
        },
        UpdateChannelRequest: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', maxLength: 120 },
            protocol: { enum: ['openai_compatible', 'anthropic_compatible', 'xai_video', 'runway', 'luma', 'gemini', 'deepseek', 'internal_http', 'mock_vendor', 'ark_video'] },
            baseUrl: { type: 'string' },
            region: { type: 'string', maxLength: 64 },
            zone: { enum: ['internal', 'external'] },
            concurrencyLimit: { type: 'integer', minimum: 1 },
            rateLimitPerMinute: { type: 'integer', minimum: 1 },
            availableAccounts: { type: 'array', items: { type: 'string' } },
            dataPolicy: { type: 'object' },
            status: { enum: ['active', 'disabled'] },
          },
        },
        ChannelKey: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'channelId', 'label', 'maskedHint', 'status', 'rotatedFromKeyId', 'createdAt', 'updatedAt', 'disabledAt', 'rotatedAt'],
          properties: {
            id: { type: 'string' },
            channelId: { type: 'string' },
            label: { type: 'string' },
            maskedHint: { type: 'string' },
            status: { enum: ['active', 'disabled', 'rotated'] },
            rotatedFromKeyId: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
            disabledAt: { type: ['string', 'null'] },
            rotatedAt: { type: ['string', 'null'] },
          },
        },
        ChannelKeyResult: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'channel'],
          properties: { key: { $ref: '#/components/schemas/ChannelKey' }, channel: { $ref: '#/components/schemas/Channel' } },
        },
        ChannelKeyList: {
          type: 'object',
          additionalProperties: false,
          required: ['keys'],
          properties: { keys: { type: 'array', items: { $ref: '#/components/schemas/ChannelKey' } } },
        },
        SetChannelKeyRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['secret'],
          properties: { secret: { type: 'string', writeOnly: true }, label: { type: 'string', maxLength: 120 } },
        },
        RotateChannelKeyRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['secret'],
          properties: { secret: { type: 'string', writeOnly: true }, label: { type: 'string', maxLength: 120 }, note: { type: 'string' } },
        },
        DisableChannelKeyRequest: {
          type: 'object',
          additionalProperties: false,
          properties: { note: { type: 'string' } },
        },
        KeyAuditEvent: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'channelId', 'keyId', 'action', 'actorUserId', 'previousKeyId', 'note', 'createdAt'],
          properties: {
            id: { type: 'string' },
            channelId: { type: 'string' },
            keyId: { type: 'string' },
            action: { enum: ['created', 'rotated', 'disabled'] },
            actorUserId: { type: ['string', 'null'] },
            previousKeyId: { type: ['string', 'null'] },
            note: { type: 'string' },
            createdAt: { type: 'string' },
          },
        },
        KeyAuditList: {
          type: 'object',
          additionalProperties: false,
          required: ['events'],
          properties: { events: { type: 'array', items: { $ref: '#/components/schemas/KeyAuditEvent' } } },
        },
        RateItem: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'operation', 'unit', 'variant', 'unitAmount', 'minimumCharge', 'spec'],
          properties: {
            id: { type: 'string' },
            operation: { type: 'string' },
            unit: { enum: ['token', 'image', 'second', 'request', 'minute'] },
            variant: { type: 'string' },
            unitAmount: { type: 'integer', minimum: 0 },
            minimumCharge: { type: 'integer', minimum: 0 },
            spec: { type: 'object' },
          },
        },
        RateVersion: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'channelId', 'version', 'currency', 'note', 'supersedesId', 'createdAt', 'items'],
          properties: {
            id: { type: 'string' },
            channelId: { type: 'string' },
            version: { type: 'string' },
            currency: { type: 'string' },
            note: { type: 'string' },
            supersedesId: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
            items: { type: 'array', items: { $ref: '#/components/schemas/RateItem' } },
          },
        },
        RateVersionList: {
          type: 'object',
          additionalProperties: false,
          required: ['versions'],
          properties: { versions: { type: 'array', items: { $ref: '#/components/schemas/RateVersion' } } },
        },
        PublishRateRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['version', 'items'],
          properties: {
            version: { type: 'string', maxLength: 64 },
            currency: { type: 'string' },
            note: { type: 'string' },
            items: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['operation', 'unit', 'unitAmount'],
                properties: {
                  operation: { type: 'string' },
                  unit: { enum: ['token', 'image', 'second', 'request', 'minute'] },
                  variant: { type: 'string' },
                  unitAmount: { type: 'integer', minimum: 0 },
                  minimumCharge: { type: 'integer', minimum: 0 },
                  spec: { type: 'object' },
                },
              },
            },
          },
        },
        PublishRateResult: {
          type: 'object',
          additionalProperties: false,
          required: ['rateVersion', 'channel'],
          properties: { rateVersion: { $ref: '#/components/schemas/RateVersion' }, channel: { $ref: '#/components/schemas/Channel' } },
        },
        Capability: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'channelId', 'modelId', 'modelVersion', 'operation', 'region', 'status', 'documentationUrl', 'lastVerifiedAt', 'passedTests', 'limits', 'trialProjectIds', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' },
            channelId: { type: 'string' },
            modelId: { type: 'string' },
            modelVersion: { type: 'string' },
            operation: { type: 'string' },
            region: { type: 'string' },
            status: { enum: ['pending_verification', 'trial', 'enabled', 'paused', 'retired'] },
            documentationUrl: { type: 'string' },
            lastVerifiedAt: { type: ['string', 'null'] },
            passedTests: { type: 'array', items: { type: 'string' } },
            limits: { type: 'object' },
            contextWindow: { type: ['integer', 'null'] }, maxOutputTokens: { type: ['integer', 'null'] },
            autoCompactThreshold: { type: ['number', 'null'] }, autoCompactEnabled: { type: 'boolean' },
            supportsVision: { type: 'boolean' }, supportsReasoning: { type: 'boolean' }, applySmartDefaults: { type: 'boolean' },
            trialProjectIds: { type: 'array', items: { type: 'string' } },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
        CapabilityList: {
          type: 'object',
          additionalProperties: false,
          required: ['capabilities'],
          properties: { capabilities: { type: 'array', items: { $ref: '#/components/schemas/Capability' } } },
        },
        CreateCapabilityRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['modelId', 'modelVersion', 'operation', 'region', 'documentationUrl'],
          properties: {
            modelId: { type: 'string' },
            modelVersion: { type: 'string' },
            operation: { type: 'string' },
            region: { type: 'string' },
            documentationUrl: { type: 'string' },
            status: { enum: ['pending_verification', 'trial', 'enabled', 'paused', 'retired'] },
            lastVerifiedAt: { type: ['string', 'null'] },
            passedTests: { type: 'array', items: { type: 'string' } },
            limits: { type: 'object' },
            trialProjectIds: { type: 'array', items: { type: 'string' } },
          },
        },
        UpdateCapabilityRequest: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { enum: ['pending_verification', 'trial', 'enabled', 'paused', 'retired'] },
            documentationUrl: { type: 'string' },
            lastVerifiedAt: { type: ['string', 'null'] },
            passedTests: { type: 'array', items: { type: 'string' } },
            limits: { type: 'object' },
            trialProjectIds: { type: 'array', items: { type: 'string' } },
          },
        },
        CapabilityStatusRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: {
            status: { enum: ['pending_verification', 'trial', 'enabled', 'paused', 'retired'] },
            lastVerifiedAt: { type: ['string', 'null'] },
          },
        },
        ContractCase: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'status', 'detail'],
          properties: {
            name: { type: 'string' },
            status: { enum: ['passed', 'failed', 'skipped'] },
            detail: { type: 'string' },
          },
        },
        ContractRun: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'channelId', 'capabilityId', 'modelId', 'modelVersion', 'operation', 'inputCombination', 'adapterVersion', 'suiteVersion', 'status', 'cases', 'durationMs', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' },
            channelId: { type: 'string' },
            capabilityId: { type: ['string', 'null'] },
            modelId: { type: 'string' },
            modelVersion: { type: 'string' },
            operation: { type: 'string' },
            inputCombination: { type: 'string' },
            adapterVersion: { type: 'string' },
            suiteVersion: { type: 'string' },
            status: { enum: ['passed', 'failed'] },
            cases: { type: 'array', items: { $ref: '#/components/schemas/ContractCase' } },
            durationMs: { type: 'integer' },
            createdBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
          },
        },
        ContractRunList: {
          type: 'object',
          additionalProperties: false,
          required: ['runs'],
          properties: { runs: { type: 'array', items: { $ref: '#/components/schemas/ContractRun' } } },
        },
        ContractComboStatus: {
          type: 'object',
          additionalProperties: false,
          required: ['combo', 'description', 'tokens', 'supported', 'status', 'lastRunId', 'lastRunAt', 'adapterVersion', 'suiteVersion', 'verified', 'cases'],
          properties: {
            combo: { type: 'string' },
            description: { type: 'string' },
            tokens: { type: 'array', items: { type: 'string' } },
            supported: { type: 'boolean' },
            status: { enum: ['passed', 'failed', 'never'] },
            lastRunId: { type: ['string', 'null'] },
            lastRunAt: { type: ['string', 'null'] },
            adapterVersion: { type: ['string', 'null'] },
            suiteVersion: { type: ['string', 'null'] },
            verified: { type: 'boolean' },
            cases: { type: 'array', items: { $ref: '#/components/schemas/ContractCase' } },
          },
        },
        ContractMatrixRow: {
          type: 'object',
          additionalProperties: false,
          required: ['channelId', 'channelName', 'protocol', 'channelStatus', 'capabilityId', 'modelId', 'modelVersion', 'operation', 'region', 'capabilityStatus', 'lastVerifiedAt', 'passedTests', 'combos'],
          properties: {
            channelId: { type: 'string' },
            channelName: { type: 'string' },
            protocol: { type: 'string' },
            channelStatus: { type: 'string' },
            capabilityId: { type: 'string' },
            modelId: { type: 'string' },
            modelVersion: { type: 'string' },
            operation: { type: 'string' },
            region: { type: 'string' },
            capabilityStatus: { enum: ['pending_verification', 'trial', 'enabled', 'paused', 'retired'] },
            lastVerifiedAt: { type: ['string', 'null'] },
            passedTests: { type: 'array', items: { type: 'string' } },
            combos: { type: 'array', items: { $ref: '#/components/schemas/ContractComboStatus' } },
          },
        },
        ContractMatrix: {
          type: 'object',
          additionalProperties: false,
          required: ['suiteVersion', 'adapterVersions', 'rows'],
          properties: {
            suiteVersion: { type: 'string' },
            adapterVersions: { type: 'object', additionalProperties: { type: 'string' } },
            rows: { type: 'array', items: { $ref: '#/components/schemas/ContractMatrixRow' } },
          },
        },
        ContractOperationDefinition: {
          type: 'object',
          additionalProperties: false,
          required: ['operation', 'family', 'combos'],
          properties: {
            operation: { type: 'string' },
            family: { enum: ['image', 'video', 'other'] },
            combos: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['combo', 'description', 'tokens', 'protocols'],
                properties: {
                  combo: { type: 'string' },
                  description: { type: 'string' },
                  tokens: { type: 'array', items: { type: 'string' } },
                  protocols: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
        },
        ContractDefinitions: {
          type: 'object',
          additionalProperties: false,
          required: ['suiteVersion', 'adapterVersions', 'operations'],
          properties: {
            suiteVersion: { type: 'string' },
            adapterVersions: { type: 'object', additionalProperties: { type: 'string' } },
            operations: { type: 'array', items: { $ref: '#/components/schemas/ContractOperationDefinition' } },
          },
        },
        RunContractRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['operation', 'inputCombination'],
          properties: {
            operation: { type: 'string' },
            inputCombination: { type: 'string' },
            capabilityId: { type: 'string' },
            modelId: { type: 'string' },
            modelVersion: { type: 'string' },
            region: { type: 'string' },
            maxPolls: { type: 'integer', minimum: 1, maximum: 200 },
            pollIntervalMs: { type: 'integer', minimum: 0, maximum: 60000 },
            noPause: { type: 'boolean' },
          },
        },
        RunContractResult: {
          type: 'object',
          additionalProperties: false,
          required: ['run', 'capability', 'capabilityPaused'],
          properties: {
            run: { $ref: '#/components/schemas/ContractRun' },
            capability: { $ref: '#/components/schemas/Capability' },
            capabilityPaused: { type: 'boolean' },
          },
        },
        Liveness: {
          type: 'object',
          additionalProperties: false,
          required: ['status', 'version', 'requestId'],
          properties: {
            status: { const: 'ok' },
            version: { type: 'string' },
            requestId: { type: 'string' },
            clientPolicy: {
              type: 'object',
              additionalProperties: false,
              properties: {
                desktop: { $ref: '#/components/schemas/ClientChannelPolicy' },
                mobile: { $ref: '#/components/schemas/ClientChannelPolicy' },
              },
            },
          },
        },
        ClientChannelPolicy: {
          type: 'object',
          additionalProperties: false,
          properties: {
            minVersion: { type: 'string' },
            latestVersion: { type: 'string' },
            downloadUrl: { type: 'string' },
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
        QuoteItem: {
          type: 'object',
          additionalProperties: false,
          required: ['shotId', 'skillId', 'operation', 'route', 'zone', 'quantity', 'unitAmount'],
          properties: {
            shotId: { type: ['string', 'null'] },
            skillId: { type: 'string' },
            operation: { type: 'string' },
            route: { type: 'string' },
            channelId: { type: 'string' },
            region: { type: 'string' },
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
          required: ['id', 'quoteId', 'shotId', 'skillId', 'operation', 'route', 'zone', 'routeClassificationId', 'quantity', 'unitAmount', 'amount'],
          properties: {
            id: { type: 'string' },
            quoteId: { type: 'string' },
            shotId: { type: ['string', 'null'] },
            skillId: { type: 'string' },
            operation: { type: 'string' },
            route: { type: 'string' },
            zone: { enum: ['internal', 'external'] },
            routeClassificationId: { type: ['string', 'null'] },
            quantity: { type: 'integer' },
            unitAmount: { type: 'integer' },
            amount: { type: 'integer' },
          },
        },
        Quote: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'status', 'currency', 'totalAmount', 'reserveCeiling', 'reservedAmount', 'digest', 'rateVersion', 'policyVersion', 'expiresAt', 'items'],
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
            policyVersion: { type: 'integer', minimum: 1 },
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
          required: ['entryType', 'amount', 'note'],
          properties: {
            entryType: { enum: ['refund', 'dispute', 'adjust'] },
            amount: { type: 'integer' },
            note: { type: 'string', minLength: 1, maxLength: 500, description: 'Audit justification required for every manual ledger entry' },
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
          required: ['id', 'projectId', 'reservationId', 'kind', 'idempotencyKey', 'state', 'payload', 'inputDigest', 'attemptNo', 'remoteId', 'resultRef', 'resultChecksum', 'nextRunAt', 'leaseOwner', 'leaseExpiresAt', 'errorCode', 'errorMessage', 'channelId', 'usage', 'createdAt', 'updatedAt', 'completedAt'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            reservationId: { type: ['string', 'null'] },
            kind: { type: 'string' },
            idempotencyKey: { type: 'string' },
            state: { $ref: '#/components/schemas/JobState' },
            payload: { type: 'object' },
            channelId: { type: ['string', 'null'] },
            usage: { type: ['object', 'null'] },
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
            channelId: { type: ['string', 'null'] },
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
        CreatePairingCodeRequest: {
          type: 'object',
          additionalProperties: false,
          properties: { ttlMs: { type: 'integer', minimum: 1000, maximum: 600000 } },
        },
        PairingCode: {
          type: 'object',
          additionalProperties: false,
          required: ['pairing'],
          properties: {
            pairing: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'code', 'displayCode', 'createdAt', 'expiresAt'],
              properties: {
                id: { type: 'string' }, code: { type: 'string', minLength: 6, maxLength: 6 },
                displayCode: { type: 'string' }, createdAt: { type: 'string' }, expiresAt: { type: 'string' },
              },
            },
          },
        },
        CreatePairingCodeResult: { $ref: '#/components/schemas/PairingCode' },
        PairingSummary: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'status', 'deviceName', 'devicePlatform', 'sessionId', 'createdAt', 'expiresAt', 'claimedAt'],
          properties: {
            id: { type: 'string' }, status: { type: 'string', enum: ['pending', 'claimed', 'cancelled'] },
            deviceName: { type: 'string' }, devicePlatform: { type: ['string', 'null'], enum: ['ios', 'android', 'other', null] },
            sessionId: { type: ['string', 'null'] }, createdAt: { type: 'string' }, expiresAt: { type: 'string' },
            claimedAt: { type: ['string', 'null'] },
          },
        },
        PairingList: {
          type: 'object', additionalProperties: false, required: ['pairings'],
          properties: { pairings: { type: 'array', items: { $ref: '#/components/schemas/PairingSummary' } } },
        },
        PairingEnvelope: {
          type: 'object', additionalProperties: false, required: ['pairing'],
          properties: { pairing: { $ref: '#/components/schemas/PairingSummary' } },
        },
        ClaimPairingRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: {
            code: { type: 'string', minLength: 6, maxLength: 12 },
            deviceName: { type: 'string', maxLength: 80 },
            platform: { type: 'string', enum: ['ios', 'android', 'other'] },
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
          required: ['id', 'name', 'template', 'aspect', 'status', 'budgetLimit', 'egressPolicy', 'policyVersion', 'role', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            template: { type: 'string', enum: ['comic_drama', 'live_drama', 'brand_film'] },
            aspect: { type: 'string' },
            status: { type: 'string', enum: ['active', 'archived'] },
            budgetLimit: { type: 'integer' },
            egressPolicy: { enum: ['external_allowed', 'internal_only'] },
            policyVersion: { type: 'integer', minimum: 1 },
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
            egressPolicy: { enum: ['external_allowed', 'internal_only'] },
          },
        },
        ProjectPolicyRevision: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'policyVersion', 'egressPolicy', 'actorUserId', 'note', 'createdAt'],
          properties: {
            id: { type: 'string' },
            projectId: { type: 'string' },
            policyVersion: { type: 'integer', minimum: 1 },
            egressPolicy: { enum: ['external_allowed', 'internal_only'] },
            actorUserId: { type: ['string', 'null'] },
            note: { type: 'string' },
            createdAt: { type: 'string' },
          },
        },
        ProjectPolicy: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'egressPolicy', 'policyVersion', 'updatedAt'],
          properties: {
            projectId: { type: 'string' },
            egressPolicy: { enum: ['external_allowed', 'internal_only'] },
            policyVersion: { type: 'integer', minimum: 1 },
            updatedAt: { type: 'string' },
          },
        },
        ProjectPolicyDetail: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'egressPolicy', 'policyVersion', 'updatedAt', 'revisions'],
          properties: {
            projectId: { type: 'string' },
            egressPolicy: { enum: ['external_allowed', 'internal_only'] },
            policyVersion: { type: 'integer', minimum: 1 },
            updatedAt: { type: 'string' },
            revisions: { type: 'array', items: { $ref: '#/components/schemas/ProjectPolicyRevision' } },
          },
        },
        SetProjectPolicyRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['egressPolicy'],
          properties: {
            egressPolicy: { enum: ['external_allowed', 'internal_only'] },
            note: { type: 'string', maxLength: 500 },
          },
        },
        SetProjectPolicyResult: {
          type: 'object',
          additionalProperties: false,
          required: ['changed', 'policy', 'revision'],
          properties: {
            changed: { type: 'boolean' },
            policy: { $ref: '#/components/schemas/ProjectPolicy' },
            revision: { anyOf: [{ $ref: '#/components/schemas/ProjectPolicyRevision' }, { type: 'null' }] },
          },
        },
        RouteClassification: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'routeId', 'channelId', 'region', 'zone', 'source', 'classifiedBy', 'createdAt'],
          properties: {
            id: { type: 'string' },
            routeId: { type: 'string' },
            channelId: { type: 'string' },
            region: { type: 'string' },
            zone: { enum: ['internal', 'external'] },
            source: { const: 'channel_zone' },
            classifiedBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
          },
        },
        RouteClassificationList: {
          type: 'object',
          additionalProperties: false,
          required: ['classifications'],
          properties: { classifications: { type: 'array', items: { $ref: '#/components/schemas/RouteClassification' } } },
        },
        ClassifyRouteRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['routeId', 'channelId', 'region'],
          properties: {
            routeId: { type: 'string', maxLength: 300 },
            channelId: { type: 'string' },
            region: { type: 'string', maxLength: 64 },
          },
        },
        AllowedRoute: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'routeId', 'channelId', 'region', 'zone', 'source', 'classifiedBy', 'createdAt', 'channelName', 'protocol', 'channelStatus'],
          properties: {
            id: { type: 'string' },
            routeId: { type: 'string' },
            channelId: { type: 'string' },
            region: { type: 'string' },
            zone: { enum: ['internal', 'external'] },
            source: { const: 'channel_zone' },
            classifiedBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
            channelName: { type: 'string' },
            protocol: { type: 'string' },
            channelStatus: { type: 'string' },
          },
        },
        AllowedRouteList: {
          type: 'object',
          additionalProperties: false,
          required: ['policy', 'routes'],
          properties: {
            policy: { $ref: '#/components/schemas/ProjectPolicy' },
            routes: { type: 'array', items: { $ref: '#/components/schemas/AllowedRoute' } },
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
        ShotStatus: { type: 'string', enum: ['planned', 'review', 'approved', 'archived'] },
        AssetKind: { type: 'string', enum: ['character', 'costume', 'scene', 'prop'] },
        BindingRole: { type: 'string', enum: ['character', 'costume', 'scene', 'prop'] },
        MediaRole: { type: 'string', enum: ['original', 'reference', 'proxy'] },
        Episode: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'episodeNo', 'title', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, episodeNo: { type: 'integer' }, title: { type: 'string' },
            createdAt: { type: 'string' }, updatedAt: { type: 'string' },
          },
        },
        EpisodeList: {
          type: 'object', additionalProperties: false, required: ['episodes'],
          properties: { episodes: { type: 'array', items: { $ref: '#/components/schemas/Episode' } } },
        },
        CreateEpisodeRequest: {
          type: 'object', additionalProperties: false, required: ['title'],
          properties: { title: { type: 'string', maxLength: 200 }, episodeNo: { type: 'integer', minimum: 1 } },
        },
        Scene: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'episodeId', 'sceneNo', 'title', 'location', 'timeOfDay', 'description', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, episodeId: { type: 'string' }, sceneNo: { type: 'integer' },
            title: { type: 'string' }, location: { type: 'string' }, timeOfDay: { type: 'string' }, description: { type: 'string' },
            createdAt: { type: 'string' }, updatedAt: { type: 'string' },
          },
        },
        SceneList: {
          type: 'object', additionalProperties: false, required: ['scenes'],
          properties: { scenes: { type: 'array', items: { $ref: '#/components/schemas/Scene' } } },
        },
        CreateSceneRequest: {
          type: 'object', additionalProperties: false, required: ['episodeId', 'title'],
          properties: {
            episodeId: { type: 'string' }, sceneNo: { type: 'integer', minimum: 1 }, title: { type: 'string', maxLength: 200 },
            location: { type: 'string' }, timeOfDay: { type: 'string' }, description: { type: 'string' },
          },
        },
        ScriptParagraph: {
          type: 'object', additionalProperties: false, required: ['paragraphId', 'ordinal', 'text', 'textHash'],
          properties: {
            paragraphId: { type: 'string' }, ordinal: { type: 'integer' }, text: { type: 'string' },
            textHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          },
        },
        ScriptRevision: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'episodeId', 'revisionNo', 'parentRevisionId', 'title', 'summary', 'createdBy', 'createdAt', 'paragraphs'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, episodeId: { type: 'string' }, revisionNo: { type: 'integer' },
            parentRevisionId: { type: ['string', 'null'] }, title: { type: 'string' }, summary: { type: 'string' },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
            paragraphs: { type: 'array', items: { $ref: '#/components/schemas/ScriptParagraph' } },
          },
        },
        ScriptRevisionList: {
          type: 'object', additionalProperties: false, required: ['revisions'],
          properties: { revisions: { type: 'array', items: { $ref: '#/components/schemas/ScriptRevision' } } },
        },
        CreateScriptRevisionRequest: {
          type: 'object', additionalProperties: false, required: ['episodeId', 'paragraphs'],
          properties: {
            episodeId: { type: 'string' }, parentRevisionId: { type: ['string', 'null'] }, title: { type: 'string' }, summary: { type: 'string' },
            paragraphs: {
              type: 'array', minItems: 1, maxItems: 500,
              items: {
                type: 'object', additionalProperties: false, required: ['text'],
                properties: { paragraphId: { type: 'string' }, text: { type: 'string', minLength: 1, maxLength: 50000 } },
              },
            },
          },
        },
        ParagraphUsages: {
          type: 'object', additionalProperties: false, required: ['revisionId', 'paragraphId', 'text', 'shots'],
          properties: {
            revisionId: { type: 'string' }, paragraphId: { type: 'string' }, text: { type: 'string' },
            shots: { type: 'array', items: { $ref: '#/components/schemas/ShotReference' } },
          },
        },
        ShotReference: {
          type: 'object', additionalProperties: false, required: ['shotId', 'shotNo', 'title'],
          properties: {
            shotId: { type: 'string' }, shotNo: { type: 'integer' }, title: { type: 'string' },
            role: { $ref: '#/components/schemas/BindingRole' }, sortOrder: { type: 'integer' },
            startOffset: { type: 'integer' }, endOffset: { type: 'integer' },
          },
        },
        MediaObject: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'fileId', 'mediaKind', 'kind', 'contentType', 'byteSize', 'checksum', 'width', 'height', 'durationMs', 'frameRate', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, fileId: { type: 'string' },
            mediaKind: { type: 'string', enum: ['original', 'proxy'] },
            kind: { type: 'string', enum: ['image', 'video', 'audio', 'document'] },
            contentType: { type: 'string' }, byteSize: { type: 'integer' }, checksum: { type: 'string' },
            width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] }, durationMs: { type: ['integer', 'null'] },
            frameRate: {
              type: ['object', 'null'], additionalProperties: false, required: ['num', 'den'],
              properties: { num: { type: 'integer' }, den: { type: 'integer' } },
            },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        MediaObjectList: {
          type: 'object', additionalProperties: false, required: ['mediaObjects'],
          properties: { mediaObjects: { type: 'array', items: { $ref: '#/components/schemas/MediaObject' } } },
        },
        CreateMediaObjectRequest: {
          type: 'object', additionalProperties: false, required: ['fileId', 'kind'],
          properties: {
            fileId: { type: 'string' }, kind: { type: 'string', enum: ['image', 'video', 'audio', 'document'] },
            mediaKind: { type: 'string', enum: ['original', 'proxy'] },
            width: { type: ['integer', 'null'], minimum: 1 }, height: { type: ['integer', 'null'], minimum: 1 },
            durationMs: { type: ['integer', 'null'], minimum: 0 },
            frameRate: {
              type: ['object', 'null'], additionalProperties: false, required: ['num', 'den'],
              properties: { num: { type: 'integer', minimum: 1 }, den: { type: 'integer', minimum: 1 } },
            },
          },
        },
        AssetRevisionMedia: {
          type: 'object', additionalProperties: false, required: ['mediaObjectId', 'role', 'sortOrder', 'media'],
          properties: {
            mediaObjectId: { type: 'string' }, role: { $ref: '#/components/schemas/MediaRole' }, sortOrder: { type: 'integer' },
            media: { anyOf: [{ $ref: '#/components/schemas/MediaObject' }, { type: 'null' }] },
          },
        },
        AssetRevision: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'assetId', 'projectId', 'revisionNo', 'label', 'description', 'attributes', 'createdBy', 'createdAt', 'media'],
          properties: {
            id: { type: 'string' }, assetId: { type: 'string' }, projectId: { type: 'string' }, revisionNo: { type: 'integer' },
            label: { type: 'string' }, description: { type: 'string' }, attributes: { type: 'object' },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
            media: { type: 'array', items: { $ref: '#/components/schemas/AssetRevisionMedia' } },
          },
        },
        AssetRevisionDetail: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'assetId', 'projectId', 'revisionNo', 'label', 'description', 'attributes', 'createdBy', 'createdAt', 'media', 'referencedByShots'],
          properties: {
            id: { type: 'string' }, assetId: { type: 'string' }, projectId: { type: 'string' }, revisionNo: { type: 'integer' },
            label: { type: 'string' }, description: { type: 'string' }, attributes: { type: 'object' },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
            media: { type: 'array', items: { $ref: '#/components/schemas/AssetRevisionMedia' } },
            referencedByShots: { type: 'array', items: { $ref: '#/components/schemas/ShotReference' } },
          },
        },
        AssetRevisionList: {
          type: 'object', additionalProperties: false, required: ['revisions'],
          properties: { revisions: { type: 'array', items: { $ref: '#/components/schemas/AssetRevision' } } },
        },
        Asset: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'kind', 'name', 'description', 'createdBy', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, kind: { $ref: '#/components/schemas/AssetKind' },
            name: { type: 'string' }, description: { type: 'string' }, createdBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' }, updatedAt: { type: 'string' },
            revisions: { type: 'array', items: { $ref: '#/components/schemas/AssetRevision' } },
          },
        },
        AssetList: {
          type: 'object', additionalProperties: false, required: ['assets'],
          properties: { assets: { type: 'array', items: { $ref: '#/components/schemas/Asset' } } },
        },
        CreateAssetRequest: {
          type: 'object', additionalProperties: false, required: ['kind', 'name'],
          properties: {
            kind: { $ref: '#/components/schemas/AssetKind' }, name: { type: 'string', maxLength: 200 }, description: { type: 'string' },
            revision: {
              type: 'object', additionalProperties: false,
              properties: {
                label: { type: 'string' }, description: { type: 'string' }, attributes: { type: 'object' },
                media: { type: 'array', items: { $ref: '#/components/schemas/AssetMediaLink' } },
              },
            },
          },
        },
        UpdateAssetRequest: {
          type: 'object', additionalProperties: false,
          properties: { name: { type: 'string', maxLength: 200 }, description: { type: 'string' } },
        },
        AssetMediaLink: {
          type: 'object', additionalProperties: false, required: ['mediaObjectId'],
          properties: {
            mediaObjectId: { type: 'string' }, role: { $ref: '#/components/schemas/MediaRole' }, sortOrder: { type: 'integer', minimum: 0 },
          },
        },
        CreateAssetRevisionRequest: {
          type: 'object', additionalProperties: false, required: ['label'],
          properties: {
            label: { type: 'string', maxLength: 100 }, description: { type: 'string' }, attributes: { type: 'object' },
            media: { type: 'array', items: { $ref: '#/components/schemas/AssetMediaLink' } },
          },
        },
        EffectiveAssetLicense: {
          type: 'object', additionalProperties: false,
          required: ['scope', 'status', 'implicit', 'sequence', 'reason', 'actorUserId', 'createdAt'],
          properties: {
            scope: { type: 'string', enum: ['internal_only', 'external_allowed'] },
            status: { type: 'string', enum: ['active', 'revoked'] },
            implicit: { type: 'boolean' }, sequence: { type: 'integer' },
            reason: { type: 'string' }, actorUserId: { type: ['string', 'null'] }, createdAt: { type: ['string', 'null'] },
          },
        },
        AssetLicenseChange: {
          type: 'object', additionalProperties: false,
          required: ['id', 'assetId', 'assetRevisionId', 'scope', 'status', 'implicit', 'sequence', 'reason', 'actorUserId', 'createdAt'],
          properties: {
            id: { type: 'string' }, assetId: { type: 'string' }, assetRevisionId: { type: 'string' },
            scope: { type: 'string', enum: ['internal_only', 'external_allowed'] },
            status: { type: 'string', enum: ['active', 'revoked'] },
            implicit: { type: 'boolean' }, sequence: { type: 'integer' },
            reason: { type: 'string' }, actorUserId: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        AssetLicenseChangeRecord: {
          allOf: [
            { $ref: '#/components/schemas/AssetLicenseChange' },
            { type: 'object', additionalProperties: false, required: ['effective'], properties: { effective: { type: 'boolean' } } },
          ],
        },
        AssetFinalization: {
          type: 'object', additionalProperties: false,
          required: ['id', 'assetId', 'assetRevisionId', 'generation', 'note', 'actorUserId', 'createdAt'],
          properties: {
            id: { type: 'string' }, assetId: { type: 'string' }, assetRevisionId: { type: 'string' },
            generation: { type: 'integer' }, note: { type: 'string' },
            actorUserId: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        AssetGovernanceRevision: {
          type: 'object', additionalProperties: false,
          required: ['revisionId', 'revisionNo', 'label', 'effectiveLicense', 'isFinal'],
          properties: {
            revisionId: { type: 'string' }, revisionNo: { type: 'integer' }, label: { type: 'string' },
            effectiveLicense: { $ref: '#/components/schemas/EffectiveAssetLicense' }, isFinal: { type: 'boolean' },
          },
        },
        CreateRepairPlanRequest: {
          type: 'object', additionalProperties: false,
          required: ['sourceKind', 'sourceId', 'selectedNodeKeys'],
          properties: {
            sourceKind: { type: 'string', enum: ['asset_revision', 'artifact'] },
            sourceId: { type: 'string' },
            baseQuoteId: { type: 'string', description: 'Frozen quote the repair starts from; server derives it from the latest dispatched batch when omitted.' },
            selectedNodeKeys: { type: 'array', items: { type: 'string' }, description: 'Node keys ticked by the user; every other in-scope node is frozen as reused.' },
            reason: { type: 'string', maxLength: 500 },
            ttlMinutes: { type: 'integer', description: 'Optional lifetime for the created repair quote; clamped to 1..1440.' },
          },
        },
        AssetLock: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'assetId', 'assetRevisionId', 'sequence', 'action', 'reason', 'actorUserId', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, assetId: { type: 'string' }, assetRevisionId: { type: 'string' },
            sequence: { type: 'integer' }, action: { type: 'string', enum: ['lock', 'unlock'] },
            reason: { type: 'string' }, actorUserId: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        AssetLockList: {
          type: 'object', additionalProperties: false, required: ['locks'],
          properties: { locks: { type: 'array', items: { $ref: '#/components/schemas/AssetLock' } } },
        },
        LockAssetRequest: {
          type: 'object', additionalProperties: false, required: ['revisionId'],
          properties: { revisionId: { type: 'string' }, reason: { type: 'string', maxLength: 500 } },
        },
        UnlockAssetRequest: {
          type: 'object', additionalProperties: false,
          properties: { reason: { type: 'string', maxLength: 500 } },
        },
        ContinuityShot: {
          type: 'object', additionalProperties: false,
          required: ['shotId', 'shotNo', 'title', 'role', 'assetRevisionId', 'revisionNo', 'isEmptyShot', 'boardArtifactIds', 'videoArtifactIds', 'inCut'],
          properties: {
            shotId: { type: 'string' }, shotNo: { type: 'integer' }, title: { type: 'string' }, role: { type: 'string' },
            assetRevisionId: { type: 'string' }, revisionNo: { type: 'integer' }, isEmptyShot: { type: 'boolean' },
            boardArtifactIds: { type: 'array', items: { type: 'string' } },
            videoArtifactIds: { type: 'array', items: { type: 'string' } },
            inCut: { type: 'boolean' },
          },
        },
        ContinuitySettingCard: {
          type: 'object', additionalProperties: false,
          required: ['assetId', 'name', 'kind', 'lockedRevisionId', 'lockedRevisionNo', 'finalizedRevisionId', 'revisions', 'shots', 'producedArtifacts'],
          properties: {
            assetId: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' },
            lockedRevisionId: { type: ['string', 'null'] }, lockedRevisionNo: { type: ['integer', 'null'] },
            finalizedRevisionId: { type: ['string', 'null'] },
            revisions: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['revisionId', 'revisionNo', 'label', 'description', 'isLocked', 'isFinalized'],
                properties: {
                  revisionId: { type: 'string' }, revisionNo: { type: 'integer' }, label: { type: 'string' },
                  description: { type: 'string' }, isLocked: { type: 'boolean' }, isFinalized: { type: 'boolean' },
                },
              },
            },
            shots: { type: 'array', items: { $ref: '#/components/schemas/ContinuityShot' } },
            producedArtifacts: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['artifactId', 'outputSlot', 'unitIndex', 'checksum', 'adoptedRevisionId', 'fileId', 'contentType', 'mediaObjectId'],
                properties: {
                  artifactId: { type: 'string' }, outputSlot: { type: 'string' }, unitIndex: { type: 'integer' },
                  checksum: { type: 'string' }, adoptedRevisionId: { type: ['string', 'null'] },
                  fileId: { type: ['string', 'null'] }, contentType: { type: 'string' }, mediaObjectId: { type: ['string', 'null'] },
                },
              },
            },
          },
        },
        ImpactPreviewShot: {
          type: 'object', additionalProperties: false,
          required: ['shotId', 'shotNo', 'title', 'role', 'assetRevisionId', 'isEmptyShot', 'inCut', 'boardArtifactIds', 'videoArtifactIds', 'affectedNodeKeys'],
          properties: {
            shotId: { type: 'string' }, shotNo: { type: 'integer' }, title: { type: 'string' }, role: { type: 'string' },
            assetRevisionId: { type: 'string' }, isEmptyShot: { type: 'boolean' }, inCut: { type: 'boolean' },
            boardArtifactIds: { type: 'array', items: { type: 'string' } },
            videoArtifactIds: { type: 'array', items: { type: 'string' } },
            affectedNodeKeys: { type: 'array', items: { type: 'string' } },
          },
        },
        ImpactPreview: {
          type: 'object', additionalProperties: false,
          required: ['projectId', 'sourceKind', 'assetId', 'assetRevisionId', 'label', 'affectedShots', 'unaffectedEmptyShotIds', 'cutRevisionIds', 'hasAdoptedCut'],
          properties: {
            projectId: { type: 'string' }, sourceKind: { type: 'string', enum: ['asset_revision', 'asset'] },
            assetId: { type: 'string' }, assetRevisionId: { type: ['string', 'null'] }, label: { type: 'string' },
            affectedShots: { type: 'array', items: { $ref: '#/components/schemas/ImpactPreviewShot' } },
            unaffectedEmptyShotIds: { type: 'array', items: { type: 'string' } },
            cutRevisionIds: { type: 'array', items: { type: 'string' } },
            hasAdoptedCut: { type: 'boolean' },
          },
        },
        RepairPlanNode: {
          type: 'object', additionalProperties: false,
          required: ['planId', 'nodeKey', 'ordinal', 'action', 'skillPackageId', 'outputSlot', 'outputIndex', 'shotId', 'operation', 'modelId', 'prompt', 'promptHash', 'maxStepAmount', 'sourceArtifactId', 'sourceChecksum'],
          properties: {
            planId: { type: 'string' }, nodeKey: { type: 'string' }, ordinal: { type: 'integer' },
            action: { type: 'string', enum: ['redo', 'reuse'] }, skillPackageId: { type: 'string' },
            outputSlot: { type: 'string' }, outputIndex: { type: 'integer' }, shotId: { type: ['string', 'null'] },
            operation: { type: ['string', 'null'] }, modelId: { type: ['string', 'null'] },
            prompt: { type: ['string', 'null'] }, promptHash: { type: ['string', 'null'] },
            maxStepAmount: { type: 'integer' },
            sourceArtifactId: { type: ['string', 'null'] }, sourceChecksum: { type: ['string', 'null'] },
          },
        },
        RepairPlan: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'sourceKind', 'sourceId', 'assetId', 'assetRevisionId', 'artifactId', 'baseQuoteId', 'baseBatchId', 'reason', 'selectedNodeKeys', 'reusedArtifacts', 'totalAmount', 'currency', 'createdBy', 'createdAt', 'repairQuoteId', 'nodes'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' },
            sourceKind: { type: 'string', enum: ['asset_revision', 'artifact'] }, sourceId: { type: 'string' },
            assetId: { type: ['string', 'null'] }, assetRevisionId: { type: ['string', 'null'] },
            artifactId: { type: ['string', 'null'] }, baseQuoteId: { type: ['string', 'null'] },
            baseBatchId: { type: ['string', 'null'] }, reason: { type: 'string' },
            selectedNodeKeys: { type: 'array', items: { type: 'string' } },
            reusedArtifacts: { type: 'array', items: { type: 'string' } },
            totalAmount: { type: 'integer' }, currency: { type: 'string' },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
            repairQuoteId: { type: ['string', 'null'] },
            nodes: { type: 'array', items: { $ref: '#/components/schemas/RepairPlanNode' } },
          },
        },
        RepairPlanList: {
          type: 'object', additionalProperties: false, required: ['plans'],
          properties: { plans: { type: 'array', items: { $ref: '#/components/schemas/RepairPlan' } } },
        },
        ArtifactVersion: {
          type: 'object', additionalProperties: false,
          required: ['nodeKey', 'shotId', 'outputSlot', 'batchId', 'quoteId', 'artifactId', 'fileId', 'unitIndex', 'checksum', 'contentType', 'createdAt', 'adoptedRevisionId'],
          properties: {
            nodeKey: { type: 'string' }, shotId: { type: ['string', 'null'] }, outputSlot: { type: 'string' },
            batchId: { type: 'string' }, quoteId: { type: 'string' }, artifactId: { type: 'string' }, fileId: { type: ['string', 'null'] },
            unitIndex: { type: 'integer' }, checksum: { type: 'string' }, contentType: { type: 'string' },
            createdAt: { type: 'string' }, adoptedRevisionId: { type: ['string', 'null'] },
          },
        },
        ArtifactVersionList: {
          type: 'object', additionalProperties: false, required: ['versions'],
          properties: { versions: { type: 'array', items: { $ref: '#/components/schemas/ArtifactVersion' } } },
        },
        AssetGovernanceView: {
          type: 'object', additionalProperties: false,
          required: ['projectId', 'assetId', 'finalRevisionId', 'finalGeneration', 'finalizations', 'licenses', 'revisions'],
          properties: {
            projectId: { type: 'string' }, assetId: { type: 'string' },
            finalRevisionId: { type: ['string', 'null'] }, finalGeneration: { type: ['integer', 'null'] },
            finalizations: { type: 'array', items: { $ref: '#/components/schemas/AssetFinalization' } },
            licenses: { type: 'array', items: { $ref: '#/components/schemas/AssetLicenseChangeRecord' } },
            revisions: { type: 'array', items: { $ref: '#/components/schemas/AssetGovernanceRevision' } },
          },
        },
        AssetGovernanceSummary: {
          type: 'object', additionalProperties: false,
          required: ['assetId', 'finalRevisionId', 'finalGeneration', 'revisions'],
          properties: {
            assetId: { type: 'string' }, finalRevisionId: { type: ['string', 'null'] }, finalGeneration: { type: ['integer', 'null'] },
            revisions: { type: 'array', items: { $ref: '#/components/schemas/AssetGovernanceRevision' } },
          },
        },
        AssetGovernanceList: {
          type: 'object', additionalProperties: false, required: ['assets'],
          properties: { assets: { type: 'array', items: { $ref: '#/components/schemas/AssetGovernanceSummary' } } },
        },
        SetAssetLicenseRequest: {
          type: 'object', additionalProperties: false, required: ['scope'],
          properties: {
            scope: { type: 'string', enum: ['internal_only', 'external_allowed'] },
            status: { type: 'string', enum: ['active', 'revoked'] },
            reason: { type: 'string', maxLength: 500 },
          },
        },
        FinalizeAssetRevisionRequest: {
          type: 'object', additionalProperties: false,
          properties: { note: { type: 'string', maxLength: 500 } },
        },
        ImageCapabilityParameters: {
          type: 'object', additionalProperties: false,
          required: ['operation', 'usable', 'reason', 'supported', 'maxReferences', 'maxVariants', 'sizes', 'aspects', 'verifiedAt'],
          properties: {
            operation: { type: 'string', enum: ['image.generate', 'image.reference'] },
            usable: { type: 'boolean' }, reason: { type: ['string', 'null'] },
            supported: { type: 'array', items: { type: 'string' } },
            maxReferences: { type: 'integer' }, maxVariants: { type: 'integer' },
            sizes: { type: 'array', items: { type: 'string' } }, aspects: { type: 'array', items: { type: 'string' } },
            verifiedAt: { type: ['string', 'null'] },
          },
        },
        VerifiedImageRoute: {
          type: 'object', additionalProperties: false,
          required: ['routeId', 'operation', 'channelId', 'channelName', 'protocol', 'region', 'zone', 'modelId', 'modelVersion', 'verifiedAt', 'parameters'],
          properties: {
            routeId: { type: 'string' }, operation: { type: 'string', enum: ['image.generate', 'image.reference'] },
            channelId: { type: 'string' }, channelName: { type: 'string' }, protocol: { type: 'string' },
            region: { type: 'string' }, zone: { type: 'string', enum: ['internal', 'external'] },
            modelId: { type: 'string' }, modelVersion: { type: 'string' }, verifiedAt: { type: ['string', 'null'] },
            parameters: { $ref: '#/components/schemas/ImageCapabilityParameters' },
          },
        },
        ImageCapabilityList: {
          type: 'object', additionalProperties: false, required: ['routes'],
          properties: { routes: { type: 'array', items: { $ref: '#/components/schemas/VerifiedImageRoute' } } },
        },
        ImageRouteInput: {
          type: 'object', additionalProperties: false, required: ['channelId', 'modelId', 'modelVersion', 'region'],
          properties: { channelId: { type: 'string' }, modelId: { type: 'string' }, modelVersion: { type: 'string' }, region: { type: 'string' } },
        },
        CreateImageGenerationRequest: {
          type: 'object', additionalProperties: false, required: ['operation', 'prompt', 'route'],
          properties: {
            operation: { type: 'string', enum: ['image.generate', 'image.reference'] },
            prompt: { type: 'string', maxLength: 4000 }, negativePrompt: { type: 'string', maxLength: 2000 },
            references: { type: 'array', items: { type: 'string' }, maxItems: 8 },
            params: {
              type: 'object', additionalProperties: false,
              properties: { size: { type: 'string' }, aspect: { type: 'string' }, seed: { type: 'integer', minimum: 0 } },
            },
            candidates: { type: 'integer', minimum: 1, maximum: 4 },
            shotId: { type: 'string', description: 'Link the generation to a shot of this project so the shot history and adoption pointer cover it.' },
            route: { $ref: '#/components/schemas/ImageRouteInput' },
          },
        },
        ImageCandidate: {
          type: 'object', additionalProperties: false,
          required: ['id', 'generationId', 'projectId', 'candidateIndex', 'status', 'mediaObjectId', 'fileId', 'checksum', 'contentType', 'byteSize', 'width', 'height', 'errorCode', 'errorMessage', 'jobId', 'createdAt', 'completedAt'],
          properties: {
            id: { type: 'string' }, generationId: { type: 'string' }, projectId: { type: 'string' }, candidateIndex: { type: 'integer' },
            status: { type: 'string', enum: ['pending', 'ready', 'failed'] },
            mediaObjectId: { type: ['string', 'null'] }, fileId: { type: ['string', 'null'] }, checksum: { type: ['string', 'null'] },
            contentType: { type: ['string', 'null'] }, byteSize: { type: ['integer', 'null'] }, width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] },
            errorCode: { type: ['string', 'null'] }, errorMessage: { type: ['string', 'null'] }, jobId: { type: ['string', 'null'] },
            createdAt: { type: 'string' }, completedAt: { type: ['string', 'null'] },
          },
        },
        ImageGeneration: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'operation', 'prompt', 'negativePrompt', 'params', 'referenceIds', 'baseMediaObjectId', 'candidateCount', 'route', 'requestHash', 'status', 'errorCode', 'errorMessage', 'createdBy', 'createdAt', 'startedAt', 'completedAt', 'candidates'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, operation: { type: 'string', enum: ['image.generate', 'image.reference'] },
            prompt: { type: 'string' }, negativePrompt: { type: 'string' }, params: { type: 'object' }, referenceIds: { type: 'array', items: { type: 'string' } },
            baseMediaObjectId: { type: ['string', 'null'] }, candidateCount: { type: 'integer' },
            route: {
              type: 'object', additionalProperties: false, required: ['routeId', 'channelId', 'modelId', 'modelVersion', 'region', 'zone'],
              properties: { routeId: { type: 'string' }, channelId: { type: 'string' }, modelId: { type: 'string' }, modelVersion: { type: 'string' }, region: { type: 'string' }, zone: { type: 'string', enum: ['internal', 'external'] } },
            },
            requestHash: { type: 'string' }, status: { type: 'string', enum: ['pending', 'running', 'succeeded', 'partial', 'failed'] },
            errorCode: { type: ['string', 'null'] }, errorMessage: { type: ['string', 'null'] }, createdBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' }, startedAt: { type: ['string', 'null'] }, completedAt: { type: ['string', 'null'] },
            candidates: { type: 'array', items: { $ref: '#/components/schemas/ImageCandidate' } },
          },
        },
        ImageGenerationList: {
          type: 'object', additionalProperties: false, required: ['generations'],
          properties: { generations: { type: 'array', items: { $ref: '#/components/schemas/ImageGeneration' } } },
        },
        ShotAdoption: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'shotId', 'generationId', 'candidateId', 'sequence', 'previousAdoptionId', 'note', 'adoptedBy', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, shotId: { type: 'string' }, generationId: { type: 'string' }, candidateId: { type: 'string' },
            sequence: { type: 'integer' }, previousAdoptionId: { type: ['string', 'null'] }, note: { type: 'string' },
            adoptedBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        ShotCandidate: {
          type: 'object', additionalProperties: false,
          required: ['id', 'generationId', 'projectId', 'candidateIndex', 'version', 'variantCount', 'operation', 'prompt', 'route', 'generationStatus', 'generationCreatedAt', 'status', 'mediaObjectId', 'fileId', 'checksum', 'contentType', 'byteSize', 'width', 'height', 'errorCode', 'errorMessage', 'jobId', 'createdAt', 'completedAt', 'reviewState'],
          properties: {
            id: { type: 'string' }, generationId: { type: 'string' }, projectId: { type: 'string' }, candidateIndex: { type: 'integer' },
            version: { type: 'integer' }, variantCount: { type: 'integer' }, operation: { type: 'string', enum: ['image.generate', 'image.reference'] }, prompt: { type: 'string' },
            route: { type: 'object' }, generationStatus: { type: 'string' }, generationCreatedAt: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'ready', 'failed'] },
            mediaObjectId: { type: ['string', 'null'] }, fileId: { type: ['string', 'null'] }, checksum: { type: ['string', 'null'] },
            contentType: { type: ['string', 'null'] }, byteSize: { type: ['integer', 'null'] }, width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] },
            errorCode: { type: ['string', 'null'] }, errorMessage: { type: ['string', 'null'] }, jobId: { type: ['string', 'null'] },
            createdAt: { type: 'string' }, completedAt: { type: ['string', 'null'] },
            reviewState: { type: 'string', enum: ['adopted', 'pending', 'replaced', 'failed'] },
          },
        },
        ShotAdoptionGeneration: {
          type: 'object', additionalProperties: false,
          required: ['linkId', 'generationId', 'sequence', 'version', 'generation'],
          properties: { linkId: { type: 'string' }, generationId: { type: 'string' }, sequence: { type: 'integer' }, version: { type: 'integer' }, generation: { $ref: '#/components/schemas/ImageGeneration' } },
        },
        ShotAdoptionCounts: {
          type: 'object', additionalProperties: false,
          required: ['total', 'ready', 'pending', 'failed', 'adopted', 'unsaved'],
          properties: { total: { type: 'integer' }, ready: { type: 'integer' }, pending: { type: 'integer' }, failed: { type: 'integer' }, adopted: { type: 'integer' }, unsaved: { type: 'integer' } },
        },
        ShotAdoptionState: {
          type: 'object', additionalProperties: false,
          required: ['shotId', 'projectId', 'current', 'history', 'generations', 'candidates', 'counts'],
          properties: {
            shotId: { type: 'string' }, projectId: { type: 'string' },
            current: { anyOf: [{ $ref: '#/components/schemas/ShotAdoption' }, { type: 'null' }] },
            history: { type: 'array', items: { $ref: '#/components/schemas/ShotAdoption' } },
            generations: { type: 'array', items: { $ref: '#/components/schemas/ShotAdoptionGeneration' } },
            candidates: { type: 'array', items: { $ref: '#/components/schemas/ShotCandidate' } },
            counts: { $ref: '#/components/schemas/ShotAdoptionCounts' },
          },
        },
        ProShotState: {
          type: 'object', additionalProperties: false,
          required: ['shotId', 'projectId', 'shotNo', 'title', 'shotStatus', 'shotSize', 'cameraMove', 'durationFrames', 'lockVersion', 'updatedAt', 'current', 'history', 'generations', 'candidates', 'counts'],
          properties: {
            shotId: { type: 'string' }, projectId: { type: 'string' }, shotNo: { type: 'integer' }, title: { type: 'string' },
            shotStatus: { type: 'string' }, shotSize: { type: ['string', 'null'] }, cameraMove: { type: ['string', 'null'] },
            durationFrames: { type: 'integer' }, lockVersion: { type: 'integer' }, updatedAt: { type: 'string' },
            current: { anyOf: [{ $ref: '#/components/schemas/ShotAdoption' }, { type: 'null' }] },
            history: { type: 'array', items: { $ref: '#/components/schemas/ShotAdoption' } },
            generations: { type: 'array', items: { $ref: '#/components/schemas/ShotAdoptionGeneration' } },
            candidates: { type: 'array', items: { $ref: '#/components/schemas/ShotCandidate' } },
            counts: { $ref: '#/components/schemas/ShotAdoptionCounts' },
          },
        },
        ProShotList: {
          type: 'object', additionalProperties: false, required: ['shots'],
          properties: { shots: { type: 'array', items: { $ref: '#/components/schemas/ProShotState' } } },
        },
        AdoptCandidateRequest: {
          type: 'object', additionalProperties: false, required: ['candidateId'],
          properties: { candidateId: { type: 'string', minLength: 1 }, note: { type: 'string', maxLength: 500 }, expectedAdoptionId: { type: ['string', 'null'] } },
        },
        AdoptCandidateResult: {
          type: 'object', additionalProperties: false, required: ['adoption', 'previous', 'state'],
          properties: {
            adoption: { $ref: '#/components/schemas/ShotAdoption' },
            previous: { anyOf: [{ $ref: '#/components/schemas/ShotAdoption' }, { type: 'null' }] },
            state: { $ref: '#/components/schemas/ShotAdoptionState' },
          },
        },
        CutClip: {
          type: 'object', additionalProperties: false,
          required: ['id', 'revisionId', 'shotId', 'candidateId', 'shotNo', 'title', 'clipOrder', 'inFrame', 'outFrame', 'holdFrames', 'durationFrames', 'targetInFrame', 'targetOutFrame', 'shortageFrames', 'mediaObjectId', 'sourceKind'],
          properties: {
            id: { type: 'string' }, revisionId: { type: 'string' }, shotId: { type: 'string' }, candidateId: { type: ['string', 'null'] },
            mediaObjectId: { type: ['string', 'null'] }, sourceKind: { type: ['string', 'null'], enum: ['image', 'video', null] },
            shotNo: { type: 'integer', minimum: 1 }, title: { type: 'string' }, clipOrder: { type: 'integer', minimum: 1 },
            inFrame: { type: 'integer', minimum: 0 }, outFrame: { type: 'integer', minimum: 1 }, holdFrames: { type: 'integer', minimum: 0 },
            durationFrames: { type: 'integer', minimum: 1 }, targetInFrame: { type: 'integer', minimum: 0 }, targetOutFrame: { type: 'integer', minimum: 1 },
            shortageFrames: { type: 'integer', minimum: 0 },
          },
        },
        CutCue: {
          type: 'object', additionalProperties: false,
          required: ['id', 'revisionId', 'clipId', 'scope', 'startFrame', 'endFrame', 'text', 'language'],
          properties: {
            id: { type: 'string' }, revisionId: { type: 'string' }, clipId: { type: ['string', 'null'] },
            scope: { type: 'string', enum: ['clip', 'sequence'] }, startFrame: { type: 'integer', minimum: 0 }, endFrame: { type: 'integer', minimum: 1 },
            text: { type: 'string' }, language: { type: 'string' },
          },
        },
        CutRevision: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'revisionNo', 'parentRevisionId', 'note', 'fpsNum', 'fpsDen', 'totalFrames', 'createdBy', 'createdAt', 'clips', 'cues'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, revisionNo: { type: 'integer', minimum: 1 }, parentRevisionId: { type: ['string', 'null'] },
            note: { type: 'string' }, fpsNum: { type: 'integer', minimum: 1 }, fpsDen: { type: 'integer', minimum: 1 }, totalFrames: { type: 'integer', minimum: 0 },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
            clips: { type: 'array', items: { $ref: '#/components/schemas/CutClip' } },
            cues: { type: 'array', items: { $ref: '#/components/schemas/CutCue' } },
          },
        },
        CutRevisionSummary: {
          type: 'object', additionalProperties: false,
          required: ['id', 'revisionNo', 'parentRevisionId', 'note', 'fpsNum', 'fpsDen', 'totalFrames', 'clipCount', 'cueCount', 'createdAt'],
          properties: {
            id: { type: 'string' }, revisionNo: { type: 'integer', minimum: 1 }, parentRevisionId: { type: ['string', 'null'] }, note: { type: 'string' },
            fpsNum: { type: 'integer', minimum: 1 }, fpsDen: { type: 'integer', minimum: 1 }, totalFrames: { type: 'integer', minimum: 0 },
            clipCount: { type: 'integer', minimum: 0 }, cueCount: { type: 'integer', minimum: 0 }, createdAt: { type: 'string' },
          },
        },
        CutState: {
          type: 'object', additionalProperties: false,
          required: ['revision', 'revisions'],
          properties: {
            revision: { anyOf: [{ $ref: '#/components/schemas/CutRevision' }, { type: 'null' }] },
            revisions: { type: 'array', items: { $ref: '#/components/schemas/CutRevisionSummary' } },
          },
        },
        CutClipInput: {
          type: 'object', additionalProperties: false,
          required: ['shotId'],
          properties: {
            key: { type: 'string' }, shotId: { type: 'string' }, candidateId: { type: ['string', 'null'] }, mediaObjectId: { type: ['string', 'null'] },
            inFrame: { type: 'integer', minimum: 0 }, outFrame: { type: 'integer', minimum: 1 },
            durationFrames: { type: 'integer', minimum: 1 }, shortageAction: { type: 'string', enum: ['hold', 'shorten'] },
          },
        },
        CutCueInput: {
          type: 'object', additionalProperties: false,
          required: ['scope', 'startFrame', 'endFrame', 'text'],
          properties: {
            scope: { type: 'string', enum: ['clip', 'sequence'] }, clipKey: { type: 'string' },
            startFrame: { type: 'integer', minimum: 0 }, endFrame: { type: 'integer', minimum: 1 }, text: { type: 'string', maxLength: 500 }, language: { type: 'string' },
          },
        },
        CreateCutRevisionRequest: {
          type: 'object', additionalProperties: false,
          required: ['clips'],
          properties: {
            parentRevisionId: { type: ['string', 'null'] }, note: { type: 'string', maxLength: 500 },
            fpsNum: { type: 'integer', minimum: 1 }, fpsDen: { type: 'integer', minimum: 1 },
            clips: { type: 'array', items: { $ref: '#/components/schemas/CutClipInput' } },
            cues: { type: 'array', items: { $ref: '#/components/schemas/CutCueInput' } },
          },
        },
        MediaManifestClip: {
          type: 'object', additionalProperties: false,
          required: ['clipOrder', 'shotId', 'shotNo', 'title', 'candidateId', 'fileId', 'mediaObjectId', 'checksum', 'contentType', 'byteSize', 'sourceInFrame', 'sourceOutFrame', 'holdFrames', 'durationFrames', 'targetInFrame', 'targetOutFrame', 'shortageFrames'],
          properties: {
            clipOrder: { type: 'integer', minimum: 1 }, shotId: { type: 'string' }, shotNo: { type: 'integer', minimum: 1 }, title: { type: 'string' },
            candidateId: { type: ['string', 'null'] }, fileId: { type: ['string', 'null'] }, mediaObjectId: { type: ['string', 'null'] },
            checksum: { type: ['string', 'null'] }, contentType: { type: ['string', 'null'] }, byteSize: { type: ['integer', 'null'] },
            sourceInFrame: { type: 'integer', minimum: 0 }, sourceOutFrame: { type: 'integer', minimum: 1 }, holdFrames: { type: 'integer', minimum: 0 },
            durationFrames: { type: 'integer', minimum: 1 }, targetInFrame: { type: 'integer', minimum: 0 }, targetOutFrame: { type: 'integer', minimum: 1 },
            shortageFrames: { type: 'integer', minimum: 0 },
          },
        },
        MediaManifestCue: {
          type: 'object', additionalProperties: false,
          required: ['startMs', 'endMs', 'sequenceStartFrame', 'sequenceEndFrame', 'text', 'language', 'scope', 'clipOrder'],
          properties: {
            startMs: { type: 'integer', minimum: 0 }, endMs: { type: 'integer', minimum: 1 },
            sequenceStartFrame: { type: 'integer', minimum: 0 }, sequenceEndFrame: { type: 'integer', minimum: 1 },
            text: { type: 'string' }, language: { type: 'string' }, scope: { type: 'string', enum: ['clip', 'sequence'] }, clipOrder: { type: ['integer', 'null'] },
          },
        },
        MediaManifest: {
          type: 'object', additionalProperties: false,
          required: ['revisionId', 'revisionNo', 'projectId', 'fpsNum', 'fpsDen', 'totalFrames', 'durationMs', 'clips', 'cues'],
          properties: {
            revisionId: { type: 'string' }, revisionNo: { type: 'integer', minimum: 1 }, projectId: { type: 'string' },
            fpsNum: { type: 'integer', minimum: 1 }, fpsDen: { type: 'integer', minimum: 1 }, totalFrames: { type: 'integer', minimum: 0 }, durationMs: { type: 'integer', minimum: 0 },
            clips: { type: 'array', items: { $ref: '#/components/schemas/MediaManifestClip' } },
            cues: { type: 'array', items: { $ref: '#/components/schemas/MediaManifestCue' } },
          },
        },
        RenderOutput: {
          type: 'object', additionalProperties: false,
          required: ['id', 'renderId', 'kind', 'name', 'contentType', 'byteSize', 'checksum', 'createdAt'],
          properties: {
            id: { type: 'string' }, renderId: { type: 'string' },
            kind: { type: 'string', enum: ['mp4', 'srt', 'manifest_json', 'project_json', 'package'] },
            name: { type: 'string' }, contentType: { type: 'string' }, byteSize: { type: 'integer', minimum: 1 },
            checksum: { type: 'string' }, createdAt: { type: 'string' },
          },
        },
        RenderReport: {
          type: 'object', additionalProperties: false,
          required: ['id', 'renderId', 'status', 'probedFrames', 'probedDurationMs', 'expectedFrames', 'expectedDurationMs', 'hasAudio', 'width', 'height', 'fpsNum', 'fpsDen', 'checksum', 'details', 'createdAt'],
          properties: {
            id: { type: 'string' }, renderId: { type: 'string' }, status: { type: 'string', enum: ['passed', 'warning', 'failed'] },
            probedFrames: { type: 'integer', minimum: 0 }, probedDurationMs: { type: 'integer', minimum: 0 },
            expectedFrames: { type: 'integer', minimum: 0 }, expectedDurationMs: { type: 'integer', minimum: 0 },
            hasAudio: { type: 'boolean' }, width: { type: 'integer', minimum: 0 }, height: { type: 'integer', minimum: 0 },
            fpsNum: { type: 'integer', minimum: 1 }, fpsDen: { type: 'integer', minimum: 1 }, checksum: { type: 'string' },
            details: { type: 'object' }, createdAt: { type: 'string' },
          },
        },
        Render: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'cutRevisionId', 'cutRevisionNo', 'kind', 'status', 'format', 'fpsNum', 'fpsDen', 'width', 'height', 'totalFrames', 'durationMs', 'burnSubtitles', 'snapshot', 'errorCode', 'errorMessage', 'createdBy', 'createdAt', 'startedAt', 'completedAt', 'outputs', 'report'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, cutRevisionId: { type: ['string', 'null'] }, cutRevisionNo: { type: 'integer', minimum: 1 },
            kind: { type: 'string', enum: ['review', 'delivery'] }, status: { type: 'string', enum: ['pending', 'running', 'succeeded', 'failed'] },
            format: { type: 'string', enum: ['mp4', 'package'] },
            fpsNum: { type: 'integer', minimum: 1 }, fpsDen: { type: 'integer', minimum: 1 }, width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 },
            totalFrames: { type: 'integer', minimum: 0 }, durationMs: { type: 'integer', minimum: 0 }, burnSubtitles: { type: 'boolean' },
            snapshot: { type: 'object' }, errorCode: { type: ['string', 'null'] }, errorMessage: { type: ['string', 'null'] },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' }, startedAt: { type: ['string', 'null'] }, completedAt: { type: ['string', 'null'] },
            outputs: { type: 'array', items: { $ref: '#/components/schemas/RenderOutput' } },
            report: { anyOf: [{ $ref: '#/components/schemas/RenderReport' }, { type: 'null' }] },
          },
        },
        RenderSummary: {
          type: 'object', additionalProperties: false,
          required: ['id', 'cutRevisionId', 'cutRevisionNo', 'kind', 'status', 'format', 'width', 'height', 'fpsNum', 'fpsDen', 'totalFrames', 'durationMs', 'burnSubtitles', 'errorCode', 'createdAt', 'completedAt', 'outputCount', 'reportStatus'],
          properties: {
            id: { type: 'string' }, cutRevisionId: { type: ['string', 'null'] }, cutRevisionNo: { type: 'integer', minimum: 1 },
            kind: { type: 'string', enum: ['review', 'delivery'] }, status: { type: 'string', enum: ['pending', 'running', 'succeeded', 'failed'] },
            format: { type: 'string', enum: ['mp4', 'package'] },
            width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 }, fpsNum: { type: 'integer', minimum: 1 }, fpsDen: { type: 'integer', minimum: 1 },
            totalFrames: { type: 'integer', minimum: 0 }, durationMs: { type: 'integer', minimum: 0 }, burnSubtitles: { type: 'boolean' },
            errorCode: { type: ['string', 'null'] }, createdAt: { type: 'string' }, completedAt: { type: ['string', 'null'] },
            outputCount: { type: 'integer', minimum: 0 }, reportStatus: { type: ['string', 'null'], enum: ['passed', 'warning', 'failed', null] },
          },
        },
        RenderList: {
          type: 'object', additionalProperties: false,
          required: ['renders'],
          properties: { renders: { type: 'array', items: { $ref: '#/components/schemas/RenderSummary' } } },
        },
        CreateRenderRequest: {
          type: 'object', additionalProperties: false,
          properties: {
            revisionId: { type: ['string', 'null'] }, kind: { type: 'string', enum: ['review', 'delivery'] }, format: { type: 'string', enum: ['mp4', 'package'] },
            width: { type: 'integer', minimum: 16, maximum: 8192 }, height: { type: 'integer', minimum: 16, maximum: 8192 }, burnSubtitles: { type: 'boolean' },
          },
        },
        ReviewAssignment: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'shotId', 'candidateId', 'candidateVersion', 'assigneeUserId', 'assigneeUsername', 'assigneeDisplayName', 'assignedBy', 'note', 'sequence', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, shotId: { type: 'string' }, candidateId: { type: 'string' },
            candidateVersion: { type: 'integer', minimum: 1 },
            assigneeUserId: { type: 'string' }, assigneeUsername: { type: 'string' }, assigneeDisplayName: { type: 'string' },
            assignedBy: { type: ['string', 'null'] }, note: { type: 'string' }, sequence: { type: 'integer', minimum: 1 }, createdAt: { type: 'string' },
          },
        },
        ReviewAnnotation: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'ord', 'scope', 'shotId', 'candidateId', 'candidateVersion', 'sourceFrame', 'cutRevisionId', 'cutRevisionNo', 'sequenceFrame', 'body', 'blocking', 'authorUserId', 'authorUsername', 'authorDisplayName', 'createdAt', 'clientAnnotationId', 'stale', 'currentCandidateVersion', 'candidateAdopted'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, ord: { type: 'integer', minimum: 1 },
            scope: { type: 'string', enum: ['candidate', 'cut'] },
            shotId: { type: ['string', 'null'] }, candidateId: { type: ['string', 'null'] }, candidateVersion: { type: ['integer', 'null'] },
            sourceFrame: { type: ['integer', 'null'] }, cutRevisionId: { type: ['string', 'null'] }, cutRevisionNo: { type: ['integer', 'null'] }, sequenceFrame: { type: ['integer', 'null'] },
            body: { type: 'string' }, blocking: { type: 'boolean' },
            authorUserId: { type: ['string', 'null'] }, authorUsername: { type: 'string' }, authorDisplayName: { type: 'string' }, createdAt: { type: 'string' },
            clientAnnotationId: { type: ['string', 'null'] },
            stale: { type: 'boolean' }, currentCandidateVersion: { type: ['integer', 'null'] }, candidateAdopted: { type: 'boolean' },
          },
        },
        ReviewDecision: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'shotId', 'candidateId', 'candidateVersion', 'decision', 'reason', 'adoptionId', 'sequence', 'decidedBy', 'decidedByUsername', 'decidedByDisplayName', 'createdAt', 'clientDecisionId', 'stale'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, shotId: { type: 'string' }, candidateId: { type: 'string' },
            candidateVersion: { type: 'integer', minimum: 1 },
            decision: { type: 'string', enum: ['approved', 'rejected'] }, reason: { type: 'string' }, adoptionId: { type: ['string', 'null'] },
            sequence: { type: 'integer', minimum: 1 }, decidedBy: { type: ['string', 'null'] }, decidedByUsername: { type: 'string' }, decidedByDisplayName: { type: 'string' },
            createdAt: { type: 'string' }, clientDecisionId: { type: ['string', 'null'] }, stale: { type: 'boolean' },
          },
        },
        ShotReviewSummary: {
          type: 'object', additionalProperties: false,
          required: ['shotId', 'shotNo', 'title', 'assignment', 'assignments', 'latestDecision', 'decisions', 'annotationCount', 'blockingAnnotationCount', 'adoptionId', 'adoptedCandidateId', 'adoptedCandidateVersion', 'needsRecheck'],
          properties: {
            shotId: { type: 'string' }, shotNo: { type: 'integer', minimum: 1 }, title: { type: 'string' },
            assignment: { anyOf: [{ $ref: '#/components/schemas/ReviewAssignment' }, { type: 'null' }] },
            assignments: { type: 'array', items: { $ref: '#/components/schemas/ReviewAssignment' } },
            latestDecision: { anyOf: [{ $ref: '#/components/schemas/ReviewDecision' }, { type: 'null' }] },
            decisions: { type: 'array', items: { $ref: '#/components/schemas/ReviewDecision' } },
            annotationCount: { type: 'integer', minimum: 0 }, blockingAnnotationCount: { type: 'integer', minimum: 0 },
            adoptionId: { type: ['string', 'null'] }, adoptedCandidateId: { type: ['string', 'null'] }, adoptedCandidateVersion: { type: ['integer', 'null'] },
            needsRecheck: { type: 'boolean' },
          },
        },
        CandidateReviewSummary: {
          type: 'object', additionalProperties: false,
          required: ['candidateId', 'shotId', 'version', 'adoptionId', 'adopted', 'assignment', 'latestDecision', 'annotationCount', 'blockingAnnotationCount', 'needsRecheck'],
          properties: {
            candidateId: { type: 'string' }, shotId: { type: 'string' }, version: { type: 'integer', minimum: 1 },
            adoptionId: { type: ['string', 'null'] }, adopted: { type: 'boolean' },
            assignment: { anyOf: [{ $ref: '#/components/schemas/ReviewAssignment' }, { type: 'null' }] },
            latestDecision: { anyOf: [{ $ref: '#/components/schemas/ReviewDecision' }, { type: 'null' }] },
            annotationCount: { type: 'integer', minimum: 0 }, blockingAnnotationCount: { type: 'integer', minimum: 0 }, needsRecheck: { type: 'boolean' },
          },
        },
        ProjectReviewState: {
          type: 'object', additionalProperties: false,
          required: ['projectId', 'shots', 'candidates', 'annotations', 'decisions', 'counts'],
          properties: {
            projectId: { type: 'string' },
            shots: { type: 'array', items: { $ref: '#/components/schemas/ShotReviewSummary' } },
            candidates: { type: 'array', items: { $ref: '#/components/schemas/CandidateReviewSummary' } },
            annotations: { type: 'array', items: { $ref: '#/components/schemas/ReviewAnnotation' } },
            decisions: { type: 'array', items: { $ref: '#/components/schemas/ReviewDecision' } },
            counts: {
              type: 'object', additionalProperties: false,
              required: ['assignments', 'annotations', 'blockingAnnotations', 'decisions', 'needsRecheck'],
              properties: {
                assignments: { type: 'integer', minimum: 0 }, annotations: { type: 'integer', minimum: 0 }, blockingAnnotations: { type: 'integer', minimum: 0 },
                decisions: { type: 'integer', minimum: 0 }, needsRecheck: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
        AssignReviewerRequest: {
          type: 'object', additionalProperties: false, required: ['candidateId', 'assigneeUserId'],
          properties: {
            candidateId: { type: 'string' }, assigneeUserId: { type: 'string' }, note: { type: 'string', maxLength: 500 },
          },
        },
        AssignReviewerResult: {
          type: 'object', additionalProperties: false, required: ['assignment', 'assignments', 'notified'],
          properties: {
            assignment: { $ref: '#/components/schemas/ReviewAssignment' },
            assignments: { type: 'array', items: { $ref: '#/components/schemas/ReviewAssignment' } },
            notified: { type: 'boolean' },
          },
        },
        CreateReviewAnnotationRequest: {
          type: 'object', additionalProperties: false, required: ['scope', 'body'],
          properties: {
            scope: { type: 'string', enum: ['candidate', 'cut'] },
            shotId: { type: 'string' }, candidateId: { type: 'string' }, sourceFrame: { type: 'integer', minimum: 0 },
            cutRevisionId: { type: 'string' }, sequenceFrame: { type: 'integer', minimum: 0 },
            body: { type: 'string', minLength: 1, maxLength: 2000 }, blocking: { type: 'boolean' },
            expectedAdoptionId: { type: ['string', 'null'] },
            expectedCandidateVersion: { type: 'integer', minimum: 1 },
            expectedLatestCandidateVersion: { type: 'integer', minimum: 1 },
            clientAnnotationId: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        CreateReviewAnnotationResult: {
          type: 'object', additionalProperties: false, required: ['annotation', 'notificationIds', 'replayed'],
          properties: {
            annotation: { $ref: '#/components/schemas/ReviewAnnotation' },
            notificationIds: { type: 'array', items: { type: 'string' } },
            replayed: { type: 'boolean', description: 'True when the same clientAnnotationId returned the original row without a new notification.' },
          },
        },
        DecideReviewRequest: {
          type: 'object', additionalProperties: false, required: ['candidateId', 'decision'],
          properties: {
            candidateId: { type: 'string' }, decision: { type: 'string', enum: ['approved', 'rejected'] },
            reason: { type: 'string', maxLength: 1000 }, expectedAdoptionId: { type: ['string', 'null'] },
            expectedCandidateVersion: { type: 'integer', minimum: 1 },
            expectedLatestCandidateVersion: { type: 'integer', minimum: 1 },
            clientDecisionId: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        DecideReviewResult: {
          type: 'object', additionalProperties: false, required: ['decision', 'decisions', 'state', 'notificationIds', 'replayed'],
          properties: {
            decision: { $ref: '#/components/schemas/ReviewDecision' },
            decisions: { type: 'array', items: { $ref: '#/components/schemas/ReviewDecision' } },
            state: { $ref: '#/components/schemas/ShotReviewSummary' },
            notificationIds: { type: 'array', items: { type: 'string' } },
            replayed: { type: 'boolean', description: 'True when the same clientDecisionId returned the original row without a new notification.' },
          },
        },
        Notification: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'recipientUserId', 'kind', 'payload', 'actorUserId', 'createdAt', 'readAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: ['string', 'null'] }, recipientUserId: { type: 'string' },
            kind: { type: 'string', enum: ['review.assigned', 'review.annotated', 'review.decided', 'review.version_changed'] },
            payload: { type: 'object' }, actorUserId: { type: ['string', 'null'] }, createdAt: { type: 'string' }, readAt: { type: ['string', 'null'] },
          },
        },
        NotificationList: {
          type: 'object', additionalProperties: false, required: ['notifications', 'unread'],
          properties: {
            notifications: { type: 'array', items: { $ref: '#/components/schemas/Notification' } },
            unread: { type: 'integer', minimum: 0 },
          },
        },
        MarkNotificationReadResult: {
          type: 'object', additionalProperties: false, required: ['notification', 'alreadyRead'],
          properties: {
            notification: { $ref: '#/components/schemas/Notification' },
            alreadyRead: { type: 'boolean' },
          },
        },
        MarkAllNotificationsReadResult: {
          type: 'object', additionalProperties: false, required: ['marked', 'unread'],
          properties: { marked: { type: 'integer', minimum: 0 }, unread: { type: 'integer', minimum: 0 } },
        },
        JobCharge: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'jobId', 'reservationId', 'channelId', 'modelId', 'operation', 'unit', 'units', 'unitAmount', 'minimumCharge', 'amount', 'currency', 'basis', 'evidence', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, jobId: { type: 'string' }, reservationId: { type: ['string', 'null'] }, channelId: { type: 'string' }, modelId: { type: 'string' }, operation: { type: 'string' },
            unit: { type: 'string', enum: ['token', 'image', 'second', 'request', 'minute'] },
            units: { type: 'integer', minimum: 0 }, unitAmount: { type: 'integer', minimum: 0 }, minimumCharge: { type: 'integer', minimum: 0 }, amount: { type: 'integer', minimum: 0 }, currency: { type: 'string' },
            basis: { type: 'string', enum: ['upstream_usage', 'upstream_evidence', 'quoted_duration', 'pending_review'] },
            evidence: { type: 'object' }, createdAt: { type: 'string' },
          },
        },
        JobChargeList: {
          type: 'object', additionalProperties: false, required: ['charges'],
          properties: { charges: { type: 'array', items: { $ref: '#/components/schemas/JobCharge' } } },
        },
        CancelUpstreamResult: {
          type: 'object', additionalProperties: false, required: ['jobId', 'state', 'cancelledUpstream', 'message'],
          properties: { jobId: { type: 'string' }, state: { type: 'string' }, cancelledUpstream: { type: 'boolean' }, message: { type: 'string' } },
        },
        SourceSpan: {
          type: 'object', additionalProperties: false, required: ['revisionId', 'paragraphId', 'startOffset', 'endOffset'],
          properties: {
            revisionId: { type: 'string' }, paragraphId: { type: 'string' },
            startOffset: { type: 'integer', minimum: 0 }, endOffset: { type: 'integer', minimum: 1 },
          },
        },
        SourceSpanRecord: {
          type: 'object', additionalProperties: false, required: ['revisionId', 'paragraphId', 'startOffset', 'endOffset', 'excerpt'],
          properties: {
            revisionId: { type: 'string' }, paragraphId: { type: 'string' },
            startOffset: { type: 'integer', minimum: 0 }, endOffset: { type: 'integer', minimum: 1 }, excerpt: { type: 'string' },
          },
        },
        ShotBinding: {
          type: 'object', additionalProperties: false, required: ['assetRevisionId'],
          properties: {
            assetRevisionId: { type: 'string' }, role: { $ref: '#/components/schemas/BindingRole' }, sortOrder: { type: 'integer', minimum: 0 },
          },
        },
        ShotBindingRecord: {
          type: 'object',
          additionalProperties: false,
          required: ['assetRevisionId', 'role', 'sortOrder', 'assetId', 'assetKind', 'assetName', 'revisionNo', 'label'],
          properties: {
            assetRevisionId: { type: 'string' }, role: { $ref: '#/components/schemas/BindingRole' }, sortOrder: { type: 'integer' },
            assetId: { type: 'string' }, assetKind: { $ref: '#/components/schemas/AssetKind' }, assetName: { type: 'string' },
            revisionNo: { type: 'integer' }, label: { type: 'string' },
          },
        },
        Shot: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'episodeId', 'sceneId', 'shotNo', 'title', 'description', 'shotSize', 'cameraMove', 'durationFrames', 'status', 'lockVersion', 'updatedBy', 'createdAt', 'updatedAt', 'sourceSpans', 'bindings'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, episodeId: { type: ['string', 'null'] }, sceneId: { type: ['string', 'null'] },
            shotNo: { type: 'integer' }, title: { type: 'string' }, description: { type: 'string' },
            shotSize: { type: ['string', 'null'] }, cameraMove: { type: ['string', 'null'] },
            durationFrames: { type: 'integer' }, status: { $ref: '#/components/schemas/ShotStatus' },
            lockVersion: { type: 'integer' }, updatedBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' }, updatedAt: { type: 'string' },
            sourceSpans: { type: 'array', items: { $ref: '#/components/schemas/SourceSpanRecord' } },
            bindings: { type: 'array', items: { $ref: '#/components/schemas/ShotBindingRecord' } },
          },
        },
        ShotList: {
          type: 'object', additionalProperties: false, required: ['shots'],
          properties: { shots: { type: 'array', items: { $ref: '#/components/schemas/Shot' } } },
        },
        CreateShotRequest: {
          type: 'object', additionalProperties: false, required: ['title'],
          properties: {
            shotNo: { type: 'integer', minimum: 1 }, title: { type: 'string', maxLength: 200 }, description: { type: 'string' },
            shotSize: { type: ['string', 'null'] }, cameraMove: { type: ['string', 'null'] },
            durationFrames: { type: 'integer', minimum: 1 }, status: { $ref: '#/components/schemas/ShotStatus' },
            episodeId: { type: ['string', 'null'] }, sceneId: { type: ['string', 'null'] },
            sourceSpans: { type: 'array', items: { $ref: '#/components/schemas/SourceSpan' } },
            bindings: { type: 'array', items: { $ref: '#/components/schemas/ShotBinding' } },
          },
        },
        UpdateShotRequest: {
          type: 'object', additionalProperties: false, required: ['expectedLockVersion'],
          properties: {
            expectedLockVersion: { type: 'integer', minimum: 1 },
            title: { type: 'string', maxLength: 200 }, description: { type: 'string' },
            shotSize: { type: ['string', 'null'] }, cameraMove: { type: ['string', 'null'] },
            durationFrames: { type: 'integer', minimum: 1 }, status: { $ref: '#/components/schemas/ShotStatus' },
            episodeId: { type: ['string', 'null'] }, sceneId: { type: ['string', 'null'] },
            sourceSpans: { type: 'array', items: { $ref: '#/components/schemas/SourceSpan' } },
            bindings: { type: 'array', items: { $ref: '#/components/schemas/ShotBinding' } },
            changeSummary: { type: 'string', maxLength: 500 },
          },
        },
        ShotRevision: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'shotId', 'projectId', 'revisionNo', 'snapshot', 'changedFields', 'changeSummary', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' }, shotId: { type: 'string' }, projectId: { type: 'string' }, revisionNo: { type: 'integer' },
            snapshot: { type: 'object' }, changedFields: { type: 'array', items: { type: 'string' } },
            changeSummary: { type: 'string' }, createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        ShotRevisionList: {
          type: 'object', additionalProperties: false, required: ['revisions'],
          properties: { revisions: { type: 'array', items: { $ref: '#/components/schemas/ShotRevision' } } },
        },
        UploadStatus: { type: 'string', enum: ['in_progress', 'completed', 'aborted'] },
        UploadSession: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'name', 'mediaKind', 'contentType', 'byteSize', 'chunkSize', 'totalChunks', 'checksum', 'status', 'fileId', 'mediaObjectId', 'createdBy', 'createdAt', 'updatedAt', 'completedAt', 'uploadedParts', 'missingParts', 'receivedBytes'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, name: { type: 'string' },
            mediaKind: { type: 'string', enum: ['original', 'proxy'] }, contentType: { type: 'string' },
            byteSize: { type: 'integer' }, chunkSize: { type: 'integer' }, totalChunks: { type: 'integer' },
            checksum: { type: ['string', 'null'] }, status: { $ref: '#/components/schemas/UploadStatus' },
            fileId: { type: ['string', 'null'] }, mediaObjectId: { type: ['string', 'null'] },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' }, updatedAt: { type: 'string' },
            completedAt: { type: ['string', 'null'] },
            uploadedParts: { type: 'array', items: { type: 'integer' } },
            missingParts: { type: 'array', items: { type: 'integer' } },
            receivedBytes: { type: 'integer' },
          },
        },
        UploadList: {
          type: 'object', additionalProperties: false, required: ['uploads'],
          properties: { uploads: { type: 'array', items: { $ref: '#/components/schemas/UploadSession' } } },
        },
        UploadDetail: {
          type: 'object', additionalProperties: false, required: ['upload', 'media'],
          properties: {
            upload: { $ref: '#/components/schemas/UploadSession' },
            media: { anyOf: [{ $ref: '#/components/schemas/MediaObject' }, { type: 'null' }] },
          },
        },
        CreateUploadRequest: {
          type: 'object', additionalProperties: false, required: ['name', 'contentType', 'byteSize'],
          properties: {
            name: { type: 'string', maxLength: 200 }, contentType: { type: 'string' }, byteSize: { type: 'integer', minimum: 1 },
            chunkSize: { type: 'integer', minimum: 1 }, mediaKind: { type: 'string', enum: ['original', 'proxy'] },
            checksum: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
          },
        },
        PutUploadPartRequest: {
          type: 'object', additionalProperties: false, required: ['contentBase64'],
          properties: { contentBase64: { type: 'string' }, checksum: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' } },
        },
        PutUploadPartResult: {
          type: 'object', additionalProperties: false, required: ['upload', 'part', 'replayed'],
          properties: {
            upload: { $ref: '#/components/schemas/UploadSession' },
            part: {
              type: 'object', additionalProperties: false, required: ['uploadId', 'partNo', 'byteSize', 'checksum', 'createdAt'],
              properties: { uploadId: { type: 'string' }, partNo: { type: 'integer' }, byteSize: { type: 'integer' }, checksum: { type: 'string' }, createdAt: { type: 'string' } },
            },
            replayed: { type: 'boolean' },
          },
        },
        CompleteUploadResult: {
          type: 'object', additionalProperties: false, required: ['upload', 'fileId', 'mediaObjectId', 'checksum', 'byteSize', 'replayed'],
          properties: {
            upload: { $ref: '#/components/schemas/UploadSession' }, fileId: { type: 'string' }, mediaObjectId: { type: 'string' },
            checksum: { type: 'string' }, byteSize: { type: 'integer' }, replayed: { type: 'boolean' },
          },
        },
        AbortUploadResult: {
          type: 'object', additionalProperties: false, required: ['upload'],
          properties: { upload: { $ref: '#/components/schemas/UploadSession' } },
        },
        MediaDerivative: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'projectId', 'mediaObjectId', 'kind', 'contentType', 'byteSize', 'checksum', 'width', 'height', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, mediaObjectId: { type: 'string' },
            kind: { type: 'string', enum: ['thumbnail', 'playback_proxy'] }, contentType: { type: 'string' },
            byteSize: { type: 'integer' }, checksum: { type: 'string' },
            width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        MediaDerivativeList: {
          type: 'object', additionalProperties: false, required: ['derivatives'],
          properties: { derivatives: { type: 'array', items: { $ref: '#/components/schemas/MediaDerivative' } } },
        },
        CreateMediaDerivativeRequest: {
          type: 'object', additionalProperties: false, required: ['kind', 'contentType', 'contentBase64'],
          properties: {
            kind: { type: 'string', enum: ['thumbnail', 'playback_proxy'] }, contentType: { type: 'string' },
            contentBase64: { type: 'string' }, width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] },
          },
        },
        SkillRelease: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'packageId', 'version', 'title', 'description', 'kind', 'scope', 'origin', 'status', 'tools', 'requires', 'provides', 'permissions', 'manifest', 'instructions', 'contentHash', 'source', 'license', 'checksum', 'signedBy', 'createdBy', 'createdAt', 'updatedAt', 'publishedAt'],
          properties: {
            id: { type: 'string' },
            packageId: { type: 'string' },
            version: { type: 'string' },
            title: { type: 'string' },
            description: { type: 'string' },
            kind: { enum: ['local', 'image', 'video', 'workflow', 'guide'] },
            scope: { enum: ['batch', 'shot', 'character-look', 'scene'] },
            origin: { enum: ['builtin', 'team'] },
            status: { enum: ['draft', 'sandbox', 'published', 'disabled', 'retired'] },
            tools: { type: 'array', items: { type: 'string' } },
            requires: { type: 'array', items: { type: 'string' } },
            provides: { type: 'array', items: { type: 'string' } },
            permissions: { type: 'array', items: { type: 'string' } },
            manifest: { type: 'object' },
            instructions: { type: 'string' },
            contentHash: { type: 'string' },
            source: { type: 'string' },
            license: { type: 'string' },
            checksum: { type: 'string' },
            signedBy: { type: ['string', 'null'] },
            createdBy: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
            publishedAt: { type: ['string', 'null'] },
          },
        },
        SkillReleaseList: {
          type: 'object',
          additionalProperties: false,
          required: ['releases'],
          properties: { releases: { type: 'array', items: { $ref: '#/components/schemas/SkillRelease' } } },
        },
        ImportSkillRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['version', 'kind', 'title', 'tools', 'provides'],
          properties: {
            packageId: { type: 'string' },
            id: { type: 'string' },
            version: { type: 'string' },
            title: { type: 'string' },
            description: { type: 'string' },
            kind: { enum: ['local', 'image', 'video', 'workflow', 'guide'] },
            scope: { enum: ['batch', 'shot', 'character-look', 'scene'] },
            tools: { type: 'array', items: { type: 'string' } },
            requires: { type: 'array', items: { type: 'string' } },
            provides: { type: 'array', items: { type: 'string' } },
            permissions: { type: 'array', items: { type: 'string' } },
            steps: { type: 'array', items: { type: 'object' } },
            instructions: { type: 'string' },
            source: { type: 'string' },
            license: { type: 'string' },
            contentHash: { type: 'string' },
            manifest: { type: 'object' },
            status: { enum: ['draft', 'sandbox'] },
          },
        },
        SkillStatusRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: {
            status: { enum: ['draft', 'sandbox', 'published', 'disabled', 'retired'] },
            note: { type: 'string', maxLength: 500 },
          },
        },
        SkillGrant: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'releaseId', 'projectId', 'status', 'grantedBy', 'revokedBy', 'note', 'createdAt', 'updatedAt', 'revokedAt'],
          properties: {
            id: { type: 'string' },
            releaseId: { type: 'string' },
            projectId: { type: 'string' },
            status: { enum: ['active', 'revoked'] },
            grantedBy: { type: ['string', 'null'] },
            revokedBy: { type: ['string', 'null'] },
            note: { type: 'string' },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
            revokedAt: { type: ['string', 'null'] },
          },
        },
        SkillGrantList: {
          type: 'object',
          additionalProperties: false,
          required: ['grants'],
          properties: { grants: { type: 'array', items: { $ref: '#/components/schemas/SkillGrant' } } },
        },
        SkillGrantResult: {
          type: 'object',
          additionalProperties: false,
          required: ['changed', 'grant'],
          properties: { changed: { type: 'boolean' }, grant: { $ref: '#/components/schemas/SkillGrant' } },
        },
        GrantSkillRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'releaseId'],
          properties: { projectId: { type: 'string' }, releaseId: { type: 'string' }, note: { type: 'string', maxLength: 500 } },
        },
        RevokeSkillGrantRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'releaseId'],
          properties: { projectId: { type: 'string' }, releaseId: { type: 'string' }, note: { type: 'string', maxLength: 500 } },
        },
        SkillPin: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'packageId', 'releaseId', 'pinnedBy', 'note', 'createdAt', 'updatedAt'],
          properties: {
            projectId: { type: 'string' },
            packageId: { type: 'string' },
            releaseId: { type: 'string' },
            pinnedBy: { type: ['string', 'null'] },
            note: { type: 'string' },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
        SkillPinList: {
          type: 'object',
          additionalProperties: false,
          required: ['pins'],
          properties: { pins: { type: 'array', items: { $ref: '#/components/schemas/SkillPin' } } },
        },
        SkillPinResult: {
          type: 'object',
          additionalProperties: false,
          required: ['changed', 'pin'],
          properties: { changed: { type: 'boolean' }, pin: { $ref: '#/components/schemas/SkillPin' } },
        },
        PinSkillRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['projectId', 'releaseId'],
          properties: { projectId: { type: 'string' }, releaseId: { type: 'string' }, note: { type: 'string', maxLength: 500 } },
        },
        SkillUnpinResult: {
          type: 'object',
          additionalProperties: false,
          required: ['changed'],
          properties: { changed: { type: 'boolean' } },
        },
        SkillAudit: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'releaseId', 'projectId', 'action', 'actorUserId', 'note', 'detail', 'createdAt'],
          properties: {
            id: { type: 'string' },
            releaseId: { type: ['string', 'null'] },
            projectId: { type: ['string', 'null'] },
            action: { enum: ['imported', 'status_changed', 'granted', 'revoked', 'pinned', 'rolled_back', 'unpinned'] },
            actorUserId: { type: ['string', 'null'] },
            note: { type: 'string' },
            detail: { type: 'object' },
            createdAt: { type: 'string' },
          },
        },
        SkillAuditList: {
          type: 'object',
          additionalProperties: false,
          required: ['audit'],
          properties: { audit: { type: 'array', items: { $ref: '#/components/schemas/SkillAudit' } } },
        },
        VisibleSkillVersion: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'version', 'status', 'pinned', 'granted', 'disabledReason'],
          properties: {
            id: { type: 'string' },
            version: { type: 'string' },
            status: { enum: ['draft', 'sandbox', 'published', 'disabled', 'retired'] },
            pinned: { type: 'boolean' },
            granted: { type: 'boolean' },
            disabledReason: { type: ['string', 'null'] },
          },
        },
        VisibleSkill: {
          type: 'object',
          additionalProperties: false,
          required: ['packageId', 'title', 'description', 'kind', 'scope', 'origin', 'effective', 'versions', 'pinnedReleaseId', 'permissions'],
          properties: {
            packageId: { type: 'string' },
            title: { type: 'string' },
            description: { type: 'string' },
            kind: { enum: ['local', 'image', 'video', 'workflow', 'guide'] },
            scope: { enum: ['batch', 'shot', 'character-look', 'scene'] },
            origin: { enum: ['builtin', 'team'] },
            effective: { $ref: '#/components/schemas/SkillRelease' },
            versions: { type: 'array', items: { $ref: '#/components/schemas/VisibleSkillVersion' } },
            pinnedReleaseId: { type: ['string', 'null'] },
            permissions: { type: 'array', items: { type: 'string' } },
          },
        },
        ProjectSkillList: {
          type: 'object',
          additionalProperties: false,
          required: ['skills', 'pins'],
          properties: {
            skills: { type: 'array', items: { $ref: '#/components/schemas/VisibleSkill' } },
            pins: { type: 'array', items: { $ref: '#/components/schemas/SkillPin' } },
          },
        },
        CompiledSkillNode: {
          type: 'object', additionalProperties: false,
          required: ['nodeKey', 'ordinal', 'skillPackageId', 'skillId', 'releaseId', 'version', 'contentHash', 'title', 'kind', 'scope', 'units', 'shotId', 'shotNo', 'reuseKey', 'outputSlot', 'outputIndex', 'tools', 'limits', 'permissions', 'requires', 'dependsOn', 'missingInputs', 'reusedAsset', 'overridden', 'overrideReason', 'prompt', 'promptHash'],
          properties: {
            nodeKey: { type: 'string' },
            ordinal: { type: 'integer', minimum: 0 },
            skillPackageId: { type: 'string' },
            skillId: { type: 'string' },
            releaseId: { type: 'string' },
            version: { type: 'string' },
            contentHash: { type: 'string' },
            title: { type: 'string' },
            kind: { type: 'string' },
            scope: { type: 'string' },
            units: { type: 'integer', minimum: 1 },
            shotId: { type: ['string', 'null'] },
            shotNo: { type: ['integer', 'null'] },
            reuseKey: { type: 'string' },
            outputSlot: { type: 'string' },
            outputIndex: { type: 'integer', minimum: 0 },
            tools: { type: 'array', items: { type: 'string' } },
            limits: { type: 'object', additionalProperties: { type: 'integer' } },
            permissions: { type: 'array', items: { type: 'string' } },
            requires: { type: 'array', items: { type: 'string' } },
            dependsOn: { type: 'array', items: { type: 'string' } },
            missingInputs: { type: 'array', items: { type: 'string' } },
            reusedAsset: { type: 'boolean' },
            overridden: { type: 'boolean' },
            overrideReason: { type: ['string', 'null'] },
            prompt: { type: 'string', description: 'Resolved prompt the vendor route receives for this node.' },
            promptHash: { type: 'string', description: 'sha256 of prompt; bound into the plan and quote digests.' },
          },
        },
        CompiledSkillEdge: {
          type: 'object', additionalProperties: false,
          required: ['from', 'to', 'slot', 'outputIndex', 'source'],
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            slot: { type: 'string' },
            outputIndex: { type: 'integer', minimum: 0 },
            source: { enum: ['skill', 'asset', 'project'] },
          },
        },
        ShotOverride: {
          type: 'object', additionalProperties: false,
          required: ['reason', 'skipPackageIds', 'durationSeconds'],
          properties: {
            reason: { type: 'string', minLength: 1, maxLength: 500 },
            skipPackageIds: { type: 'array', items: { type: 'string' } },
            durationSeconds: { type: ['integer', 'null'], minimum: 1, maximum: 120 },
          },
        },
        ShotOverrideInput: {
          type: 'object', additionalProperties: false,
          required: ['reason'],
          properties: {
            reason: { type: 'string', minLength: 1, maxLength: 500 },
            skipPackageIds: { type: 'array', items: { type: 'string' } },
            durationSeconds: { type: ['integer', 'null'], minimum: 1, maximum: 120 },
          },
        },
        CompileIssueProvider: {
          type: 'object', additionalProperties: false,
          required: ['packageId', 'title'],
          properties: { packageId: { type: 'string' }, title: { type: 'string' } },
        },
        CompileIssue: {
          type: 'object', additionalProperties: false,
          required: ['code', 'message', 'hint', 'nodeKey', 'skillPackageId', 'slot', 'shotId', 'providers'],
          properties: {
            code: { enum: ['SKILL_CONFLICT', 'INPUT_MISSING', 'SKILL_CYCLE'] },
            message: { type: 'string' },
            hint: { type: 'string' },
            nodeKey: { type: ['string', 'null'] },
            skillPackageId: { type: ['string', 'null'] },
            slot: { type: ['string', 'null'] },
            packageIds: { type: 'array', items: { type: 'string' } },
            cycle: { type: 'array', items: { type: 'string' } },
            remedies: { type: 'array', items: { type: 'string' } },
            shotId: { type: ['string', 'null'] },
            providers: { type: 'array', items: { $ref: '#/components/schemas/CompileIssueProvider' } },
          },
        },
        CompiledSkillSelection: {
          type: 'object', additionalProperties: false,
          required: ['packageId', 'releaseId', 'version', 'contentHash', 'title', 'kind', 'scope', 'pinned'],
          properties: {
            packageId: { type: 'string' },
            releaseId: { type: 'string' },
            version: { type: 'string' },
            contentHash: { type: 'string' },
            title: { type: 'string' },
            kind: { type: 'string' },
            scope: { type: 'string' },
            pinned: { type: 'boolean' },
          },
        },
        CompiledSkillShared: {
          type: 'object', additionalProperties: false,
          required: ['nodeKey', 'skillPackageId', 'outputSlot', 'usedByShotCount', 'shotIds'],
          properties: {
            nodeKey: { type: 'string' },
            skillPackageId: { type: 'string' },
            outputSlot: { type: 'string' },
            usedByShotCount: { type: 'integer', minimum: 0 },
            shotIds: { type: 'array', items: { type: 'string' } },
          },
        },
        CompiledSkillPlan: {
          type: 'object', additionalProperties: false,
          required: ['version', 'projectId', 'scriptRevisionId', 'shotIds', 'digest', 'confirmable', 'nodeCount', 'selection', 'nodes', 'edges', 'issues', 'shared', 'externalInputs', 'shotOverrides'],
          properties: {
            version: { type: 'string' },
            projectId: { type: 'string' },
            scriptRevisionId: { type: ['string', 'null'] },
            shotIds: { type: 'array', items: { type: 'string' } },
            digest: { type: 'string' },
            confirmable: { type: 'boolean' },
            nodeCount: { type: 'integer', minimum: 0 },
            selection: { type: 'array', items: { $ref: '#/components/schemas/CompiledSkillSelection' } },
            nodes: { type: 'array', items: { $ref: '#/components/schemas/CompiledSkillNode' } },
            edges: { type: 'array', items: { $ref: '#/components/schemas/CompiledSkillEdge' } },
            issues: { type: 'array', items: { $ref: '#/components/schemas/CompileIssue' } },
            shared: { type: 'array', items: { $ref: '#/components/schemas/CompiledSkillShared' } },
            externalInputs: { type: 'object', additionalProperties: { type: 'string' } },
            shotOverrides: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ShotOverride' } },
          },
        },
        CharacterDossierRequest: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            theme: { type: 'string', enum: ['light', 'dark'] },
            accentColor: { type: 'string' },
            styleTag: { type: 'string' },
            slots: { type: 'object', additionalProperties: { type: 'string' } },
            profile: { type: 'object', additionalProperties: true },
            expressionLabels: { type: 'array', items: { type: 'string' } },
            swatches: { type: 'object', additionalProperties: true },
            assetId: { type: 'string' },
            createAsset: { type: 'boolean' },
            bindToAsset: { type: 'boolean' },
            label: { type: 'string' },
          },
        },
        CharacterDossierResult: {
          type: 'object',
          required: ['fileId', 'mediaObjectId', 'width', 'height', 'status'],
          properties: {
            kind: { type: 'string' },
            status: { type: 'string' },
            fileId: { type: 'string' },
            mediaObjectId: { type: 'string' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            byteSize: { type: 'integer' },
            assetId: { type: 'string' },
            assetRevisionId: { type: 'string' },
            message: { type: 'string' },
          },
        },
        CompileSkillPlanRequest: {
          type: 'object', additionalProperties: false,
          required: ['packageIds'],
          properties: {
            packageIds: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string' } },
            shotIds: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string' }, description: 'Narrowed shot range; an empty array is rejected (SHOT_RANGE_EMPTY), never treated as the whole project.' },
            versions: { type: 'object', additionalProperties: { type: 'string' } },
            externalInputs: { type: 'object', additionalProperties: { type: 'string' } },
            shotOverrides: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ShotOverrideInput' } },
            scriptRevisionId: { type: 'string' },
            maxNodes: { type: 'integer', minimum: 1 },
          },
        },
        FrozenQuoteNode: {
          type: 'object', additionalProperties: false,
          required: ['nodeKey', 'ordinal', 'skillPackageId', 'skillId', 'skillReleaseId', 'skillVersion', 'contentHash', 'outputSlot', 'outputIndex', 'shotId', 'reuseKey', 'scope', 'units', 'dependsOn', 'permissions', 'limits', 'maxStepAmount', 'prompt', 'promptHash'],
          properties: {
            nodeKey: { type: 'string' }, ordinal: { type: 'integer', minimum: 0 },
            skillPackageId: { type: 'string' }, skillId: { type: 'string' },
            skillReleaseId: { type: 'string' }, skillVersion: { type: 'string' },
            contentHash: { type: 'string' }, outputSlot: { type: 'string' },
            outputIndex: { type: 'integer', minimum: 0 },
            shotId: { type: ['string', 'null'] }, reuseKey: { type: 'string' },
            scope: { type: 'string' }, units: { type: 'integer', minimum: 1 },
            dependsOn: { type: 'array', items: { type: 'string' } },
            permissions: { type: 'array', items: { type: 'string' } },
            limits: { type: 'object', additionalProperties: { type: 'integer' } },
            maxStepAmount: { type: 'integer', minimum: 0 },
            prompt: { type: ['string', 'null'], description: 'Prompt frozen at quote time; null only for quotes created before P3-12b.' },
            promptHash: { type: ['string', 'null'], description: 'sha256 of prompt, bound into the frozen quote digest.' },
          },
        },
        FrozenQuoteItem: {
          type: 'object', additionalProperties: false,
          required: ['id', 'nodeKey', 'shotId', 'skillId', 'skillReleaseId', 'skillVersion', 'operation', 'route', 'routeClassificationId', 'zone', 'channelId', 'region', 'modelId', 'modelVersion', 'outputSlot', 'outputIndex', 'variant', 'rateUnit', 'quantity', 'unitAmount', 'minimumCharge', 'amount'],
          properties: {
            id: { type: 'string' }, nodeKey: { type: ['string', 'null'] }, shotId: { type: ['string', 'null'] },
            skillId: { type: 'string' }, skillReleaseId: { type: ['string', 'null'] }, skillVersion: { type: ['string', 'null'] },
            operation: { type: 'string' }, route: { type: 'string' },
            routeClassificationId: { type: ['string', 'null'] }, zone: { enum: ['internal', 'external'] },
            channelId: { type: ['string', 'null'] }, region: { type: ['string', 'null'] },
            modelId: { type: ['string', 'null'] }, modelVersion: { type: ['string', 'null'] },
            outputSlot: { type: ['string', 'null'] }, outputIndex: { type: ['integer', 'null'] },
            variant: { type: ['string', 'null'] }, rateUnit: { type: ['string', 'null'] },
            quantity: { type: 'integer', minimum: 1 }, unitAmount: { type: 'integer', minimum: 0 },
            minimumCharge: { type: 'integer', minimum: 0 }, amount: { type: 'integer', minimum: 0 },
          },
        },
        FrozenQuoteInputEdge: {
          type: 'object', additionalProperties: false,
          required: ['nodeKey', 'slot', 'source', 'fromKey', 'outputIndex', 'licenseState', 'assetRevisionId', 'contentHash'],
          properties: {
            nodeKey: { type: 'string' }, slot: { type: 'string' },
            source: { enum: ['skill', 'asset', 'project'] }, fromKey: { type: 'string' },
            outputIndex: { type: 'integer', minimum: 0 },
            licenseState: { enum: ['project', 'asset', 'produced'] },
            assetRevisionId: { type: ['string', 'null'] }, contentHash: { type: ['string', 'null'] },
          },
        },
        FrozenQuoteSelection: {
          type: 'object', additionalProperties: false,
          required: ['packageId', 'releaseId', 'version', 'contentHash', 'title', 'kind', 'scope', 'pinned'],
          properties: {
            packageId: { type: 'string' }, releaseId: { type: 'string' }, version: { type: 'string' },
            contentHash: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string' },
            scope: { type: 'string' }, pinned: { type: 'boolean' },
          },
        },
        FrozenQuote: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'status', 'currency', 'totalAmount', 'reserveCeiling', 'reservedAmount', 'digest', 'skillPlanDigest', 'skillCompileVersion', 'rateVersion', 'policyVersion', 'permissionVersion', 'egressPolicy', 'budgetLimitAtQuote', 'committedAtQuote', 'availableAtQuote', 'actorUserId', 'quotedAt', 'expiresAt', 'needsReservation', 'shotIds', 'selection', 'nodes', 'items', 'inputs', 'budget', 'selectionInputs', 'supersededByQuoteId', 'supersededAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, status: { type: 'string' },
            currency: { type: 'string' }, totalAmount: { type: 'integer', minimum: 0 },
            reserveCeiling: { type: 'integer', minimum: 0 }, reservedAmount: { type: 'integer', minimum: 0 },
            digest: { type: 'string' }, skillPlanDigest: { type: ['string', 'null'] },
            skillCompileVersion: { type: ['string', 'null'] }, rateVersion: { type: 'string' },
            policyVersion: { type: 'integer', minimum: 1 }, permissionVersion: { type: ['integer', 'null'] },
            egressPolicy: { type: ['string', 'null'] },
            budgetLimitAtQuote: { type: ['integer', 'null'] }, committedAtQuote: { type: ['integer', 'null'] },
            availableAtQuote: { type: ['integer', 'null'] }, actorUserId: { type: ['string', 'null'] },
            quotedAt: { type: ['string', 'null'] }, expiresAt: { type: 'string' },
            needsReservation: { type: 'boolean' },
            shotIds: { type: 'array', items: { type: 'string' } },
            selection: { type: 'array', items: { $ref: '#/components/schemas/FrozenQuoteSelection' } },
            nodes: { type: 'array', items: { $ref: '#/components/schemas/FrozenQuoteNode' } },
            items: { type: 'array', items: { $ref: '#/components/schemas/FrozenQuoteItem' } },
            inputs: { type: 'array', items: { $ref: '#/components/schemas/FrozenQuoteInputEdge' } },
            budget: { type: 'object', additionalProperties: true },
            selectionInputs: {
              type: ['object', 'null'], additionalProperties: false,
              description: 'The exact selection this quote was priced from, so it can be re-quoted as-is. Null for quotes frozen before P2-06.',
              required: ['packageIds', 'versions', 'shotIds', 'scopeMode', 'scopeShotIds', 'scopeVersion', 'externalInputs', 'shotOverrides', 'scriptRevisionId', 'reserveBufferBps', 'maxNodes'],
              properties: {
                packageIds: { type: 'array', items: { type: 'string' } },
                versions: { type: 'object', additionalProperties: true },
                shotIds: { type: ['array', 'null'], items: { type: 'string' } },
                scopeMode: { enum: ['project', 'shots'] },
                scopeShotIds: { type: 'array', items: { type: 'string' } },
                scopeVersion: { type: 'integer' },
                externalInputs: { type: 'object', additionalProperties: true },
                shotOverrides: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ShotOverride' } },
                scriptRevisionId: { type: ['string', 'null'] },
                reserveBufferBps: { type: 'integer' },
                maxNodes: { type: 'integer' },
              },
            },
            supersededByQuoteId: { type: ['string', 'null'], description: 'Newer quote that replaced this one; a superseded quote can never be confirmed.' },
            supersededAt: { type: ['string', 'null'] },
          },
        },
        CreateFrozenQuoteRequest: {
          type: 'object', additionalProperties: false,
          required: ['packageIds'],
          properties: {
            packageIds: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string' } },
            shotIds: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string' }, description: 'Narrowed shot range; an empty array is rejected (SHOT_RANGE_EMPTY), never treated as the whole project.' },
            versions: { type: 'object', additionalProperties: { type: 'string' } },
            externalInputs: { type: 'object', additionalProperties: { type: 'string' } },
            shotOverrides: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ShotOverrideInput' } },
            scriptRevisionId: { type: 'string' },
            ttlMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
            bufferBps: { type: 'integer', minimum: 0, maximum: 20000 },
            maxNodes: { type: 'integer', minimum: 1 },
          },
        },
        FrozenQuoteFreshness: {
          type: 'object', additionalProperties: false,
          required: ['quoteId', 'projectId', 'fresh', 'checkedAt', 'differences'],
          properties: {
            quoteId: { type: 'string' }, projectId: { type: 'string' }, fresh: { type: 'boolean' },
            checkedAt: { type: 'string' },
            differences: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: true,
                required: ['code', 'field', 'expected', 'actual', 'message'],
                properties: {
                  code: { type: 'string' }, field: { type: 'string' },
                  expected: { type: ['string', 'integer', 'null'] }, actual: { type: ['string', 'integer', 'null'] },
                  message: { type: 'string' }, nodeKey: { type: 'string' },
                },
              },
            },
          },
        },
        RequoteRequest: {
          type: 'object', additionalProperties: false,
          properties: {
            ttlMinutes: { type: 'integer', description: 'Optional lifetime for the new quote; clamped to 1..1440.' },
          },
        },
        ConfirmBatchRequest: {
          type: 'object', additionalProperties: false,
          properties: {
            idempotencyKey: { type: 'string', description: 'Alternative to the Idempotency-Key header.' },
            note: { type: 'string', description: 'Optional operator note, recorded on the reserve ledger entry only.' },
          },
        },
        BatchPlanNode: {
          type: 'object', additionalProperties: false,
          required: ['nodeKey', 'ordinal', 'skillPackageId', 'skillReleaseId', 'skillVersion', 'skillId', 'operation', 'shotId', 'outputSlot', 'outputIndex', 'route', 'channelId', 'region', 'modelId', 'modelVersion', 'dependsOn', 'maxStepAmount', 'permissions', 'limits', 'contentHash', 'inputs'],
          properties: {
            nodeKey: { type: 'string' }, ordinal: { type: 'integer' },
            skillPackageId: { type: 'string' }, skillReleaseId: { type: 'string' }, skillVersion: { type: 'string' }, skillId: { type: 'string' },
            operation: { type: 'string' }, shotId: { type: ['string', 'null'] },
            outputSlot: { type: 'string' }, outputIndex: { type: 'integer' },
            route: { type: 'string' },
            channelId: { type: ['string', 'null'] }, region: { type: ['string', 'null'] },
            modelId: { type: ['string', 'null'] }, modelVersion: { type: ['string', 'null'] },
            dependsOn: { type: 'array', items: { type: 'string' } },
            maxStepAmount: { type: 'integer', description: 'Per-node quoted cost estimate in minor units (statistics only; non-negative).' },
            permissions: { type: 'array', items: { type: 'string' }, description: 'Skill permissions the node was priced under.' },
            limits: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Declared per-step limits from the effective release.' },
            contentHash: { type: 'string', description: 'Hash of the compiled node; a worker proves it submits exactly the priced node.' },
            inputs: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['slot', 'source', 'fromKey', 'outputIndex', 'licenseState', 'assetRevisionId', 'contentHash'],
                properties: {
                  slot: { type: 'string' }, source: { enum: ['skill', 'asset', 'project'] },
                  fromKey: { type: 'string' }, outputIndex: { type: 'integer' },
                  licenseState: { enum: ['project', 'asset', 'produced'] },
                  assetRevisionId: { type: ['string', 'null'] }, contentHash: { type: ['string', 'null'] },
                },
              },
            },
          },
        },
        BatchProgress: {
          type: 'object', additionalProperties: false,
          required: ['version', 'batchId', 'projectId', 'quoteId', 'reservationId', 'status', 'total', 'counts', 'settled', 'progress', 'produced', 'failed', 'cancelled', 'blocked', 'pending', 'nodes', 'createdAt', 'updatedAt', 'completedAt'],
          properties: {
            version: { type: 'string' }, batchId: { type: 'string' }, projectId: { type: 'string' },
            quoteId: { type: 'string' }, reservationId: { type: ['string', 'null'] },
            status: { enum: ['running', 'completed', 'partial', 'failed', 'cancelled'] },
            total: { type: 'integer' }, settled: { type: 'integer' }, progress: { type: 'number' },
            produced: { type: 'integer' }, failed: { type: 'integer' }, cancelled: { type: 'integer' },
            blocked: { type: 'integer' }, pending: { type: 'integer' },
            counts: { type: 'object', additionalProperties: { type: 'integer' } },
            nodes: { type: 'array', items: { type: 'object', additionalProperties: true } },
            createdAt: { type: 'string' }, updatedAt: { type: 'string' }, completedAt: { type: ['string', 'null'] },
          },
        },
        SettleBatchNodeRequest: {
          type: 'object', additionalProperties: false,
          required: ['state'],
          properties: {
            state: { enum: ['succeeded', 'failed'] },
            resultRef: { type: ['string', 'null'], description: 'Private result reference the job already produced.' },
            resultChecksum: { type: ['string', 'null'] },
            errorCode: { type: ['string', 'null'] },
          },
        },
        DispatchVerification: {
          type: 'object', additionalProperties: false,
          required: ['version', 'projectId', 'quoteId', 'reservationId', 'quoteDigest', 'skillPlanDigest', 'skillCompileVersion', 'policyVersion', 'permissionVersion', 'dispatchable', 'blocked', 'hasWork', 'requiresRequote', 'checkedAt'],
          properties: {
            version: { type: 'string' }, projectId: { type: 'string' }, quoteId: { type: 'string' },
            reservationId: { type: ['string', 'null'] },
            quoteDigest: { type: 'string' }, skillPlanDigest: { type: ['string', 'null'] }, skillCompileVersion: { type: ['string', 'null'] },
            policyVersion: { type: 'integer' }, permissionVersion: { type: ['integer', 'null'] },
            dispatchable: { type: 'array', items: { type: 'object', additionalProperties: true } },
            blocked: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['nodeKey', 'ordinal', 'code', 'field', 'frozen', 'live', 'skillPackageId', 'shotId', 'remedy'],
                properties: {
                  nodeKey: { type: 'string' }, ordinal: { type: 'integer' },
                  code: { enum: ['SKILL_RELEASE_DISABLED', 'SKILL_VERSION_CHANGED', 'SKILL_NOT_GRANTED', 'ASSET_REVISION_GONE', 'ROUTE_NOT_ALLOWED', 'EGRESS_BLOCKED', 'PERMISSION_REVOKED', 'STEP_LIMIT_EXCEEDED', 'DEPENDENCY_BLOCKED'] },
                  field: { type: 'string' }, frozen: { type: ['string', 'null'] }, live: { type: ['string', 'null'] },
                  skillPackageId: { type: 'string' }, shotId: { type: ['string', 'null'] }, remedy: { type: 'string' },
                },
              },
            },
            hasWork: { type: 'boolean' }, requiresRequote: { type: 'boolean' }, checkedAt: { type: 'string' },
          },
        },
        BatchConfirmation: {
          type: 'object', additionalProperties: false,
          required: ['version', 'reservationId', 'projectId', 'quoteId', 'idempotencyKey', 'status', 'amount', 'currency', 'replayed', 'quoteDigest', 'skillPlanDigest', 'skillCompileVersion', 'policyVersion', 'permissionVersion', 'egressPolicy', 'actorUserId', 'confirmedAt', 'expiresAt', 'nodeCount', 'shotIds', 'nodes', 'outboxIds', 'budget'],
          properties: {
            version: { type: 'string' }, reservationId: { type: ['string', 'null'], description: 'Null for a zero-cost confirmed batch with no positive budget hold.' },
            projectId: { type: 'string' }, quoteId: { type: 'string' }, idempotencyKey: { type: 'string' },
            status: { type: 'string' }, amount: { type: 'integer' }, currency: { type: 'string' },
            replayed: { type: 'boolean', description: 'True when the same key returned the existing reservation instead of creating one.' },
            quoteDigest: { type: 'string' }, skillPlanDigest: { type: ['string', 'null'] }, skillCompileVersion: { type: ['string', 'null'] },
            policyVersion: { type: 'integer' }, permissionVersion: { type: ['integer', 'null'] }, egressPolicy: { type: ['string', 'null'] },
            actorUserId: { type: ['string', 'null'] },
            confirmedAt: { type: 'string' }, expiresAt: { type: 'string' },
            nodeCount: { type: 'integer' }, shotIds: { type: 'array', items: { type: 'string' } },
            nodes: { type: 'array', items: { $ref: '#/components/schemas/BatchPlanNode' } },
            outboxIds: { type: 'array', items: { type: 'string' } },
            budget: { $ref: '#/components/schemas/BudgetSummary' },
          },
        },
        Conversation: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'episodeId', 'title', 'createdBy', 'status', 'contextVersion', 'shotScopeMode', 'shotScopeIds', 'lastPlanId', 'nextEventSeq', 'planningCostMinor', 'planningTokensIn', 'planningTokensOut', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, episodeId: { type: ['string', 'null'] },
            title: { type: 'string' }, createdBy: { type: ['string', 'null'] },
            status: { enum: ['active', 'archived'] }, contextVersion: { type: 'integer' },
            contextSummary: { type: 'string' }, contextSummaryUptoSeq: { type: 'integer' }, contextCompactionCount: { type: 'integer' },
            lastPlanId: { type: ['string', 'null'] }, nextEventSeq: { type: 'integer' },
            shotScopeMode: { enum: ['project', 'shots'] },
            shotScopeIds: { type: 'array', items: { type: 'string' } },
            planningCostMinor: { type: 'integer', description: 'Conversation-scoped planning cost in minor currency units; separate from project ledger entries.' },
            planningTokensIn: { type: 'integer' }, planningTokensOut: { type: 'integer' },
            createdAt: { type: 'string' }, updatedAt: { type: 'string' },
          },
        },
        ConversationShotScope: {
          type: 'object', additionalProperties: false, required: ['mode', 'shotIds', 'version'],
          properties: {
            mode: { enum: ['project', 'shots'], description: 'project authorizes every shot in the project; shots authorizes exactly shotIds.' },
            shotIds: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Empty when mode is project. Never interpreted as "all shots" when mode is shots.' },
            version: { type: 'integer', description: 'Conversation context version this scope belongs to.' },
          },
        },
        ConversationShotScopeResult: {
          type: 'object', additionalProperties: false, required: ['scope'], properties: { scope: { $ref: '#/components/schemas/ConversationShotScope' } },
        },
        SetConversationShotScopeRequest: {
          type: 'object', additionalProperties: false, required: ['mode'],
          properties: {
            mode: { enum: ['project', 'shots'] },
            shotIds: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Required when mode is shots; each id must belong to the project.' },
          },
        },
        ConversationList: {
          type: 'object', additionalProperties: false, required: ['conversations'],
          properties: { conversations: { type: 'array', items: { $ref: '#/components/schemas/Conversation' } } },
        },
        ConversationCreateRequest: {
          type: 'object', additionalProperties: false,
          properties: {
            episodeId: { type: ['string', 'null'] },
            title: { type: 'string' },
            shotScopeMode: { enum: ['project', 'shots'], description: 'Defaults to project. shots requires shotScopeIds.' },
            shotScopeIds: { type: 'array', items: { type: 'string' }, maxItems: 200 },
          },
        },
        ConversationTurn: {
          type: 'object', additionalProperties: false,
          required: ['id', 'conversationId', 'projectId', 'actorUserId', 'clientMessageId', 'text', 'contextVersion', 'previousPlanId', 'status', 'modelId', 'modelVersion', 'channelId', 'routeId', 'region', 'zone', 'skillId', 'operation', 'rateVersion', 'tokensIn', 'tokensOut', 'tokensCacheRead', 'tokensCacheWrite', 'planningCostMinor', 'currency', 'errorCode', 'errorMessage', 'startedAt', 'finishedAt', 'createdAt'],
          properties: {
            id: { type: 'string' }, conversationId: { type: 'string' }, projectId: { type: 'string' },
            actorUserId: { type: ['string', 'null'] }, clientMessageId: { type: 'string' }, text: { type: 'string' },
            contextVersion: { type: 'integer' }, previousPlanId: { type: ['string', 'null'] },
            status: { enum: ['queued', 'running', 'completed', 'failed', 'cancelled'] },
            modelId: { type: ['string', 'null'] }, modelVersion: { type: ['string', 'null'] },
            channelId: { type: ['string', 'null'] }, routeId: { type: ['string', 'null'] },
            region: { type: ['string', 'null'] }, zone: { enum: ['internal', 'external', null] },
            skillId: { type: 'string' }, operation: { type: 'string' }, rateVersion: { type: ['string', 'null'] },
            tokensIn: { type: 'integer' }, tokensOut: { type: 'integer' },
            tokensCacheRead: { type: 'integer' }, tokensCacheWrite: { type: 'integer' },
            planningCostMinor: { type: 'integer' }, currency: { type: 'string' },
            errorCode: { type: ['string', 'null'] }, errorMessage: { type: ['string', 'null'] },
            startedAt: { type: ['string', 'null'] }, finishedAt: { type: ['string', 'null'] },
            createdAt: { type: 'string' },
          },
        },
        ConversationTurnList: {
          type: 'object', additionalProperties: false, required: ['turns'],
          properties: { turns: { type: 'array', items: { $ref: '#/components/schemas/ConversationTurn' } } },
        },
        TurnSubmission: {
          type: 'object', additionalProperties: false, required: ['clientMessageId', 'text'],
          properties: {
            clientMessageId: { type: 'string', description: 'Idempotency key; a repeat returns the original turn with replayed=true and starts no new inference.' },
            text: { type: 'string' },
            contextVersion: { type: 'integer' },
          },
        },
        TurnSubmissionResponse: {
          type: 'object', additionalProperties: false, required: ['replayed', 'turn', 'conversation'],
          properties: {
            replayed: { type: 'boolean' },
            turn: { $ref: '#/components/schemas/ConversationTurn' },
            conversation: { $ref: '#/components/schemas/Conversation' },
          },
        },
        ConversationMessage: {
          type: 'object', additionalProperties: false,
          required: ['id', 'conversationId', 'turnId', 'seq', 'role', 'content', 'contentJson', 'stopReason', 'tokensInput', 'tokensOutput', 'createdAt'],
          properties: {
            id: { type: 'string' }, conversationId: { type: 'string' }, turnId: { type: ['string', 'null'] },
            seq: { type: 'integer' }, role: { enum: ['system', 'user', 'assistant', 'tool'] },
            content: { type: 'string' }, contentJson: { type: 'object' },
            stopReason: { type: ['string', 'null'] },
            tokensInput: { type: ['integer', 'null'] }, tokensOutput: { type: ['integer', 'null'] },
            createdAt: { type: 'string' },
          },
        },
        ConversationMessageList: {
          type: 'object', additionalProperties: false, required: ['messages'],
          properties: { messages: { type: 'array', items: { $ref: '#/components/schemas/ConversationMessage' } } },
        },
        ConversationEvent: {
          type: 'object', additionalProperties: false,
          required: ['id', 'conversationId', 'turnId', 'seq', 'type', 'payload', 'createdAt'],
          properties: {
            id: { type: 'string' }, conversationId: { type: 'string' }, turnId: { type: ['string', 'null'] },
            seq: { type: 'integer' }, type: { type: 'string' }, payload: { type: 'object' },
            createdAt: { type: 'string' },
          },
        },
        ConversationEventPage: {
          type: 'object', additionalProperties: false,
          required: ['events', 'nextCursor', 'latestSeq', 'hasMore'],
          properties: {
            events: { type: 'array', items: { $ref: '#/components/schemas/ConversationEvent' } },
            nextCursor: { type: ['string', 'null'] },
            latestSeq: { type: 'integer' },
            hasMore: { type: 'boolean' },
          },
        },
        ConversationPlan: {
          type: 'object', additionalProperties: false,
          required: ['id', 'conversationId', 'projectId', 'turnId', 'version', 'status', 'scope', 'content', 'digest', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' }, conversationId: { type: 'string' }, projectId: { type: 'string' },
            turnId: { type: ['string', 'null'] }, version: { type: 'integer' },
            status: { enum: ['draft', 'accepted', 'superseded'] },
            scope: { type: 'object' }, content: { type: 'object' }, digest: { type: 'string' },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        ConversationPlanList: {
          type: 'object', additionalProperties: false, required: ['plans'],
          properties: { plans: { type: 'array', items: { $ref: '#/components/schemas/ConversationPlan' } } },
        },
        DraftIssue: {
          type: 'object', additionalProperties: false,
          required: ['path', 'keyword', 'message', 'field', 'hint'],
          properties: {
            path: { type: 'string' }, keyword: { type: 'string' }, message: { type: 'string' },
            field: { type: 'string' }, hint: { type: 'string' },
          },
        },
        LockedDifference: {
          type: 'object', additionalProperties: false,
          required: ['code', 'path', 'lockId', 'label', 'expected', 'actual', 'hint'],
          properties: {
            code: { enum: ['missing', 'modified', 'value_changed'] }, path: { type: 'string' },
            lockId: { type: 'string' }, label: { type: 'string' }, expected: { type: 'string' },
            actual: { type: ['string', 'null'] }, hint: { type: 'string' },
          },
        },
        LockedSpan: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'revisionId', 'paragraphId', 'startOffset', 'endOffset', 'kind', 'excerpt', 'contentHash', 'note', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, revisionId: { type: 'string' },
            paragraphId: { type: 'string' }, startOffset: { type: 'integer' }, endOffset: { type: 'integer' },
            kind: { enum: ['dialogue', 'ad_copy', 'fact'] }, excerpt: { type: 'string' },
            contentHash: { type: 'string' }, note: { type: 'string' },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        LockedSpanList: {
          type: 'object', additionalProperties: false, required: ['spans'],
          properties: { spans: { type: 'array', items: { $ref: '#/components/schemas/LockedSpan' } } },
        },
        CreateLockedSpanRequest: {
          type: 'object', additionalProperties: false,
          required: ['revisionId', 'paragraphId', 'startOffset', 'endOffset', 'kind'],
          properties: {
            revisionId: { type: 'string' }, paragraphId: { type: 'string' },
            startOffset: { type: 'integer', minimum: 0 }, endOffset: { type: 'integer', minimum: 1 },
            kind: { enum: ['dialogue', 'ad_copy', 'fact'] },
            excerpt: { type: 'string' }, note: { type: 'string' },
          },
        },
        LockedFact: {
          type: 'object', additionalProperties: false,
          required: ['id', 'projectId', 'label', 'value', 'contentHash', 'source', 'createdBy', 'createdAt'],
          properties: {
            id: { type: 'string' }, projectId: { type: 'string' }, label: { type: 'string' },
            value: { type: 'string' }, contentHash: { type: 'string' }, source: { type: 'string' },
            createdBy: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        LockedFactList: {
          type: 'object', additionalProperties: false, required: ['facts'],
          properties: { facts: { type: 'array', items: { $ref: '#/components/schemas/LockedFact' } } },
        },
        CreateLockedFactRequest: {
          type: 'object', additionalProperties: false, required: ['label', 'value'],
          properties: { label: { type: 'string' }, value: { type: 'string' }, source: { type: 'string' } },
        },
        DraftValidationRequest: {
          type: 'object', additionalProperties: false, required: ['kind'],
          properties: {
            kind: { enum: ['script_revision', 'shots', 'production_plan', 'skill_plan', 'shot_inputs'] },
            raw: { type: 'string', description: 'Raw JSON text from a model; preserved verbatim when invalid or truncated' },
            draft: { type: 'object' }, payload: {},
          },
        },
        DraftAttempt: {
          type: 'object', additionalProperties: false,
          required: ['id', 'conversationId', 'turnId', 'projectId', 'actorUserId', 'toolName', 'kind', 'schemaVersion', 'outcome', 'rawDraft', 'issues', 'repairHints', 'planId', 'createdAt'],
          properties: {
            id: { type: 'string' }, conversationId: { type: ['string', 'null'] }, turnId: { type: ['string', 'null'] },
            projectId: { type: ['string', 'null'] }, actorUserId: { type: ['string', 'null'] },
            toolName: { type: 'string' },
            kind: { enum: ['script_revision', 'shots', 'production_plan', 'skill_plan', 'shot_inputs'] },
            schemaVersion: { type: 'string' },
            outcome: { enum: ['accepted', 'invalid_json', 'schema_invalid', 'locked_content_modified'] },
            rawDraft: { type: 'string' },
            issues: { type: 'array', items: { $ref: '#/components/schemas/DraftIssue' } },
            repairHints: { type: 'array', items: { type: 'string' } },
            planId: { type: ['string', 'null'] }, createdAt: { type: 'string' },
          },
        },
        DraftAttemptList: {
          type: 'object', additionalProperties: false, required: ['attempts'],
          properties: { attempts: { type: 'array', items: { $ref: '#/components/schemas/DraftAttempt' } } },
        },
        DraftValidationResult: {
          type: 'object', additionalProperties: false,
          required: ['valid', 'outcome', 'schemaVersion', 'issues', 'repairHints'],
          properties: {
            valid: { type: 'boolean' },
            outcome: { enum: ['accepted', 'invalid_json', 'schema_invalid', 'locked_content_modified'] },
            schemaVersion: { type: 'string' },
            issues: { type: 'array', items: { $ref: '#/components/schemas/DraftIssue' } },
            repairHints: { type: 'array', items: { type: 'string' } },
            attempt: { $ref: '#/components/schemas/DraftAttempt' },
            differences: { type: 'array', items: { $ref: '#/components/schemas/LockedDifference' } },
            value: {},
          },
        },
        ToolAudit: {
          type: 'object', additionalProperties: false,
          required: ['id', 'conversationId', 'turnId', 'projectId', 'actorUserId', 'toolName', 'objectId', 'objectVersion', 'routeId', 'resultCode', 'durationMs', 'detail', 'createdAt'],
          properties: {
            id: { type: 'string' }, conversationId: { type: ['string', 'null'] }, turnId: { type: ['string', 'null'] },
            projectId: { type: ['string', 'null'] }, actorUserId: { type: ['string', 'null'] },
            toolName: { type: 'string' }, objectId: { type: ['string', 'null'] },
            objectVersion: { type: ['string', 'null'] }, routeId: { type: ['string', 'null'] },
            resultCode: { type: 'string' }, durationMs: { type: ['integer', 'null'] },
            detail: { type: 'object' }, createdAt: { type: 'string' },
          },
        },
        ToolAuditList: {
          type: 'object', additionalProperties: false, required: ['audit'],
          properties: { audit: { type: 'array', items: { $ref: '#/components/schemas/ToolAudit' } } },
        },
        PlanningPreflight: {
          type: 'object', additionalProperties: false,
          required: ['subscription', 'conversationBudget', 'conversationPlanningCostMinor'],
          properties: {
            subscription: {
              type: 'object',
              required: ['configured', 'paidAllowed', 'disabledReason', 'limits'],
              properties: {
                configured: { type: 'boolean' }, paidAllowed: { type: 'boolean' },
                disabledReason: { type: ['string', 'null'] },
                route: { type: ['object', 'null'] }, rate: { type: ['object', 'null'] },
                limits: { type: 'object' },
              },
            },
            conversationBudget: { type: 'object', required: ['allowed', 'reason'], properties: { allowed: { type: 'boolean' }, reason: { type: ['string', 'null'] } } },
            conversationPlanningCostMinor: { type: 'integer' },
          },
        },
        PlanningConfigEnvelope: {
          type: 'object', additionalProperties: false, required: ['config'],
          properties: { config: { $ref: '#/components/schemas/PlanningConfig' } },
        },
        PlanningConfig: {
          type: 'object', additionalProperties: false,
          required: ['channelId', 'modelId', 'modelVersion', 'region', 'operation', 'limits', 'updatedBy', 'updatedAt'],
          properties: {
            channelId: { type: ['string', 'null'] }, modelId: { type: ['string', 'null'] },
            modelVersion: { type: ['string', 'null'] }, region: { type: ['string', 'null'] },
            operation: { type: 'string' },
            limits: {
              type: 'object', additionalProperties: false,
              required: ['conversationCostLimitMinor', 'turnCostLimitMinor', 'maxContextChars', 'maxToolCallsPerTurn', 'maxOutputTokens', 'turnTimeoutMs', 'contextWindow', 'autoCompactThreshold', 'autoCompactEnabled'],
              properties: {
                conversationCostLimitMinor: { type: 'integer' }, turnCostLimitMinor: { type: 'integer' },
                maxContextChars: { type: 'integer' }, maxToolCallsPerTurn: { type: 'integer' },
                maxOutputTokens: { type: 'integer' }, turnTimeoutMs: { type: 'integer' },
                contextWindow: { type: 'integer' }, autoCompactThreshold: { type: 'number' }, autoCompactEnabled: { type: 'boolean' },
              },
            },
            updatedBy: { type: ['string', 'null'] }, updatedAt: { type: ['string', 'null'] },
          },
        },
        AgentSafety: {
          type: 'object', additionalProperties: false,
          required: ['version', 'agentEnabled', 'telemetryRetentionDays', 'auditDetailMode', 'updatedBy', 'updatedAt'],
          properties: {
            version: { type: 'string' },
            agentEnabled: { type: 'boolean' },
            telemetryRetentionDays: { type: 'integer' },
            auditDetailMode: { enum: ['codes_only', 'keys_and_codes'] },
            updatedBy: { type: ['string', 'null'] },
            updatedAt: { type: ['string', 'null'] },
          },
        },
        AgentSafetyEnvelope: {
          type: 'object', additionalProperties: true,
          required: ['safety'],
          properties: {
            version: { type: 'string' },
            safety: { $ref: '#/components/schemas/AgentSafety' },
            changed: { type: 'boolean' },
            config: { $ref: '#/components/schemas/PlanningConfig' },
          },
        },
        AgentSafetyUpdate: {
          type: 'object', additionalProperties: false,
          properties: {
            agentEnabled: { type: 'boolean' },
            telemetryRetentionDays: { type: 'integer', minimum: 1, maximum: 3650 },
            auditDetailMode: { enum: ['codes_only', 'keys_and_codes'] },
            note: { type: 'string' },
          },
        },
        AgentMetrics: {
          type: 'object', additionalProperties: false,
          required: ['toolCalls', 'blockedCalls', 'byTool', 'turns', 'usage', 'windowFrom', 'windowTo'],
          properties: {
            toolCalls: { type: 'integer' }, blockedCalls: { type: 'integer' },
            byTool: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['toolName', 'calls', 'blocked', 'errorCodes'],
                properties: {
                  toolName: { type: 'string' }, calls: { type: 'integer' }, blocked: { type: 'integer' },
                  errorCodes: { type: 'array', items: { type: 'object', properties: { code: { type: 'string' }, count: { type: 'integer' } } } },
                },
              },
            },
            turns: {
              type: 'object', additionalProperties: false,
              required: ['started', 'completed', 'failed', 'cancelled'],
              properties: { started: { type: 'integer' }, completed: { type: 'integer' }, failed: { type: 'integer' }, cancelled: { type: 'integer' } },
            },
            usage: {
              type: 'object', additionalProperties: false,
              required: ['tokensIn', 'tokensOut', 'costMinor'],
              properties: { tokensIn: { type: 'integer' }, tokensOut: { type: 'integer' }, costMinor: { type: 'integer' } },
            },
            windowFrom: { type: ['string', 'null'] }, windowTo: { type: 'string' },
          },
        },
        AgentMetricsEnvelope: {
          type: 'object', additionalProperties: false, required: ['version', 'metrics'],
          properties: { version: { type: 'string' }, metrics: { $ref: '#/components/schemas/AgentMetrics' } },
        },
        AgentMetricsPruneRequest: {
          type: 'object', additionalProperties: false,
          properties: {
            now: { type: 'string', format: 'date-time' },
            retentionDays: { type: 'integer', minimum: 1, maximum: 3650 },
            limit: { type: 'integer', minimum: 1, maximum: 10000 },
          },
        },
        AgentMetricsPruneResult: {
          type: 'object', additionalProperties: false,
          required: ['version', 'retentionDays', 'metricsDeleted', 'cutoff'],
          properties: {
            version: { type: 'string' }, retentionDays: { type: 'integer' },
            metricsDeleted: { type: 'integer' }, cutoff: { type: 'string' },
          },
        },
        PlanningConfigUpdate: {
          type: 'object', additionalProperties: false,
          properties: {
            channelId: { type: ['string', 'null'] }, modelId: { type: ['string', 'null'] },
            modelVersion: { type: ['string', 'null'] }, region: { type: ['string', 'null'] },
            operation: { type: 'string' }, note: { type: 'string' },
            conversationCostLimitMinor: { type: 'integer' }, turnCostLimitMinor: { type: 'integer' },
            maxContextChars: { type: 'integer' }, maxToolCallsPerTurn: { type: 'integer' },
            maxOutputTokens: { type: 'integer' }, turnTimeoutMs: { type: 'integer' },
            contextWindow: { type: 'integer' }, autoCompactThreshold: { type: 'number' }, autoCompactEnabled: { type: 'boolean' },
          },
        },
        ModelContextLimitsPatch: {
          type: 'object', additionalProperties: false,
          properties: {
            contextWindow: { type: ['integer', 'null'] }, maxOutputTokens: { type: ['integer', 'null'] },
            autoCompactThreshold: { type: ['number', 'null'] }, autoCompactEnabled: { type: 'boolean' },
            supportsVision: { type: 'boolean' }, supportsReasoning: { type: 'boolean' }, applySmartDefaults: { type: 'boolean' },
          },
        },
        ConversationContextSummary: {
          type: 'object',
          properties: {
            contextSummary: { type: 'string' }, contextSummaryUptoSeq: { type: 'integer' },
            contextCompactionCount: { type: 'integer' }, totalMessages: { type: 'integer' },
            autoCompactEnabled: { type: 'boolean' }, autoCompactThreshold: { type: 'number' },
            resolvedModel: { type: ['object', 'null'] },
          },
        },
        ConversationCompactionResult: {
          type: 'object',
          properties: {
            summary: { type: 'string' }, uptoSeq: { type: 'integer' }, compactedCount: { type: 'integer' },
            beforeChars: { type: 'integer' }, afterChars: { type: 'integer' },
          },
        },
        PlanningConfigAuditList: {
          type: 'object', additionalProperties: false, required: ['audit'],
          properties: { audit: { type: 'array', items: { type: 'object' } } },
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
                    'VALIDATION_FAILED', 'PAYLOAD_TOO_LARGE', 'CHECKSUM_MISMATCH', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT',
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
