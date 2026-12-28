import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import { hashPassword } from '../dist/domain/identity.js';
import {
  PLAN_SCHEMA_VERSION,
  balanceJson,
  checkLockedFacts,
  checkLockedSpans,
  salvageJson,
  validateDraft,
} from '../dist/domain/plan-schema.js';
import {
  createLockedFact,
  createLockedSpan,
  listDraftAttempts,
  listLockedFacts,
  listLockedSpans,
  recordDraftAttempt,
} from '../dist/domain/plan-drafts.js';

function isDomain(code, detailCode) {
  return (error) => {
    assert.ok(error instanceof DomainError, 'expected DomainError, got ' + error);
    assert.equal(error.code, code);
    if (detailCode) {
      assert.ok(error.details && error.details.code === detailCode, 'expected details.code ' + detailCode + ', got ' + JSON.stringify(error.details));
    }
    return true;
  };
}

async function makeActor(db, role, id, username) {
  const now = new Date().toISOString();
  await db.query(
    'INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, username, username, hashPassword('password-12345'), role, 'active', now, now],
  );
  return { userId: id, username, instanceRole: role };
}

async function seed(db) {
  const admin = await makeActor(db, 'admin', 'u-admin', 'root');
  const owner = await makeActor(db, 'member', 'u-owner', 'owner');
  const reviewer = await makeActor(db, 'member', 'u-rev', 'rev');
  const now = new Date().toISOString();
  await db.query('INSERT INTO project (id, name, template, aspect, status, budget_limit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['p1', '项目一', 'live_drama', '16:9', 'active', 100000, now, now]);
  await db.query('INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['p1', owner.userId, 'owner', now, now]);
  await db.query('INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['p1', reviewer.userId, 'reviewer', now, now]);
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', 'p1', 1, '第一集', now, now]);
  const text = '灯亮之前，阿遥说：如果你听见了，就亮一次灯。';
  await db.query('INSERT INTO script_revision (id, project_id, episode_id, revision_no, title, summary, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['r1', 'p1', 'e1', 1, '初稿', '', owner.userId, now]);
  await db.query('INSERT INTO script_paragraph (revision_id, paragraph_id, ordinal, text, text_hash) VALUES (?, ?, ?, ?, ?)', ['r1', 'pg1', 0, text, createHash('sha256').update(text, 'utf8').digest('hex')]);
  return { admin, owner, reviewer };
}

async function runContract(db, label) {
  const { owner, reviewer } = await seed(db);
  const paragraph = '灯亮之前，阿遥说：如果你听见了，就亮一次灯。';
  const dialogueLock = '如果你听见了，就亮一次灯';
  const start = paragraph.indexOf(dialogueLock);
  const end = start + dialogueLock.length;

  // ---- locked spans are derived from stored text, never from caller-supplied copy ----
  await assert.rejects(
    () => createLockedSpan(db, owner, {
      projectId: 'p1', revisionId: 'r1', paragraphId: 'pg1',
      startOffset: start, endOffset: end, kind: 'dialogue', excerpt: '如果你听见了，就立刻亮灯',
    }),
    isDomain('VALIDATION_FAILED', 'LOCK_EXCERPT_MISMATCH'),
    label + ': a caller cannot lock invented text',
  );
  await assert.rejects(
    () => createLockedSpan(db, owner, { projectId: 'p1', revisionId: 'r1', paragraphId: 'pg1', startOffset: 0, endOffset: 10000, kind: 'dialogue' }),
    isDomain('VALIDATION_FAILED', 'LOCK_RANGE_OUT_OF_BOUNDS'),
    label + ': ranges are bounds-checked against the stored paragraph',
  );
  await assert.rejects(
    () => createLockedSpan(db, reviewer, { projectId: 'p1', revisionId: 'r1', paragraphId: 'pg1', startOffset: start, endOffset: end, kind: 'dialogue' }),
    isDomain('FORBIDDEN'),
    label + ': reviewers cannot lock content',
  );
  const span = await createLockedSpan(db, owner, { projectId: 'p1', revisionId: 'r1', paragraphId: 'pg1', startOffset: start, endOffset: end, kind: 'dialogue', note: '锁定台词' });
  assert.equal(span.excerpt, dialogueLock);
  assert.equal(span.contentHash, createHash('sha256').update(dialogueLock, 'utf8').digest('hex'));
  assert.equal((await listLockedSpans(db, owner, 'p1')).length, 1);

  const fact = await createLockedFact(db, owner, { projectId: 'p1', label: 'slogan', value: '听见就亮灯' });
  assert.equal(fact.value, '听见就亮灯');
  // Same label and value is idempotent; a different value is a new immutable version.
  assert.equal((await createLockedFact(db, owner, { projectId: 'p1', label: 'slogan', value: '听见就亮灯' })).id, fact.id);
  const factV2 = await createLockedFact(db, owner, { projectId: 'p1', label: 'slogan', value: '听见就亮灯，亮一次' });
  assert.notEqual(factV2.id, fact.id);
  assert.equal((await listLockedFacts(db, owner, 'p1')).length, 2);

  // Locks are append-only: a stored lock cannot be rewritten or removed.
  await assert.rejects(() => db.query('UPDATE plan_locked_span SET excerpt = ? WHERE id = ?', ['改写', span.id]), label + ': locked spans are append-only');
  await assert.rejects(() => db.query('DELETE FROM plan_locked_span WHERE id = ?', [span.id]), label + ': locked spans cannot be deleted');
  await assert.rejects(() => db.query('UPDATE plan_locked_fact SET value = ? WHERE id = ?', ['改写', fact.id]), label + ': locked facts are append-only');

  // ---- structured script validation ----
  const goodScript = {
    note: '只调整镜头语言',
    paragraphs: [{ text: paragraph }],
    facts: [{ label: 'slogan', value: '听见就亮灯' }],
  };
  assert.equal(validateDraft('script_revision', goodScript).ok, true, label + ': a well-formed script draft validates');
  const emptyParagraphs = validateDraft('script_revision', { paragraphs: [] });
  assert.equal(emptyParagraphs.ok, false);
  assert.equal(emptyParagraphs.issues[0].keyword, 'minItems');
  assert.match(emptyParagraphs.issues[0].hint, /至少/, label + ': repair hints are human readable');
  const missingText = validateDraft('script_revision', { paragraphs: [{ speaker: '阿遥' }] });
  assert.equal(missingText.ok, false);
  assert.equal(missingText.issues[0].field, 'paragraphs.0.text', label + ': issues carry a dotted field path');
  assert.equal(missingText.schemaVersion, PLAN_SCHEMA_VERSION);
  const unknownField = validateDraft('script_revision', { paragraphs: [{ text: 'x' }], rewriteLocked: true });
  assert.equal(unknownField.ok, false);
  assert.ok(unknownField.issues.some((i) => i.keyword === 'additionalProperties'), label + ': unknown fields are rejected');

  // ---- shot breakdown validation ----
  const goodShots = {
    shots: [
      { shotNo: 1, title: '灯塔远景', shotSize: 'wide', cameraMove: 'static', durationFrames: 72, dialogue: ['如果你听见了，就亮一次灯'], sources: [{ paragraphId: 'pg1', startOffset: start, endOffset: end }] },
      { shotNo: 2, title: '灯亮', shotSize: 'close', durationFrames: 48 },
    ],
  };
  assert.equal(validateDraft('shots', goodShots).ok, true, label + ': a shot breakdown validates');
  const duplicateNo = validateDraft('shots', { shots: [{ shotNo: 1, title: 'A' }, { shotNo: 1, title: 'B' }] });
  assert.equal(duplicateNo.ok, false);
  assert.ok(duplicateNo.issues.some((i) => i.keyword === 'uniqueItems'), label + ': duplicate shot numbers are caught');
  const floatFrames = validateDraft('shots', { shots: [{ title: 'A', durationFrames: 60.5 }] });
  assert.equal(floatFrames.ok, false, label + ': duration is an integer frame count');
  const badRange = validateDraft('shots', { shots: [{ title: 'A', sources: [{ paragraphId: 'pg1', startOffset: 5, endOffset: 5 }] }] });
  assert.equal(badRange.ok, false);
  assert.ok(badRange.issues.some((i) => i.keyword === 'range'), label + ': source spans are half-open and non-empty');
  assert.equal(validateDraft('shots', { shots: [{ title: 'A', shotSize: '真实的远景' }] }).ok, false, label + ': shot size uses the controlled vocabulary');

  // ---- production plan validation ----
  const goodPlan = {
    goal: '只做第 1、2 镜',
    steps: [
      { stepId: 'setup', kind: 'image.generate', shotIds: ['s1', 's2'] },
      { stepId: 'board1', kind: 'image.generate', dependsOn: ['setup'], shotIds: ['s1'] },
      { stepId: 'video1', kind: 'video.firstFrame', dependsOn: ['board1'], shotIds: ['s1'], outputSlot: 'video' },
    ],
  };
  assert.equal(validateDraft('production_plan', goodPlan).ok, true, label + ': a production plan validates');
  const cyclic = validateDraft('production_plan', {
    steps: [
      { stepId: 'a', kind: 'image.generate', dependsOn: ['b'] },
      { stepId: 'b', kind: 'image.generate', dependsOn: ['a'] },
    ],
  });
  assert.equal(cyclic.ok, false);
  assert.ok(cyclic.issues.some((i) => i.keyword === 'cycle'), label + ': dependency cycles are located');
  const dangling = validateDraft('production_plan', { steps: [{ stepId: 'a', kind: 'image.generate', dependsOn: ['missing'] }] });
  assert.equal(dangling.ok, false);
  assert.ok(dangling.issues.some((i) => i.keyword === 'dependency'), label + ': missing dependencies are located');

  // ---- per-shot input validation (documented example shape) ----
  const goodInputs = {
    items: [{
      shotId: 'shot03', revision: 8, operation: 'video.image', routeVersion: 'studio-video-A-3',
      inputs: [{ role: 'first_frame', assetRevision: 'board03-v2' }],
      targetFrames: 125, fps: [25, 1], aspect: '16:9', resolution: '720p', candidates: 1,
    }],
  };
  assert.equal(validateDraft('shot_inputs', goodInputs).ok, true, label + ': the documented per-shot input validates');
  const badFps = validateDraft('shot_inputs', { items: [{ ...goodInputs.items[0], fps: [50, 2] }] });
  assert.equal(badFps.ok, false, label + ': frame rates must be in lowest terms');
  const zeroDen = validateDraft('shot_inputs', { items: [{ ...goodInputs.items[0], fps: [25, 0] }] });
  assert.equal(zeroDen.ok, false, label + ': a zero frame-rate denominator is rejected');
  const noSource = validateDraft('shot_inputs', { items: [{ ...goodInputs.items[0], inputs: [{ role: 'first_frame' }] }] });
  assert.equal(noSource.ok, false, label + ': every input names a source');
  const twoSources = validateDraft('shot_inputs', { items: [{ ...goodInputs.items[0], inputs: [{ role: 'first_frame', assetRevision: 'a', fromStepId: 'board03' }] }] });
  assert.equal(twoSources.ok, false, label + ': an input has exactly one source kind');
  const futureOutput = validateDraft('shot_inputs', { items: [{ ...goodInputs.items[0], inputs: [{ role: 'first_frame', fromStepId: 'board03' }] }] });
  assert.equal(futureOutput.ok, false, label + ': a future output names its output index');

  // ---- locked content cannot be rewritten ----
  const spans = await listLockedSpans(db, owner, 'p1', 'r1');
  const facts = await listLockedFacts(db, owner, 'p1');
  const lockInputs = {
    spans: spans.map((s) => ({ id: s.id, revisionId: s.revisionId, paragraphId: s.paragraphId, startOffset: s.startOffset, endOffset: s.endOffset, kind: s.kind, excerpt: s.excerpt, contentHash: s.contentHash })),
    facts: facts.map((f) => ({ id: f.id, label: f.label, value: f.value, contentHash: f.contentHash })),
  };
  const cite = (text) => ({ paragraphs: [{ text, source: { revisionId: 'r1', paragraphId: 'pg1', startOffset: start, endOffset: end } }], facts: [{ label: 'slogan', value: '听见就亮灯' }] });
  assert.equal(checkLockedSpans(lockInputs.spans, cite(paragraph)).length, 0, label + ': keeping the locked line verbatim passes');
  const paraphrased = checkLockedSpans(lockInputs.spans, cite('灯亮之前，阿遥说：要是你听见了，就闪一下灯。'));
  assert.equal(paraphrased.length, 1, label + ': a paraphrased locked line is detected');
  assert.equal(paraphrased[0].code, 'modified');
  assert.equal(paraphrased[0].expected, dialogueLock);
  assert.match(paraphrased[0].hint, /不能由模型自动改写/);
  const dropped = checkLockedSpans(lockInputs.spans, { paragraphs: [{ text: paragraph }] });
  assert.equal(dropped.length, 1, label + ': dropping the source span counts as removing the locked text');
  assert.equal(dropped[0].code, 'missing');
  const otherParagraph = checkLockedSpans(lockInputs.spans, { paragraphs: [{ text: paragraph, source: { revisionId: 'r1', paragraphId: 'pg-other', startOffset: 0, endOffset: 10 } }] });
  assert.equal(otherParagraph.length, 1, label + ': citing an unrelated paragraph does not satisfy a lock');

  assert.equal(checkLockedFacts(lockInputs.facts, [{ label: 'slogan', value: '听见就亮灯' }]).length, 1, label + ': a second fact version is also enforced');
  const rewrittenFact = checkLockedFacts([lockInputs.facts[0]], [{ label: 'slogan', value: '听见就关灯' }]);
  assert.equal(rewrittenFact.length, 1, label + ': rewriting locked ad copy is detected');
  assert.equal(rewrittenFact[0].code, 'value_changed');
  assert.equal(checkLockedFacts([lockInputs.facts[0]], []).length, 1, label + ': silently dropping a locked fact is detected');

  // ---- invalid JSON keeps the raw draft and yields repair hints ----
  const broken = salvageJson('{"paragraphs":[{"text":"未闭合');
  assert.equal(broken.ok, true, label + ': a truncated draft still yields its parseable part');
  assert.equal(broken.repaired, true, label + ': a truncated draft is never accepted as complete');
  assert.equal(broken.raw, '{"paragraphs":[{"text":"未闭合', label + ': the raw text is preserved verbatim');
  const unparseable = salvageJson('not json at all');
  assert.equal(unparseable.ok, false);
  assert.equal(unparseable.repaired, false);
  assert.ok(unparseable.error.length > 0);
  const fenced = salvageJson('```json\n{"paragraphs":[{"text":"灯亮"}]}\n```');
  assert.equal(fenced.ok, true, label + ': a code-fenced draft is still readable');
  assert.equal(fenced.repaired, false, label + ': a code fence is transport wrapping, not damage');
  const trailing = salvageJson('{"shots":[{"title":"A"},]}');
  assert.equal(trailing.ok, true);
  assert.equal(trailing.repaired, true, label + ': a trailing comma is reported as repaired');
  assert.equal(balanceJson('{"a":[1,2'), '{"a":[1,2]}');

  // ---- attempts are append-only and never touch conversation_plan ----
  const attempt = await recordDraftAttempt(db, {
    projectId: 'p1', actorUserId: owner.userId, toolName: 'propose_shots', kind: 'shots',
    outcome: 'schema_invalid', rawDraft: '{"shots":[]}',
    issues: duplicateNo.issues, repairHints: duplicateNo.issues.map((i) => i.hint),
  });
  assert.equal(attempt.outcome, 'schema_invalid');
  assert.equal(attempt.issues.length > 0, true, label + ': issues survive the round trip');
  assert.equal(attempt.planId, null, label + ': a rejected draft never links a plan');
  assert.equal((await listDraftAttempts(db, { projectId: 'p1' })).length, 1);
  await assert.rejects(() => db.query('UPDATE agent_draft_attempt SET outcome = ? WHERE id = ?', ['accepted', attempt.id]), label + ': attempts are append-only');
  await assert.rejects(() => db.query('DELETE FROM agent_draft_attempt WHERE id = ?', [attempt.id]), label + ': attempts cannot be deleted');
  const plans = await db.query('SELECT COUNT(*) AS n FROM conversation_plan');
  assert.equal(Number(plans.rows[0].n), 0, label + ': rejected drafts never create plan rows');
}

test('sqlite: P2-02 plan schemas, locked content and preserved drafts contract', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    await runContract(db, 'sqlite');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P2-02 plan schemas, locked content and preserved drafts contract', { skip: !pgUrl }, async () => {
  const pool = new pg.Pool({ connectionString: pgUrl });
  const db = createPostgresDatabase(pool);
  await db.migrate();
  try {
    await db.query('TRUNCATE agent_draft_attempt, plan_locked_fact, plan_locked_span, conversation_plan, conversation_event, conversation_turn, conversation_message, conversation, agent_tool_audit, agent_planning_config_audit, project_member, script_paragraph, script_revision, episode, project, app_user CASCADE');
    await runContract(db, 'postgres');
  } finally {
    await pool.end();
  }
});
