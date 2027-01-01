import type { Database } from './db/database.js';
import type { MediaStore } from './media/store.js';
import type { WorkerConfig } from './config.js';
import { createHash, randomUUID } from 'node:crypto';
import { JobWorker, type AdapterJobContext, type CollectOutcome, type PollOutcome, type SubmitOutcome, type VendorAdapter } from './domain/worker.js';
import { registerWorkerWakeHandler } from './domain/jobs.js';
import { createHttpVendorAdapter } from './mock-vendor/adapter.js';
import { createVideoAdapter } from './adapters/video.js';
import { createOpenAIImageAdapter } from './adapters/image.js';
import type { SecretBox } from './secrets.js';

/**
 * Runtime wiring for the P1-08 worker. The domain worker is deliberately passive: something has to
 * call `tick()` for a job to move and, through it, for a batch node to be settled. Without this
 * loop a confirmed batch would sit in `running` forever on a real instance.
 *
 * The loop runs the lease recovery once at start (so nodes stranded by a previous process are
 * repaired) and then drains the queue on a timer. Every failure is logged and swallowed: the loop
 * is infrastructure, and one bad job must never take the process down.
 */

export interface WorkerLoopOptions {
  database: Database;
  mediaStore: MediaStore;
  config: WorkerConfig;
  /** Injected in tests; defaults to the HTTP adapter pointed at config.vendorBaseUrl. */
  adapter?: VendorAdapter;
  /** When present, channel-bound jobs route through the P3-05 video adapters with the HTTP adapter as fallback. */
  secretBox?: SecretBox;
  log?: (level: 'info' | 'warn' | 'error', message: string, details?: Record<string, unknown>) => void;
}

export interface WorkerLoop {
  readonly worker: JobWorker;
  /** Recovery + one immediate cycle, then the timer. Idempotent. */
  start(): Promise<{ recovered: number; unknownAcceptances: number; repairedBatchNodes: number }>;
  /** Runs one cycle by hand (used by tests and by a manual drain endpoint). */
  runOnce(): Promise<{ processed: number; outcomes: string[] }>;
  /** Wakes the loop immediately (used after enqueue / generation-status polling). */
  wake(): void;
  stop(): Promise<void>;
  readonly running: boolean;
}

/** Stores collected bytes under an immutable per-job key and returns the private reference. */
function mediaStoreSink(mediaStore: MediaStore) {
  return async (input: { jobId: string; remoteId: string; bytes: Uint8Array; checksum: string }): Promise<{ ref: string }> => {
    // One object per job: the checksum is part of the key so a re-collect of the same bytes is
    // idempotent and a different result can never overwrite a stored artifact.
    const key = 'jobs/' + input.jobId + '/' + input.checksum + '.bin';
    const existing = await mediaStore.get(key);
    if (existing === null) await mediaStore.put(key, input.bytes);
    return { ref: 'private://' + key };
  };
}

/**
 * P3-11 local skill executor: derive.local / analyze.local jobs never call a vendor. The worker
 * drives them through the same accepted -> done -> collect path, and the markdown result is
 * written into private storage so artifact_lineage can register it like any other output.
 */
function createLocalSkillAdapter(mediaStore: MediaStore): VendorAdapter {
  const bytesFor = (payload: Record<string, unknown>): Uint8Array => {
    const title = typeof payload.outputSlot === 'string' ? payload.outputSlot : 'local';
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
    const unit = typeof payload.unitIndex === 'number' ? payload.unitIndex : 0;
    return new TextEncoder().encode('# ' + title + '\n\n' + prompt + '\n\nunit: ' + String(unit) + '\n');
  };
  return {
    async submit(job): Promise<SubmitOutcome> {
      return { kind: 'accepted', remoteId: 'local-' + job.id };
    },
    async poll(): Promise<PollOutcome> {
      return { kind: 'done', downloadUrl: 'local://done' };
    },
    async collect(input, context?: AdapterJobContext): Promise<CollectOutcome> {
      const payload = context?.payload ?? {};
      const bytes = bytesFor(payload);
      const checksum = createHash('sha256').update(bytes).digest('hex');
      const key = 'jobs/' + input.jobId + '/' + checksum + '.bin';
      const existing = await mediaStore.get(key);
      if (existing === null) await mediaStore.put(key, bytes);
      return { kind: 'collected', artifact: { ref: 'private://' + key, checksum } };
    },
  };
}

