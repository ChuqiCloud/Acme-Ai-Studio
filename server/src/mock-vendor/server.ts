import { createHmac } from 'node:crypto';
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

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Callbacks are only delivered to loopback addresses: this mock is a CI/offline test asset. */
export function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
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

  const sign = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('hex');

  const deliver = async (event: { eventId: string; requestId: string; status: string }) => {
    for (const target of callbacks) {
      const payload = JSON.stringify({ eventId: event.eventId, requestId: event.requestId, status: event.status });
      const attempts = target.duplicate ? 2 : 1;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        deliveredCallbacks.push({ ...event, attempt });
        try {
          await fetch(target.url, {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'content-type': 'application/json',
              'x-mock-event': event.eventId,
              'x-mock-signature': sign(target.secret, payload),
            },
            body: payload,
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
    void deliver({ eventId: 'evt_' + requestId + '_' + status, requestId, status });
  };

  app.get('/health', async () => ({ ok: true }));

  app.post('/v1/admin/behavior', async (req) => {
    const patch = (req.body ?? {}) as Partial<MockBehavior>;
    core.setBehavior(patch);
    return { behavior: core.currentBehavior() };
  });

  app.get('/v1/admin/behavior', async () => core.currentBehavior());

  // Test-only control surface to script the mock. Non-loopback destinations are rejected.
  app.post('/v1/admin/callbacks', async (req, reply) => {
    const target = req.body as Partial<CallbackTarget>;
    if (!target || typeof target.url !== 'string' || typeof target.secret !== 'string' || target.secret.length < 8) {
      reply.code(400);
      return { error: 'url, secret (>=8 chars) and duplicate are required' };
    }
    if (!isLoopbackUrl(target.url)) {
      reply.code(400);
      return { error: 'callback target must be a loopback http(s) URL' };
    }
    callbacks.push({ url: target.url, secret: target.secret, duplicate: target.duplicate === true });
    return { ok: true, count: callbacks.length };
  });

  app.get('/v1/admin/callbacks-delivered', async () => deliveredCallbacks);

  app.post('/v1/admin/reset', async () => {
    core.reset();
    callbacks.length = 0;
    deliveredCallbacks.length = 0;
    core.setBehavior({ mode: 'accept', delayMs: 0, pollsUntilDone: 2, resultTtlMs: 60_000, billedSecondsOverride: null, staleRunningOnce: false });
    return { ok: true };
  });

  app.post('/v1/admin/jobs', async (req) => {
    const body = (req.body ?? {}) as { request: SubmitRequest; pollsUntilDone?: number; resultTtlMs?: number; mode?: MockBehavior['mode'] };
    const job = core.seedAccepted(body.request, {
      ...(typeof body.pollsUntilDone === 'number' ? { pollsUntilDone: body.pollsUntilDone } : {}),
      ...(typeof body.resultTtlMs === 'number' ? { resultTtlMs: body.resultTtlMs } : {}),
      ...(body.mode === 'generation_failed' ? { mode: 'generation_failed' } : {}),
    });
    return { request_id: job.requestId, state: job.state };
  });

  app.get('/v1/admin/jobs', async () => core.jobsSnapshot().map((job) => ({
    request_id: job.requestId,
    state: job.state,
    poll_count: job.pollCount,
    created_at: job.createdAt,
    billed_seconds: job.billedSeconds ?? null,
  })));

  app.get('/v1/admin/usage/:requestId', async (req, reply) => {
    const { requestId } = req.params as { requestId: string };
    const usage = core.usage(requestId);
    if (!usage) {
      reply.code(404);
      return { error: 'unknown request_id' };
    }
    return usage;
  });

  app.get('/v1/admin/calls', async () => core.log());

  const handleImageSubmit = async (req: { body: unknown }, reply: { code(n: number): { send(b: unknown): unknown } }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const request: SubmitRequest = {
      kind: 'image',
      model: typeof body.model === 'string' ? body.model : 'mock-image',
      prompt: typeof body.prompt === 'string' ? body.prompt : '',
      ...(typeof body.operation === 'string' ? { operation: body.operation } : {}),
      ...(typeof body.negative_prompt === 'string' ? { negativePrompt: body.negative_prompt } : {}),
      ...(body.params !== null && typeof body.params === 'object' && !Array.isArray(body.params) ? { params: body.params as Record<string, unknown> } : {}),
      ...(Array.isArray(body.references) ? { references: body.references.filter((item): item is string => typeof item === 'string') } : {}),
      ...(typeof body.candidate_index === 'number' ? { candidateIndex: body.candidate_index } : {}),
    };
    const delay = core.currentBehavior().delayMs;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const result = core.submit(request);
    reply.code(result.status).send(result.body);
    return reply;
  };
  app.post('/v1/images/generations', handleImageSubmit as never);
  app.post('/v1/videos/generations', async (req, reply) => {
    const raw = (req.body ?? {}) as SubmitRequest & { image?: unknown };
    const { image: imageRef, ...rest } = raw;
    const body: SubmitRequest = {
      ...rest,
      ...(typeof raw.firstFrameUrl !== 'string' && typeof imageRef === 'string' && imageRef.length > 0 ? { firstFrameUrl: imageRef } : {}),
    };
    const delay = core.currentBehavior().delayMs;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const result = core.submit(body);
    reply.code(result.status).send(result.body);
    const requestId = (result.body as { request_id?: string }).request_id;
    if (result.status === 202 && requestId) notifyIfCallback(requestId, 'queued');
    return reply;
  });

  const handlePoll = async (req: { params: unknown }, reply: { code(n: number): { send(b: unknown): unknown } }) => {
    const { requestId } = req.params as { requestId: string };
    const result = core.poll(requestId);
    reply.code(result.status).send(result.body);
    const status = (result.body as { status?: string }).status;
    if (status === 'done') notifyIfCallback(requestId, 'done');
    if (status === 'failed') notifyIfCallback(requestId, 'failed');
    return reply;
  };
  app.get('/v1/videos/:requestId', handlePoll as never);
  app.get('/v1/images/:requestId', handlePoll as never);

  // Seedance / Volcengine Ark task protocol (P3-05).
  app.post('/api/v3/contents/generations/tasks', async (req, reply) => {
    const body = (req.body ?? {}) as { model?: unknown; content?: unknown; duration?: unknown };
    const content = Array.isArray(body.content) ? body.content : [];
    const textPart = content.find((part) => part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') as { text?: unknown } | undefined;
    const prompt = textPart && typeof textPart.text === 'string' ? textPart.text : '';
    const model = typeof body.model === 'string' ? body.model : 'doubao-seedance-1-0-pro';
    const first = content.find((part) => part && typeof part === 'object' && (part as { role?: unknown }).role === 'first_frame') as
      { image_url?: { url?: unknown } } | undefined;
    const firstFrameUrl = typeof first?.image_url?.url === 'string' ? first.image_url.url : undefined;
    const delay = core.currentBehavior().delayMs;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const result = core.submitArk({
      kind: 'ark', model, prompt,
      ...(typeof body.duration === 'number' ? { durationSeconds: body.duration } : {}),
      ...(firstFrameUrl === undefined ? {} : { firstFrameUrl }),
    });
    reply.code(result.status).send(result.body);
    return reply;
  });
  app.get('/api/v3/contents/generations/tasks/:taskId', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const result = core.pollArk(taskId);
    reply.code(result.status).send(result.body);
    return reply;
  });
  app.delete('/api/v3/contents/generations/tasks/:taskId', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const result = core.cancelArk(taskId);
    reply.code(result.status).send(result.body);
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
