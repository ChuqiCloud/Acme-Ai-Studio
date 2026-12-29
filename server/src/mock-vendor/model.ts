import { randomUUID, createHash } from 'node:crypto';

export type SubmitMode = 'accept' | 'rate_limited' | 'reject' | 'timeout' | 'lost_acceptance' | 'generation_failed';
export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'expired';

export interface SubmitRequest {
  model: string;
  prompt: string;
  /** P3-04: image requests carry kind 'image'; P3-05: Seedance/Ark tasks carry kind 'ark'. */
  kind?: 'image' | 'ark';
  operation?: string;
  negativePrompt?: string;
  params?: Record<string, unknown>;
  references?: string[];
  candidateIndex?: number;
  durationSeconds?: number;
  firstFrameUrl?: string;
  output?: Record<string, unknown>;
}

export interface MockBehavior {
  /** How the next submit call behaves. Defaults to 'accept'. */
  mode: SubmitMode;
  /** Artificial submit latency used to trigger client-side timeouts. */
  delayMs: number;
  /** Number of pending polls before the job completes. */
  pollsUntilDone: number;
  /** Lifetime of the signed result URL. */
  resultTtlMs: number;
  /** Scripted provider-side billed seconds; null means bill the requested duration. */
  billedSecondsOverride: number | null;
  /** After 'done', serve one stale 'running' response to simulate out-of-order state reads. */
  staleRunningOnce: boolean;
}

export interface MockJob {
  requestId: string;
  state: JobState;
  createdAt: number;
  completedAt?: number;
  expiresAt?: number;
  mediaToken?: string;
  cancelledAt?: number;
  errorCode?: string;
  billedSeconds?: number;
  request: SubmitRequest;
  pollCount: number;
  /** Set when the job was accepted but generation must fail before producing media. */
  failOnComplete: boolean;
  /** Set when the job already served one stale 'running' poll after 'done'. */
  staleServed: boolean;
}

interface QueuedEntry {
  behavior: MockBehavior;
  request: SubmitRequest;
  remainingPolls: number;
}

export interface MockVendorOptions {
  now?: () => number;
  defaults?: Partial<MockBehavior>;
  publicBaseUrl?: string;
}

export const DEFAULT_BEHAVIOR: MockBehavior = {
  mode: 'accept',
  delayMs: 0,
  pollsUntilDone: 2,
  resultTtlMs: 60_000,
  billedSecondsOverride: null,
  staleRunningOnce: false,
};

export class MockVendorCore {
  readonly now: () => number;
  private defaults: MockBehavior;
  private queue = new Map<string, QueuedEntry>();
  private jobs = new Map<string, MockJob>();
  private callLog: Array<{ at: number; op: string; id?: string; outcome: string }> = [];
  publicBaseUrl: string;

  constructor(options: MockVendorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.defaults = { ...DEFAULT_BEHAVIOR, ...options.defaults };
    this.publicBaseUrl = options.publicBaseUrl ?? 'http://127.0.0.1:0';
  }

  setBehavior(patch: Partial<MockBehavior>): void {
    this.defaults = { ...this.defaults, ...patch };
  }

  currentBehavior(): MockBehavior {
    return { ...this.defaults };
  }

  reset(): void {
    this.queue.clear();
    this.jobs.clear();
    this.callLog.length = 0;
  }

  log(): ReadonlyArray<{ at: number; op: string; id?: string; outcome: string }> {
    return this.callLog;
  }

  private record(op: string, outcome: string, id?: string): void {
    this.callLog.push({ at: this.now(), op, ...(id ? { id } : {}), outcome });
  }

  /** Create a job already accepted upstream, used for the "response lost after acceptance" branch. */
  seedAccepted(request: SubmitRequest, overrides: Partial<MockBehavior> = {}): MockJob {
    const { mode: _ignoredMode, ...rest } = { ...this.defaults, ...overrides };
    const behavior: MockBehavior = { ...rest, mode: 'accept' };
    const job: MockJob = {
      requestId: 'req_' + randomUUID(),
      state: 'running',
      createdAt: this.now(),
      request,
      pollCount: 0,
      failOnComplete: false,
      staleServed: false,
    };
    this.jobs.set(job.requestId, job);
    this.schedule(job, behavior, overrides.mode === 'generation_failed');
    return job;
  }