/** Routes local skill jobs to the local executor and image/video jobs to the vendor adapter. */
function withLocalSkillAdapter(base: VendorAdapter, local: VendorAdapter): VendorAdapter {
  const isLocal = (job: { payload: Record<string, unknown> } | undefined, remoteId?: string): boolean =>
    job?.payload.kind === 'local' || (typeof remoteId === 'string' && remoteId.startsWith('local-'));
  return {
    submit(job) { return isLocal(job) ? local.submit(job) : base.submit(job); },
    poll(remoteId, context) { return isLocal(context, remoteId) ? local.poll(remoteId, context) : base.poll(remoteId, context); },
    collect(input, context) { return isLocal(context, input.remoteId) ? local.collect(input, context) : base.collect(input, context); },
    cancel(remoteId, context) {
      if (isLocal(context, remoteId)) return Promise.resolve({ kind: 'not_cancellable' as const, message: 'local jobs finish immediately' });
      return base.cancel === undefined ? Promise.resolve({ kind: 'not_cancellable' as const, message: 'this adapter cannot cancel' }) : base.cancel(remoteId, context);
    },
  };
}

export function createWorkerLoop(options: WorkerLoopOptions): WorkerLoop {
  const log = options.log ?? (() => undefined);
  const httpAdapter = createHttpVendorAdapter({
    baseUrl: options.config.vendorBaseUrl,
    timeoutMs: options.config.vendorTimeoutMs,
    store: mediaStoreSink(options.mediaStore),
  });
  const videoAdapter = options.secretBox === undefined
    ? httpAdapter
    : createVideoAdapter({
      mediaStore: options.mediaStore,
        database: options.database,
        secretBox: options.secretBox,
        timeoutMs: options.config.vendorTimeoutMs,
        store: mediaStoreSink(options.mediaStore),
        fallback: httpAdapter,
      });
  // Real OpenAI-compatible image channels (protocol openai_compatible) use the Bearer-authenticated
  // synchronous image adapter; video channels (xai_video / ark_video) use their video adapters;
  // mock_vendor channels keep the deterministic mock protocol for tests and local drills.
  const openaiImageAdapter = options.secretBox === undefined
    ? null
    : createOpenAIImageAdapter({
        database: options.database,
        secretBox: options.secretBox,
        mediaStore: options.mediaStore,
        timeoutMs: Math.max(options.config.vendorTimeoutMs, 150_000),
        store: mediaStoreSink(options.mediaStore),
      });
  const protocolCache = new Map<string, string | null>();
  const channelProtocolOf = async (channelId: string | null | undefined): Promise<string | null> => {
    if (!channelId) return null;
    if (protocolCache.has(channelId)) return protocolCache.get(channelId) ?? null;
    const rows = await options.database.query<{ protocol: string }>('SELECT protocol FROM provider_channel WHERE id = ?', [channelId]);
    const p = rows.rows[0]?.protocol ?? null;
    protocolCache.set(channelId, p);
    return p;
  };
  const isOpenAIImageJob = (job: { payload: Record<string, unknown>; kind?: string } | undefined): boolean => {
    if (!job) return false;
    if (job.kind === 'image.candidate') return true;
    const op = typeof job.payload.operation === 'string' ? job.payload.operation : '';
    return op.startsWith('image.') || job.payload.kind === 'image';
  };
  const routeByChannelProtocol = async (
    job: { channelId?: string | null | undefined; payload: Record<string, unknown>; kind?: string } | undefined,
    fallbackChannelId?: string | null | undefined,
  ): Promise<'openai_image' | 'base'> => {
    if (openaiImageAdapter === null || !isOpenAIImageJob(job)) return 'base';
    const proto = await channelProtocolOf(job?.channelId ?? fallbackChannelId);
    return proto === 'openai_compatible' || proto === 'deepseek' ? 'openai_image' : 'base';
  };
  const channelRoutedAdapter: VendorAdapter = {
    async submit(job) {
      return (await routeByChannelProtocol(job)) === 'openai_image'
        ? openaiImageAdapter!.submit(job)
        : videoAdapter.submit(job);
    },
    async poll(remoteId, context) {
      return (await routeByChannelProtocol(context, context?.channelId)) === 'openai_image'
        ? openaiImageAdapter!.poll(remoteId, context)
        : videoAdapter.poll(remoteId, context);
    },
    async collect(input, context) {
      return (await routeByChannelProtocol(context, context?.channelId)) === 'openai_image'
        ? openaiImageAdapter!.collect(input, context)
        : videoAdapter.collect(input, context);
    },
    async cancel(remoteId, context) {
      if ((await routeByChannelProtocol(context, context?.channelId)) === 'openai_image') {
        return { kind: 'not_cancellable' as const, message: 'synchronous image generation cannot be cancelled upstream' };
      }
      if (videoAdapter.cancel) return videoAdapter.cancel(remoteId, context);
      return { kind: 'not_cancellable' as const, message: 'this adapter cannot cancel' };
    },
  };
  void routeByChannelProtocol;
  const baseAdapter = channelRoutedAdapter;
  const adapter = options.adapter ?? withLocalSkillAdapter(baseAdapter, createLocalSkillAdapter(options.mediaStore));
  const worker = new JobWorker({
    database: options.database,
    workerId: 'worker-' + String(process.pid) + '-' + randomUUID().slice(0, 8),
    adapter,
    leaseMs: options.config.leaseMs,
    pollDelayMs: 0,
    mediaStore: options.mediaStore,
    onError: (context, error) => {
      log('error', 'worker step failed', { context, error: error instanceof Error ? error.message : String(error) });
    },
  });
  let timer: NodeJS.Timeout | null = null;
  let followupInFlight: Promise<unknown> | null = null;
  const submissionInFlights = new Set<Promise<unknown>>();

  // Follow-up lane (poll/collect due accepted & collecting jobs) is NEVER blocked by a slow
  // synchronous image submission: a finished image is polled, collected and settled to ready
  // within a couple of seconds even while other images are still generating.
  const runFollowups = async (maxSteps = Math.max(options.config.maxTicksPerCycle, 20)): Promise<{ processed: number; outcomes: string[] }> => {
    let processed = 0;
    const outcomes: string[] = [];
    for (let i = 0; i < maxSteps; i += 1) {
      const t = await worker.tick({ states: ['accepted', 'collecting'] });
      processed += t.processed;
      outcomes.push(...t.outcomes);
      if (t.processed === 0) break;
    }
    return { processed, outcomes };
  };

  let unregisterWakeRef: (() => void) | null = null;

  const runFollowupCycle = (maxSteps?: number): Promise<{ processed: number; outcomes: string[] }> => {
    if (followupInFlight) return followupInFlight as Promise<{ processed: number; outcomes: string[] }>;
    const p = runFollowups(maxSteps)
      .then((r) => {
        if (r.processed > 0) log('info', 'worker followup cycle', { processed: r.processed, outcomes: r.outcomes.slice(0, 8) });
        return r;
      })
      .catch((error: unknown) => {
        log('error', 'worker followup cycle failed', { error: error instanceof Error ? error.message : String(error) });
        return { processed: 0, outcomes: [] as string[] };
      })
      .finally(() => { if (followupInFlight === p) followupInFlight = null; });
    followupInFlight = p;
    return p;
  };

  const runSubmissionsAsync = (budget: number): Promise<void> => {
    const p = (async () => {
      try {
        for (let i = 0; i < budget; i += 1) {
          const t = await worker.tick({ states: ['queued'] });
          if (t.processed === 0) break;
        }
      } catch (error) {
        log('error', 'worker submission failed', { error: error instanceof Error ? error.message : String(error) });
      }
    })();
    submissionInFlights.add(p);
    void p.finally(() => { submissionInFlights.delete(p); });
    return p;
  };

  const runOnce = async () => {
    const drained = await worker.drainOutbox().catch(() => ({ delivered: 0, failed: 0 }));
    // Parallelize submissions (up to 3) + keep polling/collecting follow-ups running concurrently.
    const followPromise = runFollowupCycle(Math.max(options.config.maxTicksPerCycle, 20));
    const subBudget = Math.max(1, Math.min(options.config.maxTicksPerCycle || 20, 12));
    const lanes: Array<Promise<{ processed: number; outcomes: string[] }>> = [];
    const laneCount = Math.min(4, subBudget);
    const perLane = Math.ceil(subBudget / laneCount);
    for (let l = 0; l < laneCount; l += 1) {
      lanes.push(runSubmissionsAsync(perLane).then(() => runFollowupCycle(Math.max(options.config.maxTicksPerCycle, 20))));
    }
    const settled: Array<{ processed?: number; outcomes?: string[] }> = await Promise.all([followPromise, ...lanes]);
    const tail = await runFollowupCycle(Math.max(options.config.maxTicksPerCycle, 20));
    const totalProcessed = settled.reduce((acc: number, r) => acc + (r?.processed ?? 0), 0) + tail.processed;
    const allOutcomes = settled.flatMap((r) => ((r as { outcomes?: string[] })?.outcomes ?? []));
    const merged = [...allOutcomes, ...tail.outcomes];
    return { processed: totalProcessed, outcomes: drained.delivered > 0 ? ['outbox:' + String(drained.delivered), ...merged] : merged };
  };


  const start = async () => {
    if (timer !== null) return { recovered: 0, unknownAcceptances: 0, repairedBatchNodes: 0 };
    const recovery = await worker.recover();
    if (recovery.recovered > 0 || recovery.repairedBatchNodes > 0) log('info', 'worker recovery', { ...recovery });
    await runOnce().catch((error: unknown) => {
      log('error', 'worker cycle failed', { error: error instanceof Error ? error.message : String(error) });
    });
    const tickMs = Math.max(250, options.config.tickMs || 1000);
    timer = setInterval(() => {
      // Follow-up lane runs on every tick regardless of whether a slow submit is still running.
      void runFollowupCycle(Math.max(options.config.maxTicksPerCycle, 20));
      // Never start a new submission lane when all lanes are already busy.
      if (submissionInFlights.size < 4) {
        void runSubmissionsAsync(4 - submissionInFlights.size);
      }
    }, tickMs);
    timer.unref?.();
    const unregisterWake = registerWorkerWakeHandler(() => {
      void runFollowupCycle(Math.max(options.config.maxTicksPerCycle, 20));
      if (submissionInFlights.size < 4) void runSubmissionsAsync(4 - submissionInFlights.size);
    });
    unregisterWakeRef = unregisterWake;
    return recovery;
  };

  const stop = async () => {
    if (unregisterWakeRef) { unregisterWakeRef(); unregisterWakeRef = null; }
    if (timer !== null) { clearInterval(timer); timer = null; }
    if (followupInFlight !== null) await followupInFlight.catch(() => undefined);
    if (submissionInFlights.size > 0) await Promise.all([...submissionInFlights].map((p) => p.catch(() => undefined)));
  };

  const wake = (): void => {
    void runFollowupCycle(Math.max(options.config.maxTicksPerCycle, 20));
    if (submissionInFlights.size < 4) void runSubmissionsAsync(4 - submissionInFlights.size);
  };

  return {
    worker,
    start,
    runOnce,
    wake,
    stop,
    get running() { return timer !== null; },
  };
}
