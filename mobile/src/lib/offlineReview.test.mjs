import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Phone offline review drafts (P4-04): idempotency keys are generated once per draft, exact
 * retries replay, version conflicts are never silently resubmitted and require an explicit
 * re-confirm that re-pins both versions, drafts survive storage round-trips (including
 * conflict status), the queue is per user, privacy mode hides notification details and
 * snapshots only restore for the matching project.
 */
const libDir = fileURLToPath(new URL('src/lib/', new URL('../../', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'mobile-offline-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const modules = ['review', 'privacy', 'offlineDrafts', 'draftSync', 'draftQueue', 'reviewSnapshot'];
for (const name of modules) {
  const source = readFileSync(join(libDir, name + '.ts'), 'utf8');
  const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  let code = transpiled.code;
  for (const dep of ['review', 'offlineDrafts', 'draftSync']) {
    code = code.replaceAll("'./" + dep + "'", "'./" + dep + ".mjs'").replaceAll('"./' + dep + '"', '"./' + dep + '.mjs"');
  }
  writeFileSync(join(dir, name + '.mjs'), code, 'utf8');
}
const load = (name) => import(pathToFileURL(join(dir, name + '.mjs')).href);
const drafts = await load('offlineDrafts');
const sync = await load('draftSync');
const queue = await load('draftQueue');
const privacy = await load('privacy');
const snapshot = await load('reviewSnapshot');

const NOW = Date.parse('2026-12-30T08:00:00.000Z');

function annotation(overrides = {}) {
  return drafts.makeAnnotationDraft({
    projectId: 'p1', shotId: 's1', candidateId: 'c1', candidateVersion: 1, latestCandidateVersion: 1,
    sourceFrame: 12, body: '把灯调暗', blocking: true, expectedAdoptionId: null, nowMs: NOW, random: () => 0.5,
    ...overrides,
  });
}

function decision(overrides = {}) {
  return drafts.makeDecisionDraft({
    projectId: 'p1', shotId: 's1', candidateId: 'c1', candidateVersion: 1, latestCandidateVersion: 1,
    decision: 'rejected', reason: '构图不对', expectedAdoptionId: null, nowMs: NOW, random: () => 0.5,
    ...overrides,
  });
}

test('P4-04 offline drafts: keys are unique, body carries pinned versions and idempotency key', () => {
  const a = annotation();
  const b = annotation({ id: 'explicit-key' });
  assert.match(a.id, /^dr-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+$/);
  assert.notEqual(a.id, b.id, 'each draft gets its own idempotency key');
  assert.equal(b.id, 'explicit-key');
  assert.equal(a.status, 'pending');
  assert.equal(a.createdAt, new Date(NOW).toISOString());
  assert.equal(a.body, '把灯调暗');
  const body = drafts.annotationDraftBody(a);
  assert.deepEqual(body, {
    scope: 'candidate', shotId: 's1', candidateId: 'c1', sourceFrame: 12, body: '把灯调暗', blocking: true,
    expectedAdoptionId: null, expectedCandidateVersion: 1, expectedLatestCandidateVersion: 1, clientAnnotationId: a.id,
  });
  const d = decision();
  assert.deepEqual(drafts.decisionDraftBody(d), {
    candidateId: 'c1', decision: 'rejected', reason: '构图不对', expectedAdoptionId: null,
    expectedCandidateVersion: 1, expectedLatestCandidateVersion: 1, clientDecisionId: d.id,
  });
});

test('P4-04 offline drafts: server outcomes classify by envelope code, never by message', () => {
  const conflict = drafts.classifySubmitError({
    status: 409, code: 'CONFLICT', message: 'changed',
    details: { code: 'REVIEW_VERSION_CHANGED', expectedLatestCandidateVersion: 1, currentLatestCandidateVersion: 2 },
  });
  assert.equal(conflict.kind, 'version-changed');
  assert.equal(conflict.conflict.currentLatestCandidateVersion, 2);
  assert.equal(conflict.conflict.expectedLatestCandidateVersion, 1);
  assert.equal(drafts.conflictSummary(conflict.conflict), '草稿写于 V1，最新已是 V2');
  const reused = drafts.classifySubmitError({ status: 409, code: 'CONFLICT', details: { code: 'REVIEW_IDEMPOTENCY_KEY_REUSED' } });
  assert.equal(reused.kind, 'key-reused');
  assert.equal(drafts.classifySubmitError({ status: 403, code: 'FORBIDDEN', details: { code: 'FORBIDDEN' } }).kind, 'not-permitted');
  assert.equal(drafts.classifySubmitError({ status: 404, code: 'NOT_FOUND' }).kind, 'not-permitted');
  assert.equal(drafts.classifySubmitError({ status: 400, code: 'VALIDATION_FAILED', details: { code: 'REVIEW_INVALID', field: 'body' } }).kind, 'invalid');
  assert.equal(drafts.classifySubmitError({ status: 401, code: 'UNAUTHORIZED' }).kind, 'unauthorized');
  assert.equal(drafts.isTransientSubmitError({ status: 0 }), true);
  assert.equal(drafts.isTransientSubmitError({ status: 503 }), true);
  assert.equal(drafts.isTransientSubmitError({ status: 429 }), true);
  assert.equal(drafts.isTransientSubmitError({ status: 409 }), false);
  assert.equal(drafts.isTransientSubmitError({ status: 401 }), false);
  // Applying a conflict keeps the draft and its key, marked conflict — never 'accepted'.
  const draft = annotation();
  const kept = drafts.applySubmitOutcome(draft, conflict);
  assert.equal(kept.status, 'conflict');
  assert.equal(kept.id, draft.id);
  assert.equal(kept.body, draft.body);
  assert.equal(drafts.applySubmitOutcome(draft, { kind: 'accepted', replayed: true }), null);
  const failed = drafts.applySubmitOutcome(draft, reused);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.conflict, null);
});

test('P4-04 offline drafts: re-confirm re-pins both version guards with the same key and text', () => {
  const draft = annotation({ id: 'k-1', latestCandidateVersion: 1, expectedAdoptionId: null });
  const conflicted = drafts.applySubmitOutcome(draft, {
    kind: 'version-changed',
    conflict: { code: 'REVIEW_VERSION_CHANGED', message: 'm', expectedLatestCandidateVersion: 1, currentLatestCandidateVersion: 2 },
  });
  const repinned = drafts.repinDraft(conflicted, { latestCandidateVersion: 2, adoptionId: 'ad-1' });
  assert.equal(repinned.id, 'k-1', 'the idempotency key survives the re-confirm');
  assert.equal(repinned.body, '把灯调暗');
  assert.equal(repinned.status, 'pending');
  assert.equal(repinned.conflict, null);
  assert.equal(repinned.latestCandidateVersion, 2);
  assert.equal(repinned.expectedAdoptionId, 'ad-1');
  const body = drafts.annotationDraftBody(repinned);
  assert.equal(body.expectedCandidateVersion, 1, 'the candidate version the draft anchors is kept');
  assert.equal(body.expectedLatestCandidateVersion, 2);
  assert.equal(body.clientAnnotationId, 'k-1');
});

test('P4-04 offline drafts: storage round-trip keeps pending and conflict drafts, drops corrupt entries', () => {
  const pending = annotation({ id: 'k-pending' });
  const conflicted = drafts.applySubmitOutcome(decision({ id: 'k-decision' }), {
    kind: 'version-changed',
    conflict: { code: 'REVIEW_VERSION_CHANGED', message: 'm', expectedAdoptionId: 'a1', currentAdoptionId: 'a2' },
  });
  const restored = drafts.decodeDrafts(drafts.encodeDrafts([pending, conflicted]));
  assert.equal(restored.length, 2);
  assert.deepEqual(restored[0], pending);
  assert.equal(restored[1].status, 'conflict');
  assert.equal(restored[1].conflict.currentAdoptionId, 'a2');
  assert.equal(restored[1].id, 'k-decision');
  assert.deepEqual(drafts.decodeDrafts(null), []);
  assert.deepEqual(drafts.decodeDrafts('not json'), []);
  assert.deepEqual(drafts.decodeDrafts(JSON.stringify({ version: 99, drafts: [pending] })), []);
  const badEntries = JSON.stringify({ version: 1, drafts: [pending, { ...pending, id: '' }, { ...pending, kind: 'annotation', body: ' ' }, { ...pending, kind: 'other' }] });
  assert.equal(drafts.decodeDrafts(badEntries).length, 1);
});

test('P4-04 offline drafts: per-shot filtering, upsert/remove and staleness checks', () => {
  const a = annotation({ id: 'k-a', nowMs: NOW });
  const b = annotation({ id: 'k-b', nowMs: NOW + 1000 });
  const other = annotation({ id: 'k-c', shotId: 's2' });
  const all = [a, b, other];
  assert.deepEqual(drafts.draftsForShot(all, 'p1', 's1').map((d) => d.id), ['k-b', 'k-a'], 'newest first');
  const upserted = drafts.upsertDraft(all, { ...a, body: '改过' });
  assert.equal(upserted.length, 3);
  assert.equal(upserted.find((d) => d.id === 'k-a').body, '改过');
  assert.equal(drafts.removeDraft(all, 'annotation', 'k-a').length, 2);
  assert.deepEqual(drafts.pendingDrafts([a, { ...b, status: 'conflict' }]).map((d) => d.id), ['k-a']);
  assert.equal(drafts.draftIsStale(a, 2, null), true, 'a newer candidate version makes the draft stale');
  assert.equal(drafts.draftIsStale(a, 1, 'a1'), true, 'a moved adoption pointer makes the draft stale');
  assert.equal(drafts.draftIsStale(a, 1, null), false);
  const state = { shots: [{ shotId: 's1', adoptionId: 'ad-9' }], candidates: [{ shotId: 's1', version: 1 }, { shotId: 's1', version: 3 }, { shotId: 's2', version: 9 }] };
  assert.equal(drafts.latestVersionOfShot(state, 's1'), 3);
  assert.equal(drafts.latestVersionOfShot(state, 'missing'), 0);
  assert.equal(drafts.adoptionIdOfShot(state, 's1'), 'ad-9');
  assert.equal(drafts.adoptionIdOfShot(state, 'missing'), null);
});

function reviewState(latest = 1, adoptionId = null, candidateId = 'c1') {
  const candidates = [];
  for (let v = 1; v <= latest; v += 1) {
    candidates.push({ candidateId: 'c' + v, shotId: 's1', version: v, adoptionId: null, adopted: v === latest, assignment: null, latestDecision: null, annotationCount: 0, blockingAnnotationCount: 0, needsRecheck: false });
  }
  return {
    projectId: 'p1',
    shots: [{ shotId: 's1', shotNo: 1, title: '镜', assignment: null, assignments: [], latestDecision: null, decisions: [], annotationCount: 0, blockingAnnotationCount: 0, adoptionId, adoptedCandidateId: adoptionId === null ? null : candidateId, adoptedCandidateVersion: latest, needsRecheck: false }],
    candidates, annotations: [], decisions: [],
    counts: { assignments: 0, annotations: 0, blockingAnnotations: 0, decisions: 0, needsRecheck: 0 },
  };
}

function fakeApi(handlers) {
  const calls = { annotate: [], decide: [], reviewState: [] };
  return {
    calls,
    async reviewState(projectId) { calls.reviewState.push(projectId); return handlers.reviewState(projectId); },
    async annotate(projectId, input) { calls.annotate.push({ projectId, input }); return handlers.annotate(projectId, input); },
    async decide(projectId, shotId, input) { calls.decide.push({ projectId, shotId, input }); return handlers.decide(projectId, shotId, input); },
  };
}

test('P4-04 draft sync: pending drafts submit with pinned guards, stale ones turn into conflicts without any POST', async () => {
  const api = fakeApi({
    reviewState: async () => reviewState(2, null),
    annotate: async () => { throw new Error('must not be called for a stale draft'); },
    decide: async () => { throw new Error('must not be called'); },
  });
  const stale = annotation({ id: 'k-stale', latestCandidateVersion: 1 });
  const summary = await sync.syncDrafts([stale], api);
  assert.equal(api.calls.annotate.length, 0, 'a locally stale draft is never submitted');
  assert.equal(summary.conflicts, 1);
  assert.equal(summary.drafts[0].status, 'conflict');
  assert.equal(summary.drafts[0].conflict.currentLatestCandidateVersion, 2);
  assert.equal(summary.drafts[0].conflict.expectedLatestCandidateVersion, 1);

  const fresh = annotation({ id: 'k-fresh', latestCandidateVersion: 2, candidateVersion: 2, candidateId: 'c2', sourceFrame: 0 });
  const okApi = fakeApi({
    reviewState: async () => reviewState(2, null),
    annotate: async (projectId, input) => ({ annotation: { id: 'a1', clientAnnotationId: input.clientAnnotationId }, notificationIds: ['n1'], replayed: false }),
    decide: async () => { throw new Error('unused'); },
  });
  const ok = await sync.syncDrafts([fresh], okApi);
  assert.equal(ok.accepted, 1);
  assert.equal(ok.drafts.length, 0, 'accepted drafts leave the queue');
  assert.equal(okApi.calls.annotate[0].input.expectedLatestCandidateVersion, 2);
  assert.equal(okApi.calls.annotate[0].input.clientAnnotationId, 'k-fresh');

  // Exact retry: server answers 200 replayed=true — counts as replayed, not accepted twice.
  const replayApi = fakeApi({
    reviewState: async () => reviewState(2, null),
    annotate: async () => ({ annotation: { id: 'a1' }, notificationIds: [], replayed: true }),
    decide: async () => { throw new Error('unused'); },
  });
  const replayed = await sync.syncDrafts([fresh], replayApi);
  assert.equal(replayed.replayed, 1);
  assert.equal(replayed.accepted, 0);
  assert.equal(replayed.drafts.length, 0);
});

test('P4-04 draft sync: a server 409 conflict keeps the draft with its key; transient errors keep it pending; failed entries are not retried automatically', async () => {
  const draft = annotation({ id: 'k-1', latestCandidateVersion: 2, candidateVersion: 2, candidateId: 'c2', sourceFrame: 0 });
  const conflictApi = fakeApi({
    reviewState: async () => reviewState(2, null),
    annotate: async () => {
      const err = new Error('version changed');
      err.status = 409; err.code = 'CONFLICT'; err.detailCode = 'REVIEW_VERSION_CHANGED';
      err.details = { code: 'REVIEW_VERSION_CHANGED', expectedLatestCandidateVersion: 2, currentLatestCandidateVersion: 3 };
      throw err;
    },
    decide: async () => { throw new Error('unused'); },
  });
  const conflicted = await sync.syncDrafts([draft], conflictApi);
  assert.equal(conflicted.conflicts, 1);
  assert.equal(conflicted.drafts[0].status, 'conflict');
  assert.equal(conflicted.drafts[0].conflict.currentLatestCandidateVersion, 3);
  assert.equal(conflicted.drafts[0].id, 'k-1');

  const offlineApi = fakeApi({
    reviewState: async () => reviewState(2, null),
    annotate: async () => { const err = new Error('offline'); err.status = 0; throw err; },
    decide: async () => { throw new Error('unused'); },
  });
  const transient = await sync.syncDrafts([draft], offlineApi);
  assert.equal(transient.pending, 1);
  assert.equal(transient.drafts[0].status, 'pending');
  assert.equal(transient.drafts[0].id, 'k-1', 'the same key is kept for the next retry');

  // A failed (key reused) draft is never auto-submitted again.
  const failedDraft = { ...draft, id: 'k-failed', status: 'failed', lastError: 'x' };
  const neverApi = fakeApi({
    reviewState: async () => reviewState(2, null),
    annotate: async () => { throw new Error('must not be called'); },
    decide: async () => { throw new Error('must not be called'); },
  });
  const skipped = await sync.syncDrafts([failedDraft], neverApi);
  assert.equal(neverApi.calls.annotate.length, 0);
  assert.equal(neverApi.calls.reviewState.length, 0, 'with no pending drafts the state is not even fetched');
  assert.equal(skipped.failed, 1);

  // Unreachable server during pre-flight: pending stays pending, no POST attempted.
  const downApi = fakeApi({
    reviewState: async () => { const err = new Error('down'); err.status = 0; throw err; },
    annotate: async () => { throw new Error('must not be called'); },
    decide: async () => { throw new Error('must not be called'); },
  });
  const down = await sync.syncDrafts([draft], downApi);
  assert.equal(down.pending, 1);
  assert.equal(down.drafts[0].status, 'pending');
  assert.equal(downApi.calls.annotate.length, 0);
});

test('P4-04 draft queue: per-user storage, enqueue/persist/discard, reconfirm and sync', async () => {
  const stored = new Map();
  const storageFor = (user) => ({
    async load() { return drafts.decodeDrafts(stored.get(user) ?? null); },
    async save(list) { stored.set(user, drafts.encodeDrafts(list)); },
  });
  const q = new queue.DraftQueue(storageFor('u1'));
  await q.ensureLoaded();
  const d = annotation({ id: 'q-1', latestCandidateVersion: 1 });
  await q.enqueue(d);
  assert.equal(q.forShot('p1', 's1').length, 1);
  assert.ok(typeof stored.get('u1') === 'string', 'enqueue persists to the user storage');

  // A second queue over the same storage restores the draft (app restart).
  const reopened = new queue.DraftQueue(storageFor('u1'));
  await reopened.ensureLoaded();
  assert.equal(reopened.list()[0].id, 'q-1');

  // Switching user drops the in-memory drafts and loads the other user's storage.
  const other = new queue.DraftQueue(storageFor('u2'));
  await other.ensureLoaded();
  assert.equal(other.list().length, 0);
  await other.attach(storageFor('u1'));
  assert.equal(other.list().length, 1, 'attach reloads the user file');
  await other.detach();
  assert.equal(other.list().length, 0);

  // Conflict -> reconfirm -> sync succeeds with the same key and repinned versions.
  const api = fakeApi({
    reviewState: async () => reviewState(2, 'ad-2'),
    annotate: async () => ({ annotation: { id: 'a1' }, notificationIds: [], replayed: false }),
    decide: async () => { throw new Error('unused'); },
  });
  const q2 = new queue.DraftQueue(storageFor('u3'));
  await q2.ensureLoaded();
  await q2.enqueue({ ...d, id: 'q-2', status: 'conflict', conflict: { code: 'REVIEW_VERSION_CHANGED', message: 'm' } });
  const repinned = await q2.reconfirm('annotation', 'q-2', { latestCandidateVersion: 2, adoptionId: 'ad-2' });
  assert.equal(repinned.status, 'pending');
  assert.equal(repinned.id, 'q-2');
  const summary = await q2.sync(api);
  assert.equal(summary.accepted, 1);
  assert.equal(api.calls.annotate[0].input.clientAnnotationId, 'q-2');
  assert.equal(api.calls.annotate[0].input.expectedLatestCandidateVersion, 2);
  assert.equal(api.calls.annotate[0].input.expectedAdoptionId, 'ad-2');
  assert.equal(q2.list().length, 0);
  await q.discard('annotation', 'q-1');
  assert.equal(q.list().length, 0);
});

test('P4-04 privacy: lock-screen text is generic while privacy mode is on; mode defaults to on', async () => {
  const record = { kind: 'review.annotated', payload: { shotNo: 3, candidateVersion: 2, sourceFrame: 12, blocking: true } };
  const hidden = privacy.notificationPresentation(record, true);
  assert.equal(hidden.title, 'Acme AI Studio');
  assert.equal(hidden.body, '有新的审片动态，打开应用查看');
  assert.equal(hidden.body.includes('3'), false, 'no shot number on the lock screen');
  const shown = privacy.notificationPresentation(record, false);
  assert.equal(shown.body, '第 3 镜 V2 源帧 12 新增阻断批注', 'privacy off shows the same symbolic inbox line');
  assert.equal(shown.body.includes('把灯调暗'), false, 'never annotation text');
  const memo = new Map();
  const store = { async getItem(k) { return memo.has(k) ? memo.get(k) : null; }, async setItem(k, v) { memo.set(k, v); } };
  assert.equal(privacy.parsePrivacyMode(null), true);
  assert.equal(privacy.parsePrivacyMode('garbage'), true);
  assert.equal(privacy.parsePrivacyMode('off'), false);
  assert.equal(privacy.parsePrivacyMode('on'), true);
  assert.equal(await privacy.loadPrivacyMode(store), true);
  assert.equal(privacy.PRIVACY_KEY, 'acme.studio.mobile.privacy.v1');
});

test('P4-04 recovery: snapshots round-trip per project and reject foreign or corrupt blobs', () => {
  const state = reviewState(2, null);
  const raw = snapshot.encodeReviewSnapshot('p1', state);
  const restored = snapshot.decodeReviewSnapshot(raw, 'p1');
  assert.equal(restored.projectId, 'p1');
  assert.equal(restored.candidates.length, 2);
  assert.equal(snapshot.decodeReviewSnapshot(raw, 'p2'), null, 'a snapshot never leaks into another project');
  assert.equal(snapshot.decodeReviewSnapshot(null, 'p1'), null);
  assert.equal(snapshot.decodeReviewSnapshot('not json', 'p1'), null);
  assert.equal(snapshot.decodeReviewSnapshot(JSON.stringify({ version: 99, projectId: 'p1', state }), 'p1'), null);
  assert.equal(snapshot.decodeReviewSnapshot(JSON.stringify({ version: 1, projectId: 'p1', state: { projectId: 'p1' } }), 'p1'), null);
  assert.equal(snapshot.snapshotFileKey('../../etc/passwd'), '______etc_passwd');
  assert.equal(snapshot.snapshotFileKey(''), 'project');
});

test('P4-05 draft queue: detach/attach discards in-flight loads, stale sync results and late saves', async () => {
  const stored = new Map();
  const makeStorage = (user, gate) => ({
    loads: 0,
    saves: [],
    async load() {
      this.loads += 1;
      if (gate !== undefined) await gate;
      return drafts.decodeDrafts(stored.get(user) ?? null);
    },
    async save(list) {
      this.saves.push(list.map((d) => d.id));
      stored.set(user, drafts.encodeDrafts(list));
    },
  });

  // User A's draft is on disk; sign-out and user B sign-in happen while A's load is pending.
  stored.set('uA', drafts.encodeDrafts([annotation({ id: 'a-1' })]));
  let releaseLoad;
  const loadGate = new Promise((resolve) => { releaseLoad = resolve; });
  const storeA = makeStorage('uA', loadGate);
  const storeB = makeStorage('uB');
  const q = new queue.DraftQueue(storeB);
  await q.ensureLoaded();
  const pendingAttach = q.attach(storeA);
  q.detach();
  await q.attach(storeB);
  releaseLoad();
  assert.deepEqual(await pendingAttach, [], 'a load that resolves after detach returns nothing');
  assert.equal(q.list().length, 0, 'the stale load never resurrects the previous user draft');
  assert.equal(storeA.saves.length, 0, 'no write lands in the previous user storage after detach');
  assert.ok(storeA.loads === 1 && storeB.loads >= 1);

  // A save chained before an attachment was already bound to the old user storage: even if the
  // queue is re-attached before it runs, it must never write into the new user's file.
  const storeOld = makeStorage('old');
  const storeNew = makeStorage('new');
  const q2 = new queue.DraftQueue(storeOld);
  await q2.ensureLoaded();
  const enqueuePromise = q2.enqueue(annotation({ id: 'old-1' }));
  await q2.attach(storeNew);
  await enqueuePromise;
  assert.deepEqual(storeOld.saves, [['old-1']], 'the pending write still targets the old user file');
  assert.equal(storeNew.saves.length, 0, 'the new user file never receives the old draft');
  assert.equal(q2.list().length, 0);

  // Sign-out while a sync is in flight: the late result is ignored and not persisted.
  let releaseSync;
  const syncGate = new Promise((resolve) => { releaseSync = resolve; });
  const slowApi = fakeApi({
    reviewState: async () => { await syncGate; return reviewState(1, null); },
    annotate: async () => ({ annotation: { id: 'x' }, notificationIds: [], replayed: false }),
    decide: async () => { throw new Error('unused'); },
  });
  await q.ensureLoaded();
  await q.enqueue(annotation({ id: 'b-1' }));
  const qSavesBefore = storeB.saves.length;
  const syncPromise = q.sync(slowApi);
  await new Promise((resolve) => setTimeout(resolve, 0));
  q.detach();
  releaseSync();
  const summary = await syncPromise;
  assert.equal(summary.accepted, 0);
  assert.equal(summary.drafts.length, 0);
  assert.equal(q.list().length, 0, 'a stale sync does not repopulate the queue after detach');
  assert.equal(storeB.saves.length, qSavesBefore, 'a stale sync never persists after detach');
});
