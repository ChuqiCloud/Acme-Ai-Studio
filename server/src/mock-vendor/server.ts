import Fastify, { type FastifyInstance } from 'fastify';
import { MockVendorCore, type MockBehavior, type MockVendorOptions, type SubmitRequest } from './model.js';

export interface MockVendorApp {
  core: MockVendorCore;
  app: FastifyInstance;
}

interface CallbackTarget {
  url: string;
  secret: string;
  duplicate: boolean;
}

/**
 * Deterministic mock of a video/queue vendor: submit -> request_id -> poll -> signed media URL.
 * It never calls real providers and is safe to run inside CI.
 */
export function createMockVendorApp(options: MockVendorOptions = {}): MockVendorApp {
  const core = new MockVendorCore(options);
  const app = Fastify({ logger: false, bodyLimit: 1 << 20 });
  const callbacks: CallbackTarget[] = [];
  const deliveredCallbacks: Array<{ eventId: string; requestId: string; status: string; attempt: number }> = [];

  const deliver = async (event: { eventId: string; requestId: string; status: string }) => {
    for (const target of callbacks) {
      const attempts = target.duplicate ? 2 : 1;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const body = JSON.stringify({ ...event, signature: target.secret });
        deliveredCallbacks.push({ ...event, attempt });
        try {
          await fetch(target.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-mock-event': event.eventId },
            body,
            signal: AbortSignal.timeout(2000),
          });
        } catch {
          // Delivery failures are intentional test input: receivers must re-query instead of trusting callbacks.
        }
      }
    }
  };

  const notifyIfCallback = (requestId: string, status: string) => {
    if (callbacks.length === 0) return;
    const eventId = 'evt_' + requestId + '_' + status;
    void deliver({ eventId, requestId, status });
  };

  app.get('/health', async () => ({ ok: true }));

  app.post('/v1/admin/behavior', async (req) => {
    const patch = (req.body ?? {}) as Partial<MockBehavior>;
    core.setBehavior(patch);
    return { behavior: patch };
  });

  // Test-only control surface to script the mock.
  app.post('/v1/admin/callbacks', async (req) => {
    const target = req.body as CallbackTarget;
    if (!target || typeof target.url !== 'string' || typeof target.secret !== 'string') {
      return { ok: false };
    }
    callbacks.push({ url: target.url, secret: target.secret, duplicate: target.duplicate === true });
    return { ok: true, count: callbacks.length };
  });

  app.get('/v1/admin/callbacks-delivered', async () => deliveredCallbacks);

  app.post('/v1/admin/reset', async () => {
    core.reset();
    callbacks.length = 0;
    deliveredCallbacks.length = 0;
    core.setBehavior({ mode: 'accept', delayMs: 0, pollsUntilDone: 2, resultTtlMs: 60_000 });
    return { ok: true };
  });

  app.post('/v1/admin/jobs', async (req) => {
    const body = (req.body ?? {}) as { request: SubmitRequest; pollsUntilDone?: number; resultTtlMs?: number };
    const job = core.seedAccepted(body.request, {
      ...(typeof body.pollsUntilDone === 'number' ? { pollsUntilDone: body.pollsUntilDone } : {}),
      ...(typeof body.resultTtlMs === 'number' ? { resultTtlMs: body.resultTtlMs } : {}),
    });
    return { request_id: job.requestId, state: job.state };
  });

  app.get('/v1/admin/jobs', async () => core.jobsSnapshot().map((job) => ({
    request_id: job.requestId,
    state: job.state,
    poll_count: job.pollCount,
    created_at: job.createdAt,
  })));

  app.get('/v1/admin/calls', async () => core.log());

  app.post('/v1/videos/generations', async (req, reply) => {
    const body = req.body as SubmitRequest;
    const delay = core.currentBehavior().delayMs;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const result = core.submit(body);
    reply.code(result.status).send(result.body);
    const requestId = (result.body as { request_id?: string }).request_id;
    if (result.status === 202 && requestId) notifyIfCallback(requestId, 'queued');
    return reply;
  });

  app.get('/v1/videos/:requestId', async (req, reply) => {
    const { requestId } = req.params as { requestId: string };
    const result = core.poll(requestId);
    reply.code(result.status).send(result.body);
    const status = (result.body as { status?: string }).status;
    if (status === 'done') notifyIfCallback(requestId, 'done');
    return reply;
  });

  app.post('/v1/videos/:requestId/cancel', async (req, reply) => {
    const { requestId } = req.params as { requestId: string };
    const result = core.cancel(requestId);
    reply.code(result.status).send(result.body);
    return reply;
  });

  app.get('/media/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const result = core.fetchMedia(token);
    if (result.headers) reply.headers(result.headers);
    reply.code(result.status).send(result.body);
    return reply;
  });

  return { core, app };
}