  private schedule(job: MockJob, behavior: MockBehavior, failOnComplete: boolean): void {
    job.failOnComplete = failOnComplete;
    if (behavior.pollsUntilDone <= 0) {
      this.finish(job, behavior);
    } else {
      this.queue.set(job.requestId, { behavior, request: job.request, remainingPolls: behavior.pollsUntilDone });
    }
  }

  private finish(job: MockJob, behavior: MockBehavior): 'done' | 'failed' {
    const at = this.now();
    if (job.failOnComplete) {
      job.state = 'failed';
      job.errorCode = 'GENERATION_FAILED';
      job.completedAt = at;
      job.billedSeconds = behavior.billedSecondsOverride ?? 0;
      this.record('finish', 'failed', job.requestId);
      return 'failed';
    }
    job.state = 'done';
    job.completedAt = at;
    job.expiresAt = at + behavior.resultTtlMs;
    job.mediaToken = createHash('sha256').update('media:' + job.requestId).digest('hex').slice(0, 24);
    job.billedSeconds = behavior.billedSecondsOverride ?? job.request.durationSeconds ?? 5;
    this.record('finish', 'done', job.requestId);
    return 'done';
  }

  private payloadFor(job: MockJob): Buffer {
    const prefix = job.request.kind === 'image' ? 'PNG:' : job.request.kind === 'ark' ? 'MP4:' : 'MEDIA:';
    return Buffer.from(prefix + job.requestId);
  }

  private doneBody(job: MockJob): Record<string, unknown> {
    const payload = this.payloadFor(job);
    return {
      request_id: job.requestId,
      status: 'done',
      result: {
        media_url: this.publicBaseUrl + '/media/' + job.mediaToken,
        expires_at: new Date(job.expiresAt ?? 0).toISOString(),
        checksum: createHash('sha256').update(payload).digest('hex'),
        bytes: payload.length,
        content_type: job.request.kind === 'image' ? 'image/png' : 'video/mp4',
      },
      usage: this.usage(job.requestId),
    };
  }

