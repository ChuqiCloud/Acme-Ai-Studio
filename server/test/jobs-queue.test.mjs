import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import {
  cancelJob,
  claimNextJob,
  cleanupJobs,
  enqueueJob,
  finishJob,
  getJobRecord,
  listJobs,
  markJobAccepted,
  markJobAcceptanceUnknown,
  markJobCollecting,
  markJobRejected,
  markJobRetryable,
  recoverExpiredLeases,
  renewLease,
  resolveUnknownJob,
  scheduleJobCollectRetry,
  scheduleJobPoll,
} from '../dist/domain/jobs.js';
import {
  ackOutbox,
  appendOutbox,
  claimOutboxBatch,
  drainOutbox,
  failOutbox,
  getOutboxMessage,
  listOutbox,
  pruneOutbox,
} from '../dist/domain/outbox.js';

/**
 * Shared P1-08 contract for the durable queue, leases, recovery and transactional outbox.
 * The same assertions run against SQLite (local) and PostgreSQL (CI).
 */
async function runJobsContract(db, label) {
  const t0 = new Date('2026-12-28T12:00:00.000Z');
  const at = (ms) => new Date(t0.getTime() + ms);
  const isCode = (code) => (e) => e instanceof DomainError && e.code === code;
  await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('pj1', '作业项目', 100)");
  await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('pj2', '另一个项目', 100)");

  // --- Validation ---
  await assert.rejects(() => enqueueJob(db, { projectId: 'pj1', kind: '', idempotencyKey: 'k', payload: {}, now: t0 }), isCode('VALIDATION_FAILED'));
  await assert.rejects(() => enqueueJob(db, { projectId: 'pj1', kind: 'k', idempotencyKey: '', payload: {}, now: t0 }), isCode('VALIDATION_FAILED'));
  await assert.rejects(() => enqueueJob(db, { projectId: 'pj1', kind: 'k', idempotencyKey: 'k', payload: [], now: t0 }), isCode('VALIDATION_FAILED'));
  await assert.rejects(() => enqueueJob(db, { projectId: 'nope', kind: 'k', idempotencyKey: 'k', payload: {}, now: t0 }), isCode('NOT_FOUND'));

  // --- Enqueue is atomic with its outbox wakeup row and idempotent per project + key + digest ---
  const first = await enqueueJob(db, {
    projectId: 'pj1', kind: 'video.generate', idempotencyKey: 'job-1',
    payload: { prompt: '海雾', n: 1 }, now: t0,
  });
  assert.equal(first.replayed, false);
  assert.equal(first.job.state, 'queued');
  assert.equal(first.job.attemptNo, 0);
  assert.equal(first.job.inputDigest.length, 64);
  assert.ok(first.outboxId);
  const outboxRow = await getOutboxMessage(db, first.outboxId);
  assert.equal(outboxRow.topic, 'job.enqueue');
  assert.equal(outboxRow.payload.jobId, first.job.id);

  // Same project + key + payload replays; canonical key order yields the same digest.
  const replay = await enqueueJob(db, {
    projectId: 'pj1', kind: 'video.generate', idempotencyKey: 'job-1',
    payload: { n: 1, prompt: '海雾' }, now: t0,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.job.id, first.job.id);
  assert.equal(replay.outboxId, first.outboxId);

  // Same key with a different payload conflicts; the same key in another project is independent.
  await assert.rejects(
    () => enqueueJob(db, { projectId: 'pj1', kind: 'video.generate', idempotencyKey: 'job-1', payload: { prompt: '不同' }, now: t0 }),
    isCode('CONFLICT'),
  );
  const otherProject = await enqueueJob(db, {
    projectId: 'pj2', kind: 'video.generate', idempotencyKey: 'job-1', payload: { prompt: '海雾', n: 1 }, now: at(500),
  });
  assert.equal(otherProject.replayed, false);
  assert.notEqual(otherProject.job.id, first.job.id);

  // --- Claiming takes a lease and creates one attempt; a second worker gets the next due job ---
  const claimA = await claimNextJob(db, { workerId: 'w-a', leaseMs: 10_000, now: at(1000) });
  assert.ok(claimA);
  assert.equal(claimA.job.id, first.job.id);
  assert.equal(claimA.job.state, 'submitting');
  assert.equal(claimA.job.attemptNo, 1);
  assert.ok(claimA.leaseToken);
  assert.equal(claimA.attempt?.attemptNo, 1);
  assert.equal(claimA.attempt?.state, 'started');
  assert.ok(claimA.job.leaseExpiresAt);
  const claimB = await claimNextJob(db, { workerId: 'w-b', leaseMs: 10_000, now: at(1000) });
  assert.equal(claimB?.job.id, otherProject.job.id);
  const exhausted = await claimNextJob(db, { workerId: 'w-c', leaseMs: 10_000, now: at(1000) });
  assert.equal(exhausted, null);

  // Lease renewal extends; wrong token / expired lease is a conflict.
  const before = await getJobRecord(db, first.job.id);
  const renewed = await renewLease(db, { jobId: first.job.id, leaseToken: claimA.leaseToken, leaseMs: 10_000, now: at(2000) });
  assert.ok(Date.parse(renewed.leaseExpiresAt) > Date.parse(before.leaseExpiresAt));
  await assert.rejects(() => renewLease(db, { jobId: first.job.id, leaseToken: 'wrong-token', leaseMs: 1000, now: at(2000) }), isCode('CONFLICT'));
  await assert.rejects(() => renewLease(db, { jobId: first.job.id, leaseToken: claimA.leaseToken, leaseMs: 1000, now: at(60_000) }), isCode('CONFLICT'));

  // --- Both workers died while submitting: leases expire and jobs park as acceptance_unknown ---
  const recovered = await recoverExpiredLeases(db, { now: at(60_000) });
  assert.equal(recovered.unknownAcceptances, 2);
  assert.deepEqual(recovered.recovered.map((r) => r.toState).sort(), ['acceptance_unknown', 'acceptance_unknown']);
  const parked = await getJobRecord(db, first.job.id);
  assert.equal(parked.state, 'acceptance_unknown');
  assert.equal(parked.leaseOwner, null);
  assert.equal(parked.remoteId, null);
  assert.equal(parked.errorCode, 'LEASE_EXPIRED');
  assert.equal(parked.attempts[0].state, 'unknown');
  // Fencing: the stale lease token can no longer record acceptance.
  await assert.rejects(
    () => markJobAccepted(db, { jobId: first.job.id, leaseToken: claimA.leaseToken, remoteId: 'req_late', now: at(60_001) }),
    isCode('CONFLICT'),
  );
  assert.equal((await getJobRecord(db, first.job.id)).state, 'acceptance_unknown');

  // Unknown acceptance is never resubmitted automatically.
  assert.equal(await claimNextJob(db, { workerId: 'w-d', leaseMs: 10_000, now: at(60_001) }), null);

  // --- Reconcile: adopt a remote handle -> accepted; park it while testing the other job ---
  const adopted = await resolveUnknownJob(db, { projectId: 'pj1', jobId: first.job.id, resolution: 'adopted', remoteId: 'req_001', note: 'found in vendor console', now: at(61_000) });
  assert.equal(adopted.state, 'accepted');
  assert.equal(adopted.remoteId, 'req_001');
  const adoptedAttempts = (await getJobRecord(db, first.job.id)).attempts;
  assert.equal(adoptedAttempts[0].state, 'accepted');
  assert.equal(adoptedAttempts[0].remoteId, 'req_001');
  await assert.rejects(() => resolveUnknownJob(db, { projectId: 'pj1', jobId: first.job.id, resolution: 'failed', now: at(61_001) }), isCode('CONFLICT'));
  await assert.rejects(() => resolveUnknownJob(db, { projectId: 'pj2', jobId: first.job.id, resolution: 'failed', now: at(61_001) }), isCode('NOT_FOUND'));

  const pollFirst = await claimNextJob(db, { workerId: 'w-poll', leaseMs: 4000, now: at(61_500) });
  assert.equal(pollFirst?.job.id, first.job.id);
  assert.equal(pollFirst?.attempt, null, 'polling does not create a new submission attempt');
  const parkedPoll = await scheduleJobPoll(db, { jobId: first.job.id, leaseToken: pollFirst.leaseToken, delayMs: 10_000_000, now: at(61_600) });
  assert.equal(parkedPoll.state, 'accepted');
  assert.equal(Date.parse(parkedPoll.nextRunAt), at(61_600).getTime() + 10_000_000);

  // pj2 job: vendor confirms it was never accepted -> explicitly requeued as a new attempt.
  const requeued = await resolveUnknownJob(db, { projectId: 'pj2', jobId: otherProject.job.id, resolution: 'not_accepted', note: 'vendor confirmed no job', now: at(71_000) });
  assert.equal(requeued.state, 'queued');
  const requeuedAttempts = (await getJobRecord(db, otherProject.job.id)).attempts;
  assert.equal(requeuedAttempts[0].state, 'failed');
  assert.equal(requeuedAttempts[0].errorCode, 'NOT_ACCEPTED');

  // --- Accepted -> poll -> retryable -> new attempt -> accepted -> collecting -> succeeded ---
  const second = await claimNextJob(db, { workerId: 'w-e', leaseMs: 10_000, now: at(72_000) });
  assert.equal(second?.job.id, otherProject.job.id);
  assert.equal(second?.job.attemptNo, 2, 'requeued job starts a new attempt');
  assert.equal(second?.attempt?.attemptNo, 2);
  // Retryable provider failure: back to queued with a delay, attempt closed as failed.
  const retryable = await markJobRetryable(db, { jobId: second.job.id, leaseToken: second.leaseToken, code: 'RATE_LIMITED', message: 'slow down', delayMs: 5000, now: at(72_100) });
  assert.equal(retryable.state, 'queued');
  assert.equal(retryable.attemptNo, 2);
  assert.equal((await getJobRecord(db, second.job.id)).attempts.find((a) => a.attemptNo === 2).state, 'failed');
  assert.equal(await claimNextJob(db, { workerId: 'w-e', leaseMs: 10_000, now: at(73_000) }), null, 'delayed retry is not claimable before next_run_at');
  const third = await claimNextJob(db, { workerId: 'w-e', leaseMs: 10_000, now: at(78_000) });
  assert.equal(third?.job.id, otherProject.job.id);
  assert.equal(third?.job.attemptNo, 3);
  const accepted = await markJobAccepted(db, { jobId: third.job.id, leaseToken: third.leaseToken, remoteId: 'req_B', pollDelayMs: 0, now: at(78_100) });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.remoteId, 'req_B');
  assert.equal(accepted.leaseOwner, null);
  // Poll still running: reschedules without changing state or creating attempts.
  const pollClaim = await claimNextJob(db, { workerId: 'w-f', leaseMs: 4000, now: at(78_200) });
  assert.equal(pollClaim?.job.id, otherProject.job.id);
  assert.equal(pollClaim?.attempt, null);
  const rescheduled = await scheduleJobPoll(db, { jobId: pollClaim.job.id, leaseToken: pollClaim.leaseToken, delayMs: 3000, now: at(78_300) });
  assert.equal(rescheduled.state, 'accepted');
  assert.equal(Date.parse(rescheduled.nextRunAt), at(78_300).getTime() + 3000);
  // Poll done -> collecting; the worker dies before collection completes.
  const pollClaim2 = await claimNextJob(db, { workerId: 'w-g', leaseMs: 4000, now: at(82_000) });
  assert.equal(pollClaim2?.job.id, otherProject.job.id);
  const collecting = await markJobCollecting(db, { jobId: pollClaim2.job.id, leaseToken: pollClaim2.leaseToken, now: at(82_100) });
  assert.equal(collecting.state, 'collecting');
  const collectClaim = await claimNextJob(db, { workerId: 'w-h', leaseMs: 3000, now: at(82_200) });
  assert.equal(collectClaim?.job.id, otherProject.job.id);
  // w-h dies holding the collecting lease; after expiry another worker resumes without a new attempt.
  const resumeRecovery = await recoverExpiredLeases(db, { now: at(90_000) });
  assert.equal(resumeRecovery.unknownAcceptances, 0, 'collecting lease expiry is not an unknown acceptance');
  assert.deepEqual(resumeRecovery.recovered.map((r) => r.toState), ['collecting']);
  const resumed = await claimNextJob(db, { workerId: 'w-i', leaseMs: 5000, now: at(90_100) });
  assert.equal(resumed?.job.id, otherProject.job.id);
  assert.equal(resumed?.job.attemptNo, 3, 'resuming collection keeps the same attempt');
  assert.equal(resumed?.job.remoteId, 'req_B');
  // Collect transient failure retries; then succeeds with a private ref and checksum.
  const collectRetry = await scheduleJobCollectRetry(db, { jobId: resumed.job.id, leaseToken: resumed.leaseToken, code: 'DOWNLOAD_FAILED', message: 'reset', delayMs: 1000, now: at(90_200) });
  assert.equal(collectRetry.state, 'collecting');
  const resumedAgain = await claimNextJob(db, { workerId: 'w-i', leaseMs: 5000, now: at(91_300) });
  assert.equal(resumedAgain?.job.id, otherProject.job.id);
  const succeeded = await finishJob(db, {
    jobId: resumedAgain.job.id, leaseToken: resumedAgain.leaseToken, terminalState: 'succeeded',
    resultRef: 'private://jobs/' + resumedAgain.job.id + '/out.bin', resultChecksum: 'a'.repeat(64), now: at(91_400),
  });
  assert.equal(succeeded.state, 'succeeded');
  assert.equal(succeeded.resultRef, 'private://jobs/' + resumedAgain.job.id + '/out.bin');
  assert.equal(succeeded.resultChecksum, 'a'.repeat(64));
  assert.ok(succeeded.completedAt);
  // A stale token cannot finish again.
  await assert.rejects(
    () => finishJob(db, { jobId: resumedAgain.job.id, leaseToken: resumedAgain.leaseToken, terminalState: 'failed', now: at(91_500) }),
    isCode('CONFLICT'),
  );
  // Succeeded requires a ref and checksum.
  await assert.rejects(
    () => finishJob(db, { jobId: succeeded.id, leaseToken: 'whatever', terminalState: 'succeeded', now: at(91_500) }),
    isCode('VALIDATION_FAILED'),
  );

  // --- Rejected is terminal; cancel only applies to queued jobs ---
  const rejectedJob = await enqueueJob(db, { projectId: 'pj1', kind: 'image.generate', idempotencyKey: 'job-rej', payload: { prompt: 'x' }, now: at(92_000) });
  const claimRej = await claimNextJob(db, { workerId: 'w-j', leaseMs: 5000, now: at(92_100) });
  assert.equal(claimRej?.job.id, rejectedJob.job.id);
  const rejected = await markJobRejected(db, { jobId: claimRej.job.id, leaseToken: claimRej.leaseToken, code: 'CONTENT_REJECTED', message: 'policy', now: at(92_200) });
  assert.equal(rejected.state, 'rejected');
  assert.ok(rejected.completedAt);
  assert.equal((await getJobRecord(db, rejected.id)).attempts[0].state, 'rejected');
  await assert.rejects(() => cancelJob(db, { projectId: 'pj1', jobId: rejected.id, now: at(92_300) }), isCode('CONFLICT'));

  const toCancel = await enqueueJob(db, { projectId: 'pj1', kind: 'video.generate', idempotencyKey: 'job-cancel', payload: { prompt: 'y' }, now: at(93_000) });
  const cancelled = await cancelJob(db, { projectId: 'pj1', jobId: toCancel.job.id, reason: 'user stopped', now: at(93_100) });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.errorCode, 'CANCELLED');
  assert.equal((await cancelJob(db, { projectId: 'pj1', jobId: toCancel.job.id, now: at(93_200) })).state, 'cancelled', 'cancel is idempotent');
  await assert.rejects(() => cancelJob(db, { projectId: 'pj2', jobId: toCancel.job.id, now: at(93_300) }), isCode('NOT_FOUND'));

  // --- Unknown via explicit adapter outcome; duplicate remote id guard; manual close ---
  const dupA = await enqueueJob(db, { projectId: 'pj1', kind: 'video.generate', idempotencyKey: 'dup-a', payload: { prompt: 'a' }, now: at(94_000) });
  const dupB = await enqueueJob(db, { projectId: 'pj1', kind: 'video.generate', idempotencyKey: 'dup-b', payload: { prompt: 'b' }, now: at(94_050) });
  const cA = await claimNextJob(db, { workerId: 'w-l', leaseMs: 5000, now: at(94_100) });
  assert.equal(cA?.job.id, dupA.job.id);
  const acceptedA = await markJobAccepted(db, { jobId: cA.job.id, leaseToken: cA.leaseToken, remoteId: 'req_shared', pollDelayMs: 60_000, now: at(94_200) });
  assert.equal(acceptedA.remoteId, 'req_shared');
  const cB = await claimNextJob(db, { workerId: 'w-l', leaseMs: 5000, now: at(94_300) });
  assert.equal(cB?.job.id, dupB.job.id);
  const unknownB = await markJobAcceptanceUnknown(db, { jobId: cB.job.id, leaseToken: cB.leaseToken, code: 'SUBMIT_UNKNOWN', message: 'gateway timeout', now: at(94_400) });
  assert.equal(unknownB.state, 'acceptance_unknown');
  // Cancelling an unknown acceptance is refused; it must be reconciled.
  await assert.rejects(() => cancelJob(db, { projectId: 'pj1', jobId: dupB.job.id, now: at(94_450) }), isCode('CONFLICT'));
  // Adopting a remote id already attached to another job of the same kind is a conflict.
  await assert.rejects(
    () => resolveUnknownJob(db, { projectId: 'pj1', jobId: dupB.job.id, resolution: 'adopted', remoteId: 'req_shared', now: at(94_500) }),
    isCode('CONFLICT'),
  );
  // Manual close parks it terminally as failed with MANUAL_CLOSED.
  const closed = await resolveUnknownJob(db, { projectId: 'pj1', jobId: dupB.job.id, resolution: 'failed', note: 'written off', now: at(94_600) });
  assert.equal(closed.state, 'failed');
  assert.equal(closed.errorCode, 'MANUAL_CLOSED');
  assert.ok(closed.completedAt);
  assert.equal(await claimNextJob(db, { workerId: 'w-k', leaseMs: 1000, now: at(94_700) }), null, 'parked, terminal and future-due jobs are not claimed');

  // --- List filtering and pagination ---
  const paged1 = await listJobs(db, { projectId: 'pj1', limit: 2 });
  assert.equal(paged1.jobs.length, 2);
  assert.ok(paged1.nextCursor);
  const paged2 = await listJobs(db, { projectId: 'pj1', limit: 50, after: paged1.nextCursor });
  assert.equal(paged2.jobs.length, 3);
  assert.equal(paged2.nextCursor, null);
  const allIds = new Set([...paged1.jobs, ...paged2.jobs].map((j) => j.id));
  assert.equal(allIds.size, 5);
  const onlyCancelled = await listJobs(db, { projectId: 'pj1', state: 'cancelled' });
  assert.deepEqual(onlyCancelled.jobs.map((j) => j.id), [toCancel.job.id]);
  await assert.rejects(() => listJobs(db, { projectId: 'pj1', state: 'bogus' }), isCode('VALIDATION_FAILED'));
  await assert.rejects(() => listJobs(db, { projectId: 'nope' }), isCode('NOT_FOUND'));

  // --- Outbox: claims, ack, failure retry with backoff, no duplicate delivery ---
  const probeAppend = await db.transaction((tx) => appendOutbox(tx, { topic: 'probe', payload: { k: 1 }, dedupeKey: 'probe-1', now: at(100_000) }));
  const deduped = await db.transaction((tx) => appendOutbox(tx, { topic: 'probe', payload: { k: 2 }, dedupeKey: 'probe-1', now: at(100_001) }));
  assert.equal(deduped.replayed, true);
  assert.equal(deduped.id, probeAppend.id);
  await db.transaction((tx) => appendOutbox(tx, { topic: 'flaky', payload: {}, now: at(100_000) }));
  const pending = await listOutbox(db, { pendingOnly: true, limit: 100 });
  assert.ok(pending.length >= 2);
  // Two workers claim disjoint batches concurrently.
  const [batch1, batch2] = await Promise.all([
    claimOutboxBatch(db, { workerId: 'o-a', limit: 2, leaseMs: 5000, maxAttempts: 3, now: at(100_100) }),
    claimOutboxBatch(db, { workerId: 'o-b', limit: 2, leaseMs: 5000, maxAttempts: 3, now: at(100_100) }),
  ]);
  assert.equal(batch1.length, 2);
  assert.equal(batch2.length, 2);
  const claimedIds = [...batch1, ...batch2].map((m) => m.id);
  assert.equal(new Set(claimedIds).size, 4, label + ': concurrent outbox claims are disjoint');
  // Ack requires the current claim owner.
  const target = batch1[0];
  await assert.rejects(() => ackOutbox(db, { id: target.id, workerId: 'not-owner', now: at(100_200) }), isCode('CONFLICT'));
  const acked = await ackOutbox(db, { id: target.id, workerId: 'o-a', now: at(100_200) });
  assert.ok(acked.dispatchedAt);
  // Fail schedules backoff and increments attempts.
  const secondOutbox = batch1[1];
  const failed = await failOutbox(db, { id: secondOutbox.id, workerId: 'o-a', error: 'boom', retryDelayMs: 2000, now: at(100_300) });
  assert.equal(failed.attempts, 1);
  assert.equal(Date.parse(failed.availableAt), at(100_300).getTime() + 2000);
  assert.equal(failed.claimedBy, null);
  // Not claimable before availableAt, claimable after.
  const early = await claimOutboxBatch(db, { workerId: 'o-c', limit: 50, leaseMs: 5000, maxAttempts: 3, now: at(100_400) });
  assert.ok(!early.some((m) => m.id === secondOutbox.id));
  const later = await claimOutboxBatch(db, { workerId: 'o-c', limit: 50, leaseMs: 5000, maxAttempts: 3, now: at(102_500) });
  assert.ok(later.some((m) => m.id === secondOutbox.id));

  // drainOutbox delivers each row once; a handler failure is retried with backoff.
  const seen = [];
  let failOnce = true;
  const drained = await drainOutbox(db, {
    workerId: 'drain-1', limit: 50, leaseMs: 5000, maxAttempts: 5, retryDelayMs: 500, now: at(200_000),
    handler: (message) => {
      if (message.topic === 'flaky' && failOnce) { failOnce = false; throw new Error('temporary'); }
      seen.push(message.id);
    },
  });
  assert.equal(drained.failed, 1);
  assert.ok(drained.delivered >= 1);
  const drained2 = await drainOutbox(db, {
    workerId: 'drain-2', limit: 50, leaseMs: 5000, maxAttempts: 5, retryDelayMs: 500, now: at(210_000),
    handler: (message) => { seen.push(message.id); },
  });
  assert.equal(drained2.failed, 0);
  assert.ok(drained2.delivered >= 1);
  assert.equal(new Set(seen).size, seen.length, label + ': a successfully handled outbox message is never delivered twice');

  // Exhausted attempts are skipped by claimOutboxBatch (maxAttempts).
  const poison = await db.transaction((tx) => appendOutbox(tx, { topic: 'poison', payload: {}, now: at(220_000) }));
  for (let i = 0; i < 3; i += 1) {
    const claimedPoison = await claimOutboxBatch(db, { workerId: 'o-p', limit: 50, leaseMs: 1000, maxAttempts: 10, now: at(221_000 + i * 5000) });
    assert.ok(claimedPoison.some((m) => m.id === poison.id));
    await failOutbox(db, { id: poison.id, workerId: 'o-p', error: 'still failing', retryDelayMs: 100, now: at(221_100 + i * 5000) });
  }
  const afterExhaustion = await claimOutboxBatch(db, { workerId: 'o-q', limit: 50, leaseMs: 1000, maxAttempts: 3, now: at(300_000) });
  assert.ok(!afterExhaustion.some((m) => m.id === poison.id));

  // --- Cleanup policy: terminal jobs past retention and dispatched outbox rows are pruned;
  // active jobs and undispatched outbox rows are kept. ---
  const farFuture = at(60 * 24 * 60 * 60 * 1000);
  const futureOutbox = await db.transaction((tx) => appendOutbox(tx, { topic: 'later', payload: {}, availableAt: new Date(farFuture.getTime() + 100_000), now: at(300_000) }));
  const cleanup = await cleanupJobs(db, { now: farFuture, retentionMs: 24 * 60 * 60 * 1000, outboxRetentionMs: 60 * 60 * 1000, limit: 500 });
  assert.equal(cleanup.jobsDeleted, 4, 'four terminal jobs are pruned');
  assert.ok(cleanup.outboxDeleted >= 3);
  const survivors = await db.query('SELECT id, state FROM job');
  const survivorStates = survivors.rows.map((r) => r.state);
  assert.deepEqual(survivorStates.sort(), ['accepted', 'accepted']);
  assert.ok(!survivorStates.includes('succeeded'));
  assert.ok(!survivorStates.includes('rejected'));
  assert.ok(!survivorStates.includes('cancelled'));
  const remainingOutbox = await listOutbox(db, { limit: 200 });
  assert.ok(remainingOutbox.some((m) => m.id === futureOutbox.id && m.dispatchedAt === null), 'undispatched outbox rows are kept');
  assert.ok(remainingOutbox.every((m) => m.dispatchedAt === null), 'all dispatched rows inside the window were pruned');
  assert.ok(remainingOutbox.some((m) => m.id === poison.id));
  // pruneOutbox only removes dispatched rows.
  const pruned = await pruneOutbox(db, { now: farFuture, retentionMs: 1000, limit: 100 });
  assert.equal(pruned, 0);
}

test('sqlite: P1-08 durable jobs, leases, recovery and outbox contract (local default driver)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-jobs-'));
  const db = createSqliteDatabase(join(dir, 'jobs.sqlite'));
  try {
    await db.migrate();
    await runJobsContract(db, 'sqlite');
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P1-08 durable jobs, leases, recovery and outbox contract (online / CI driver)', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_jobs_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runJobsContract(db, 'postgres');
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
