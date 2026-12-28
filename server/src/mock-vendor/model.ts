import { randomUUID, createHash } from 'node:crypto';

export type SubmitMode = 'accept' | 'rate_limited' | 'reject' | 'timeout' | 'lost_acceptance';
export type JobState = 'queued' | 'running' | 'done' | 'cancelled' | 'expired';

export interface SubmitRequest {
  model: string;
  prompt: string;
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
}

export interface MockJob {
  requestId: string;
  state: JobState;
  checkpoints: number;
  createdAt: number;
  completedAt?: number;
  expiresAt?: number;
  mediaToken?: string;
  cancelledAt?: number;
  request: SubmitRequest;
  pollCount: number;
}

export interface QueuedEntry {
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

  /** Create a job that is already accepted upstream, used for the "response lost after acceptance" branch. */
  seedAccepted(request: SubmitRequest, overrides: Partial<MockBehavior> = {}): MockJob {
    const behavior = { ...this.defaults, ...overrides, mode: 'accept' as const };
    const job: MockJob = {
      requestId: 'req_' + randomUUID(),
      state: 'running',
      checkpoints: 0,
      createdAt: this.now(),
      request,
      pollCount: 0,
    };
    this.jobs.set(job.requestId, job);
    this.queuedOrDone(job, behavior);
    return job;
  }

  private queuedOrDone(job: MockJob, behavior: MockBehavior): void {
    if (behavior.pollsUntilDone <= 0) {
      this.complete(job, behavior.resultTtlMs);
    } else {
      this.queue.set(job.requestId, { behavior, request: job.request, remainingPolls: behavior.pollsUntilDone });
    }
  }

  private complete(job: MockJob, resultTtlMs: number): void {
    const at = this.now();
    job.state = 'done';
    job.completedAt = at;
    job.expiresAt = at + resultTtlMs;
    job.mediaToken = createHash('sha256').update('media:' + job.requestId).digest('hex').slice(0, 24);
  }

  submit(request: SubmitRequest): { status: number; body: unknown } {
    const behavior = { ...this.defaults };
    if (!request || typeof request.prompt !== 'string' || request.prompt.length === 0 || typeof request.model !== 'string') {
      this.record('submit', 'rejected');
      return { status: 400, body: { error: { code: 'INVALID_INPUT', message: 'model and prompt are required' } } };
    }
    switch (behavior.mode) {
      case 'rate_limited': {
        this.record('submit', 'rate_limited');
        return {
          status: 429,
          body: { error: { code: 'RATE_LIMITED', message: 'too many requests', retry_after_ms: 1000 } },
        };
      }
      case 'reject': {
        this.record('submit', 'rejected');
        return { status: 422, body: { error: { code: 'CONTENT_REJECTED', message: 'request rejected by policy' } } };
      }
      case 'timeout': {
        this.record('submit', 'timeout');
        return { status: 504, body: { error: { code: 'GATEWAY_TIMEOUT', message: 'upstream did not respond' } } };
      }
      case 'lost_acceptance': {
        // Upstream accepts the job, but the caller only observes a gateway timeout.
        this.seedAccepted(request);
        this.record('submit', 'accepted_response_lost');
        return { status: 504, body: { error: { code: 'GATEWAY_TIMEOUT', message: 'upstream did not respond' } } };
      }
      case 'accept':
      default: {
        const job: MockJob = {
          requestId: 'req_' + randomUUID(),
          state: 'queued',
          checkpoints: 0,
          createdAt: this.now(),
          request,
          pollCount: 0,
        };
        this.jobs.set(job.requestId, job);
        this.queuedOrDone(job, behavior);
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
    if (job.state === 'cancelled') {
      this.record('poll', 'cancelled', requestId);
      return { status: 200, body: { request_id: requestId, status: 'cancelled' } };
    }
    if (job.state === 'done') {
      const expired = (job.expiresAt ?? 0) <= this.now();
      if (expired) {
        job.state = 'expired';
        this.record('poll', 'expired', requestId);
        return { status: 410, body: { error: { code: 'RESULT_EXPIRED', message: 'result URL expired' }, request_id: requestId, status: 'expired' } };
      }
      this.record('poll', 'done', requestId);
      return {
        status: 200,
        body: {
          request_id: requestId,
          status: 'done',
          result: {
            media_url: this.publicBaseUrl + '/media/' + job.mediaToken,
            expires_at: new Date(job.expiresAt ?? 0).toISOString(),
            checksum: createHash('sha256').update('MEDIA:' + job.requestId).digest('hex'),
            bytes: ('MEDIA:' + job.requestId).length,
          },
        },
      };
    }
    const queued = this.queue.get(requestId);
    if (queued) {
      queued.remainingPolls -= 1;
      if (queued.remainingPolls <= 0) {
        this.queue.delete(requestId);
        this.complete(job, queued.behavior.resultTtlMs);
        this.record('poll', 'done', requestId);
        return {
          status: 200,
          body: {
            request_id: requestId,
            status: 'done',
            result: {
              media_url: this.publicBaseUrl + '/media/' + job.mediaToken,
              expires_at: new Date(job.expiresAt ?? 0).toISOString(),
              checksum: createHash('sha256').update('MEDIA:' + requestId).digest('hex'),
              bytes: ('MEDIA:' + requestId).length,
            },
          },
        };
      }
    }
    this.record('poll', 'running', requestId);
    return { status: 200, body: { request_id: requestId, status: 'running' } };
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
    const payload = Buffer.from('MEDIA:' + job.requestId);
    return { status: 200, body: payload, headers: { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) } };
  }

  jobsSnapshot(): MockJob[] {
    return [...this.jobs.values()];
  }
}