  submit(request: SubmitRequest): { status: number; body: unknown } {
    const behavior = { ...this.defaults };
    if (!request || typeof request.prompt !== 'string' || request.prompt.length === 0 || typeof request.model !== 'string') {
      this.record('submit', 'rejected');
      return { status: 400, body: { error: { code: 'INVALID_INPUT', message: 'model and prompt are required' } } };
    }
    switch (behavior.mode) {
      case 'rate_limited':
        this.record('submit', 'rate_limited');
        return { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'too many requests', retry_after_ms: 1000 } } };
      case 'reject':
        this.record('submit', 'rejected');
        return { status: 422, body: { error: { code: 'CONTENT_REJECTED', message: 'request rejected by policy' } } };
      case 'timeout':
        this.record('submit', 'timeout');
        return { status: 504, body: { error: { code: 'GATEWAY_TIMEOUT', message: 'upstream did not respond' } } };
      case 'lost_acceptance':
        // Upstream accepts the job, but the caller only observes a gateway timeout.
        this.seedAccepted(request);
        this.record('submit', 'accepted_response_lost');
        return { status: 504, body: { error: { code: 'GATEWAY_TIMEOUT', message: 'upstream did not respond' } } };
      case 'generation_failed': {
        const job: MockJob = {
          requestId: 'req_' + randomUUID(),
          state: 'queued',
          createdAt: this.now(),
          request,
          pollCount: 0,
          failOnComplete: false,
          staleServed: false,
        };
        this.jobs.set(job.requestId, job);
        this.schedule(job, behavior, true);
        this.record('submit', 'accepted', job.requestId);
        return { status: 202, body: { request_id: job.requestId, status: 'queued' } };
      }
      case 'accept':
      default: {
        const job: MockJob = {
          requestId: 'req_' + randomUUID(),
          state: 'queued',
          createdAt: this.now(),
          request,
          pollCount: 0,
          failOnComplete: false,
          staleServed: false,
        };
        this.jobs.set(job.requestId, job);
        this.schedule(job, behavior, false);
        this.record('submit', 'accepted', job.requestId);
        return { status: 202, body: { request_id: job.requestId, status: 'queued' } };
      }
    }
  }

  poll(requestId: string): { status: number; body: unknown } {
    const job = this.jobs.get(requestId);
    if (!job) {
      this.record('poll', 'not_found', requestId);
      return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'unknown request_id' } } };
    }
    job.pollCount += 1;
    const behavior = { ...this.defaults };
    if (job.state === 'expired') {
      this.record('poll', 'expired', requestId);
      return { status: 410, body: { error: { code: 'RESULT_EXPIRED', message: 'result URL expired' }, request_id: requestId, status: 'expired' } };
    }
    if (job.state === 'cancelled') {
      this.record('poll', 'cancelled', requestId);
      return { status: 200, body: { request_id: requestId, status: 'cancelled' } };
    }
    if (job.state === 'failed') {
      this.record('poll', 'failed', requestId);
      return {
        status: 200,
        body: { request_id: requestId, status: 'failed', error: { code: job.errorCode ?? 'GENERATION_FAILED', message: 'generation failed after acceptance' }, usage: this.usage(requestId) },
      };
    }
    if (job.state === 'done') {
      if ((job.expiresAt ?? 0) <= this.now()) {
        job.state = 'expired';
        this.record('poll', 'expired', requestId);
        return { status: 410, body: { error: { code: 'RESULT_EXPIRED', message: 'result URL expired' }, request_id: requestId, status: 'expired' } };
      }
      if (behavior.staleRunningOnce && !job.staleServed) {
        // Simulate an out-of-order/stale read: one 'running' after the job already completed.
        job.staleServed = true;
        this.record('poll', 'stale_running', requestId);
        return { status: 200, body: { request_id: requestId, status: 'running' } };
      }
      this.record('poll', 'done', requestId);
      return { status: 200, body: this.doneBody(job) };
    }
    const queued = this.queue.get(requestId);
    if (queued) {
      queued.remainingPolls -= 1;
      if (queued.remainingPolls <= 0) {
        this.queue.delete(requestId);
        const outcome = this.finish(job, queued.behavior);
        if (outcome === 'failed') {
          this.record('poll', 'failed', requestId);
          return {
            status: 200,
            body: { request_id: requestId, status: 'failed', error: { code: job.errorCode ?? 'GENERATION_FAILED', message: 'generation failed after acceptance' }, usage: this.usage(requestId) },
          };
        }
        this.record('poll', 'done', requestId);
        return { status: 200, body: this.doneBody(job) };
      }
    }
    this.record('poll', 'running', requestId);
    return { status: 200, body: { request_id: requestId, status: 'running' } };
  }

  /** Seedance / Ark: POST /api/v3/contents/generations/tasks -> { id }. */
  submitArk(request: SubmitRequest): { status: number; body: unknown } {
    const behavior = { ...this.defaults };
    if (!request || typeof request.prompt !== 'string' || request.prompt.length === 0 || typeof request.model !== 'string') {
      this.record('submit', 'rejected');
      return { status: 400, body: { error: { code: 'INVALID_INPUT', message: 'model and prompt are required' } } };
    }
    if (behavior.mode === 'rate_limited') {
      this.record('submit', 'rate_limited');
      return { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'too many requests', retry_after_ms: 1000 } } };
    }
    if (behavior.mode === 'reject') {
      this.record('submit', 'rejected');
      return { status: 422, body: { error: { code: 'CONTENT_REJECTED', message: 'request rejected by policy' } } };
    }
    if (behavior.mode === 'timeout' || behavior.mode === 'lost_acceptance') {
      this.record('submit', behavior.mode === 'timeout' ? 'timeout' : 'accepted_response_lost');
      return { status: 504, body: { error: { code: 'GATEWAY_TIMEOUT', message: 'upstream did not respond' } } };
    }
    const job: MockJob = {
      requestId: 'ark_' + randomUUID(),
      state: 'queued',
      createdAt: this.now(),
      request: { ...request, kind: 'ark' },
      pollCount: 0,
      failOnComplete: false,
      staleServed: false,
    };
    this.jobs.set(job.requestId, job);
    this.schedule(job, behavior, behavior.mode === 'generation_failed');
    this.record('submit', 'accepted', job.requestId);
    return { status: 201, body: { id: job.requestId, status: 'queued' } };
  }

  /** Seedance / Ark poll: GET /api/v3/contents/generations/tasks/{id}. */
  pollArk(taskId: string): { status: number; body: unknown } {
    const job = this.jobs.get(taskId);
    if (!job) {
      this.record('poll', 'not_found', taskId);
      return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'unknown task id' } } };
    }
    job.pollCount += 1;
    if (job.state === 'expired' || (job.state === 'done' && (job.expiresAt ?? 0) <= this.now())) {
      job.state = 'expired';
      this.record('poll', 'expired', taskId);
      return { status: 410, body: { error: { code: 'RESULT_EXPIRED', message: 'result URL expired' }, id: taskId, status: 'expired' } };
    }
    if (job.state === 'cancelled') {
      this.record('poll', 'cancelled', taskId);
      return { status: 200, body: { id: taskId, status: 'cancelled' } };
    }
    if (job.state === 'failed') {
      this.record('poll', 'failed', taskId);
      return { status: 200, body: { id: taskId, status: 'failed', error: { code: job.errorCode ?? 'GENERATION_FAILED', message: 'generation failed after acceptance' }, usage: this.usage(taskId) } };
    }
    if (job.state === 'done') {
      this.record('poll', 'done', taskId);
      return {
        status: 200,
        body: {
          id: taskId,
          status: 'succeeded',
          content: { video_url: this.publicBaseUrl + '/media/' + job.mediaToken },
          usage: this.usage(taskId),
        },
      };
    }
    const queued = this.queue.get(taskId);
    if (queued) {
      queued.remainingPolls -= 1;
      if (queued.remainingPolls <= 0) {
        this.queue.delete(taskId);
        const outcome = this.finish(job, queued.behavior);
        if (outcome === 'failed') {
          this.record('poll', 'failed', taskId);
          return { status: 200, body: { id: taskId, status: 'failed', error: { code: job.errorCode ?? 'GENERATION_FAILED', message: 'generation failed after acceptance' }, usage: this.usage(taskId) } };
        }
        this.record('poll', 'done', taskId);
        return { status: 200, body: { id: taskId, status: 'succeeded', content: { video_url: this.publicBaseUrl + '/media/' + job.mediaToken }, usage: this.usage(taskId) } };
      }
    }
    this.record('poll', 'running', taskId);
    return { status: 200, body: { id: taskId, status: job.pollCount <= 1 ? 'queued' : 'running' } };
  }

  /** Seedance / Ark cancel: only a task that is still queued (never polled) can be cancelled. */
  cancelArk(taskId: string): { status: number; body: unknown } {
    const job = this.jobs.get(taskId);
    if (!job) return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'unknown task id' } } };
    if (job.state !== 'queued' || job.pollCount > 0) {
      this.record('cancel', 'not_cancellable', taskId);
      return { status: 409, body: { error: { code: 'NOT_CANCELLABLE', message: 'only queued tasks can be cancelled' } } };
    }
    this.queue.delete(taskId);
    job.state = 'cancelled';
    job.cancelledAt = this.now();
    this.record('cancel', 'cancelled', taskId);
    return { status: 200, body: { id: taskId, status: 'cancelled' } };
  }

  cancel(requestId: string): { status: number; body: unknown } {
    const job = this.jobs.get(requestId);
    if (!job) return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'unknown request_id' } } };
    if (job.state !== 'queued' && job.state !== 'running') {
      this.record('cancel', 'not_cancellable', requestId);
      return { status: 409, body: { error: { code: 'NOT_CANCELLABLE', message: 'job already finished' } } };
    }
    this.queue.delete(requestId);
    job.state = 'cancelled';
    job.cancelledAt = this.now();
    this.record('cancel', 'cancelled', requestId);
    return { status: 200, body: { request_id: requestId, status: 'cancelled' } };
  }

  fetchMedia(token: string): { status: number; body: Buffer | string; headers?: Record<string, string> } {
    const job = [...this.jobs.values()].find((item) => item.mediaToken === token);
    if (!job || !job.mediaToken) return { status: 404, body: 'not found' };
    if (job.state === 'expired' || (job.expiresAt ?? 0) <= this.now()) {
      job.state = 'expired';
      this.record('media', 'expired', job.requestId);
      return { status: 410, body: 'result expired' };
    }
    this.record('media', 'served', job.requestId);
    const payload = this.payloadFor(job);
    return {
      status: 200,
      body: payload,
      headers: {
        'content-type': job.request.kind === 'image' ? 'image/png' : 'application/octet-stream',
        'content-length': String(payload.length),
      },
    };
  }

  jobsSnapshot(): MockJob[] {
    return [...this.jobs.values()];
  }

  /** Scripted billing record: billed_seconds differs from requested when billedSecondsOverride is set. */
  usage(requestId: string): { request_id: string; requested_seconds: number; billed_seconds: number } | null {
    const job = this.jobs.get(requestId);
    if (!job) return null;
    const requested = job.request.durationSeconds ?? 5;
    return { request_id: requestId, requested_seconds: requested, billed_seconds: job.billedSeconds ?? requested };
  }
}
