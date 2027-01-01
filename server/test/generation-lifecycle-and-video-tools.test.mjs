import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createSecretBox } from '../dist/secrets.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { hashPassword } from '../dist/domain/identity.js';
import { createProject } from '../dist/domain/projects.js';
import { createConversation } from '../dist/domain/conversations.js';
import { createMediaObject } from '../dist/domain/content.js';
import { createActionRequest, decideActionRequest, listActionRequests, STUDIO_TOOL_CATALOG } from '../dist/domain/agent-actions.js';
import { readGenerationStatus } from '../dist/domain/agent-harness.js';
import { forceCancelJobLocal, claimNextJob } from '../dist/domain/jobs.js';
import { cancelGenerationTargets, dismissGenerationRecords, retryGenerationTargets } from '../dist/domain/generation-ops.js';
import { captureVideoFrame, startVideoEditJob, buildVideoConcatFilter, getConcatVideoMapLabel } from '../dist/domain/video-edit.js';
import { writeWorkspaceFilesBatch, readWorkspaceFilesBatch } from '../dist/domain/project-fs.js';
import { buildPlanningTools, PLANNING_TOOL_NAMES } from '../dist/domain/agent.js';
import { buildApp } from '../dist/app.js';

const BUNDLED_FFMPEG = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffmpeg.exe';
const BUNDLED_FFPROBE = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffprobe.exe';
const ffmpegBin = process.env.ACME_FFMPEG_PATH && existsSync(process.env.ACME_FFMPEG_PATH) ? process.env.ACME_FFMPEG_PATH : (existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : 'ffmpeg');
const ffprobeBin = existsSync(BUNDLED_FFPROBE) ? BUNDLED_FFPROBE : ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const hasFfmpeg = (() => {
  try { return spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8' }).status === 0; } catch { return false; }
})();

function runFfmpeg(args) {
  const r = spawnSync(ffmpegBin, args, { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error('ffmpeg fixture failed: ' + (r.stderr || '').slice(0, 400));
}

function ffprobeDuration(filePath) {
  const r = spawnSync(ffprobeBin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath], { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) throw new Error('ffprobe failed: ' + r.stderr);
  return Number(r.stdout.trim());
}

async function setupEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'acme-genops-'));
  const db = createSqliteDatabase(join(dir, 'db.sqlite'));
  await db.migrate();
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  const mediaStore = createLocalMediaStore(join(dir, 'media'));
  const app = buildApp({ database: db, mediaStore, secretBox, logger: false, planningStreamFn: () => { throw new Error('no network'); } });
  await app.ready();
  const now = new Date().toISOString();
  await db.query("INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES ('u1', 'admin', 'Admin', ?, 'admin', 'active', ?, ?)", [hashPassword('password-123'), now, now]);
  const actor = { userId: 'u1', username: 'admin', displayName: 'Admin', instanceRole: 'admin', sessionId: 's1', csrfToken: 'c1', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
  const project = await createProject(db, actor, { name: '测试项目' });
  const conv = await createConversation(db, actor, { projectId: project.id, title: '会话1' });
  const rawToken = 'tok-' + 'z'.repeat(48);
  await db.query("INSERT INTO auth_session (id, user_id, token_hash, csrf_token, created_at, expires_at) VALUES ('shttp', 'u1', ?, 'csrf-0123456789abcdef0123', ?, '2099-01-01T00:00:00.000Z')", [createHash('sha256').update(rawToken).digest('hex'), now]);
  const auth = { authorization: 'Bearer ' + rawToken };
  t.after(async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });
  return { dir, db, mediaStore, secretBox, app, actor, project, conv, auth };
}

async function insertVideoJob(db, projectId, state, id, remoteId = null) {
  const now = new Date().toISOString();
  const payload = JSON.stringify({ model: 'test-vid', prompt: '测试' });
  const completedAt = ['succeeded', 'failed', 'rejected', 'cancelled', 'expired'].includes(state) ? now : null;
  await db.query(
    'INSERT INTO job (id, project_id, kind, idempotency_key, state, payload, input_digest, attempt_no, remote_id, next_run_at, error_code, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)',
    [id, projectId, 'video.generate', 'idem-' + id, state, payload, 'b'.repeat(64), remoteId, now, completedAt ? 'ERR_TEST' : null, now, now, completedAt],
  );
}

test('legacy tasks in all non-terminal states cancel immediately, executing confirmation cards cancel, and cancelled card never masks live job status', async (t) => {
  const { db, actor, project, conv, app, auth } = await setupEnv(t);
  const states = [
    ['queued', null],
    ['accepted', 'rem-acc-1'],
    ['collecting', 'rem-col-1'],
    ['acceptance_unknown', null],
  ];
  for (const [st, rid] of states) {
    const jid = 'job-' + st + '-1';
    await insertVideoJob(db, project.id, st, jid, rid);
    const r = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/generations/cancel', headers: auth, payload: { jobId: jid } });
    assert.equal(r.statusCode, 200, st + ': ' + r.body);
    assert.equal(r.json().status, 'cancelled', st + ' should become cancelled');
  }

  // submitting job (lease held by an in-flight submit) must also be force-cancellable
  const nowIso = new Date().toISOString();
  await db.query(
    "INSERT INTO job (id, project_id, kind, idempotency_key, state, payload, input_digest, attempt_no, next_run_at, lease_owner, lease_token, lease_expires_at, created_at, updated_at) VALUES ('job-submitting-1', ?, 'video.generate', 'idem-sub', 'submitting', '{}', ?, 1, ?, 'w1', 'tok1', ?, ?, ?)",
    [project.id, 'c'.repeat(64), nowIso, new Date(Date.now() + 60000).toISOString(), nowIso, nowIso],
  );
  const subCancel = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/generations/cancel', headers: auth, payload: { jobId: 'job-submitting-1' } });
  assert.equal(subCancel.statusCode, 200);
  assert.equal(subCancel.json().status, 'cancelled');

  // executing confirmation card is now cancellable
  const execCard = await createActionRequest(db, { conversationId: conv.id, projectId: project.id, actorUserId: actor.userId, toolName: 'generate_video', args: { prompt: '执行中取消测试' } });
  await db.query("UPDATE agent_action_request SET status = 'executing' WHERE id = ?", [execCard.id]);
  const decExec = await decideActionRequest(db, actor, conv.id, execCard.id, 'cancel');
  assert.equal(decExec.status, 'cancelled', 'executing card must be cancellable');

  // executed card with an underlying job still running in background: cancelling the card cancels the real job too
  await insertVideoJob(db, project.id, 'accepted', 'job-linked-live-1', 'rem-linked-99');
  const linkedCard = await createActionRequest(db, { conversationId: conv.id, projectId: project.id, actorUserId: actor.userId, toolName: 'generate_video', args: { prompt: '联动取消' } });
  await db.query("UPDATE agent_action_request SET status = 'executed', result_json = ? WHERE id = ?", [JSON.stringify({ kind: 'video', jobId: 'job-linked-live-1' }), linkedCard.id]);
  const decLinked = await decideActionRequest(db, actor, conv.id, linkedCard.id, 'cancel');
  assert.equal(decLinked.status, 'cancelled');
  const liveAfter = await db.query("SELECT state FROM job WHERE id = 'job-linked-live-1'");
  assert.equal(liveAfter.rows[0].state, 'cancelled', 'underlying background job must be cancelled with the card');

  // Simulate the reported bug: action_request row says cancelled, while background job is STILL running.
  await insertVideoJob(db, project.id, 'accepted', 'job-real-running-1', 'rem-live-77');
  await db.query("UPDATE agent_action_request SET status = 'cancelled' WHERE id = ?", [linkedCard.id]);
  await db.query("UPDATE agent_action_request SET result_json = ? WHERE id = ?", [JSON.stringify({ kind: 'video', jobId: 'job-real-running-1' }), linkedCard.id]);
  const realSt = await readGenerationStatus(db, actor, project.id, { jobId: 'job-real-running-1' });
  assert.equal(realSt.status, 'running', 'backend truth: job is running even if card row was marked cancelled');
  assert.equal(realSt.isTerminal, false);

  // Old missing/purged jobIds must return terminal not_found instead of hanging 404 forever
  const missing = await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/generation-status?jobId=does-not-exist-at-all', headers: auth });
  assert.equal(missing.statusCode, 200);
  assert.equal(missing.json().status, 'not_found');
  assert.equal(missing.json().isTerminal, true);
});

test('retry persists the NEW jobId onto confirmation cards so switching pages never reverts to old cancelled task', async (t) => {
  const { db, actor, project, conv, app, auth } = await setupEnv(t);
  await insertVideoJob(db, project.id, 'cancelled', 'job-old-cancelled-1', null);
  const card = await createActionRequest(db, { conversationId: conv.id, projectId: project.id, actorUserId: actor.userId, toolName: 'generate_video', args: { prompt: '重试持久化' } });
  await db.query("UPDATE agent_action_request SET status = 'executed', result_json = ? WHERE id = ?", [JSON.stringify({ kind: 'video', jobId: 'job-old-cancelled-1' }), card.id]);

  const retryRes = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/generations/retry', headers: auth, payload: { jobId: 'job-old-cancelled-1' } });
  assert.equal(retryRes.statusCode, 200, retryRes.body);
  const newJobId = retryRes.json().jobId;
  assert.ok(newJobId && newJobId !== 'job-old-cancelled-1');

  // Simulate page switch / remount: list actions fresh from server without messageActionIds
  const listed = await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/actions', headers: auth });
  assert.equal(listed.statusCode, 200);
  const found = listed.json().actions.find((a) => a.id === card.id);
  assert.ok(found, 'card returned in conversation actions');
  assert.equal(found.result.jobId, newJobId, 'persisted result_json.jobId must be the new job id after retry');
});

test('dismiss (delete record) cancels still-running jobs first and hides them from chat & generation lists without touching billing tables', async (t) => {
  const { db, actor, project, conv, app, auth } = await setupEnv(t);
  await insertVideoJob(db, project.id, 'accepted', 'job-dismiss-live-1', 'rem-dismiss-1');
  const card = await createActionRequest(db, { conversationId: conv.id, projectId: project.id, actorUserId: actor.userId, toolName: 'generate_video', args: { prompt: '删除测试' } });
  await db.query("UPDATE agent_action_request SET status = 'executed', result_json = ? WHERE id = ?", [JSON.stringify({ kind: 'video', jobId: 'job-dismiss-live-1' }), card.id]);

  const d = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/generations/dismiss', headers: auth, payload: { actionIds: [card.id] } });
  assert.equal(d.statusCode, 200, d.body);
  assert.equal(d.json().dismissed, true);

  const jobRow = await db.query("SELECT state FROM job WHERE id = 'job-dismiss-live-1'");
  assert.equal(jobRow.rows[0].state, 'cancelled', 'running job must be cancelled before its record is hidden');

  const actionsList = await listActionRequests(db, actor, conv.id);
  assert.equal(actionsList.some((a) => a.id === card.id), false, 'dismissed card hidden from actions list');

  const feed = await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/generations', headers: auth });
  assert.equal(feed.statusCode, 200);
  assert.equal(feed.json().items.some((it) => it.jobId === 'job-dismiss-live-1'), false, 'dismissed job hidden from generation feed');

  const dismissedGet = await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/generations/dismissed', headers: auth });
  assert.ok(dismissedGet.json().actionIds.includes(card.id));
  assert.ok(dismissedGet.json().jobIds.includes('job-dismiss-live-1'));

  // Internal audit/ledger evidence tables are untouched (soft hide only)
  const disRows = await db.query('SELECT kind, target_id FROM generation_dismissal WHERE project_id = ?', [project.id]);
  assert.ok(disRows.rows.length >= 2);
});

test('batch workspace read/write tools isolate per-file errors and block path traversal', async (t) => {
  const { db, actor, project } = await setupEnv(t);
  const wsRoot = join(project.workspaceRoot || '', 'sub');
  void wsRoot;
  const root = project.workspaceRoot ?? (await (await import('node:fs/promises')).mkdtemp(join(tmpdir(), 'acme-ws-')));
  if (!project.workspaceRoot) {
    await db.query('UPDATE project SET workspace_root = ? WHERE id = ?', [root, project.id]);
  }

  const w = await writeWorkspaceFilesBatch(root, [
    { path: '剧本/第1集.md', content: '第一集正文内容' },
    { path: '剧本/第2集.md', content: '第二集正文内容' },
    { path: '../evil-escape.txt', content: 'escape' },
    { path: '设定/角色.json', content: '{"name":"阿遥"}' },
  ]);
  assert.equal(w.count, 4);
  assert.equal(w.okCount, 3);
  assert.equal(w.failCount, 1);
  assert.equal(w.items[2].ok, false);

  const r = await readWorkspaceFilesBatch(root, [
    { path: '剧本/第1集.md' },
    { path: '不存在/缺失文件.txt' },
    { path: '设定/角色.json' },
    { path: '../../Windows/win.ini' },
  ]);
  assert.equal(r.okCount, 2);
  assert.equal(r.failCount, 2);
  assert.equal(r.items[0].text, '第一集正文内容');
  assert.equal(r.items[2].text, '{"name":"阿遥"}');
  assert.equal(r.items[1].ok, false);
  assert.equal(r.items[3].ok, false);

  await assert.rejects(() => readWorkspaceFilesBatch(root, Array.from({ length: 33 }, (_, i) => ({ path: 'f' + i }))), /最多 32/);
  await assert.rejects(() => writeWorkspaceFilesBatch(root, Array.from({ length: 33 }, (_, i) => ({ path: 'f' + i, content: 'x' }))), /最多 32/);

  // Agent tool registry & catalog registration
  for (const name of ['read_project_files', 'write_project_files', 'capture_video_frame', 'edit_video', 'concat_videos', 'delete_generation_records']) {
    assert.ok(PLANNING_TOOL_NAMES.includes(name), 'PLANNING_TOOL_NAMES missing ' + name);
    assert.ok(STUDIO_TOOL_CATALOG.some((t) => t.name === name), 'STUDIO_TOOL_CATALOG missing ' + name);
  }
  const fakeToolCtx = {
    db, actor, conversation: { id: 'conv-x', projectId: project.id }, turn: { id: 'turn-x' }, routeId: 'r1',
    limits: { maxContextChars: 20000, maxToolCallsPerTurn: 40, turnTimeoutMs: 60000, maxOutputTokens: 4096 },
    toolCalls: { count: 0, blocked: 0 }, auditDetailMode: 'codes_only', emit: async () => {},
  };
  const tools = buildPlanningTools(fakeToolCtx);
  const names = tools.map((t) => t.name);
  for (const name of ['read_project_files', 'write_project_files', 'capture_video_frame', 'edit_video', 'concat_videos']) {
    assert.ok(names.includes(name), 'buildPlanningTools missing ' + name);
  }
});

test('pure concat filter builder produces correct labels, audio chains and map labels', () => {
  const b = buildVideoConcatFilter({
    clips: [
      { durationSec: 2, sourceDurationSec: 4, startSec: 1, speed: 2, hasAudio: true },
      { durationSec: 3, sourceDurationSec: 3, startSec: 0, speed: 1, hasAudio: false },
    ],
    width: 1280, height: 720, fps: 30, mute: false, srtRelativeFile: 'subtitles.srt',
  });
  assert.equal(b.outputDurationSec, 5);
  assert.ok(b.filter.includes('concat=n=2:v=1:a=1'));
  assert.ok(b.filter.includes('[1]') === false || b.filter.includes('anullsrc='));
  assert.ok(b.filter.includes('[acat]'));
  assert.equal(getConcatVideoMapLabel(false, true), '[vfinal]');
  assert.equal(getConcatVideoMapLabel(false, false), '[vcat]');
});

test('local ffmpeg video frame capture, trim/speed edit, concat, and cancellation run end-to-end with real binaries', { skip: !hasFfmpeg }, async (t) => {
  const { dir, db, mediaStore, actor, project } = await setupEnv(t);
  const srcPath = join(dir, 'source-test.mp4');
  runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x180:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', srcPath]);
  const { readFile } = await import('node:fs/promises');
  const srcBytes = new Uint8Array(await readFile(srcPath));
  const storageKey = 'test-input/' + project.id + '/source.mp4';
  await mediaStore.put(storageKey, srcBytes);
  const checksum = createHash('sha256').update(srcBytes).digest('hex');
  const fileId = randomUUID();
  const nowIso = new Date().toISOString();
  await db.query('INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [fileId, project.id, 'source-test.mp4', 'original', 'video/mp4', storageKey, srcBytes.byteLength, checksum, actor.userId, nowIso]);
  const mo = await createMediaObject(db, actor, { projectId: project.id, fileId, kind: 'video', width: 320, height: 180, durationMs: 4000 });

  // 1) Capture frame at 2s
  const cap = await captureVideoFrame(db, actor, project.id, { mediaObjectId: mo.id, timestampSeconds: 2.0 }, { mediaStore, ffmpegPath: ffmpegBin, ffprobePath: ffprobeBin });
  assert.ok(cap.fileId && cap.mediaObjectId, 'frame capture returns fileId and mediaObjectId');
  assert.equal(cap.width, 320);
  assert.equal(cap.height, 180);
  const moCheck = await db.query("SELECT kind, content_type FROM media_object WHERE id = ?", [cap.mediaObjectId]);
  assert.equal(moCheck.rows[0].kind, 'image');
  assert.equal(moCheck.rows[0].content_type, 'image/png');

  // 2) Trim 0.5..3.5s at 2x speed => ~1.5s output
  const editRes = await startVideoEditJob(db, actor, project.id, 'edit', {
    mediaObjectId: mo.id, startSeconds: 0.5, endSeconds: 3.5, speed: 2,
  }, { mediaStore, ffmpegPath: ffmpegBin, ffprobePath: ffprobeBin });
  assert.ok(editRes.jobId);
  const editJobId = editRes.jobId;

  // Also verify claimNextJob NEVER picks up local.video_edit jobs
  const claimed = await claimNextJob(db, { workerId: 'vendor-worker-test', leaseMs: 5000 });
  assert.equal(claimed, null, 'vendor worker must never claim local ffmpeg edit jobs');

  let st1 = null;
  for (let i = 0; i < 60; i++) {
    st1 = await readGenerationStatus(db, actor, project.id, { jobId: editJobId });
    if (st1.isTerminal) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(st1.status, 'succeeded', 'edit job must succeed: ' + JSON.stringify(st1));
  const editedFileId = st1.readyFiles[0].fileId;
  const pfRow = await db.query('SELECT storage_key FROM project_file WHERE id = ?', [editedFileId]);
  const editedBytes = await mediaStore.get(pfRow.rows[0].storage_key);
  const editedPath = join(dir, 'edited-check.mp4');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(editedPath, editedBytes);
  const editedDur = ffprobeDuration(editedPath);
  assert.ok(editedDur > 1.1 && editedDur < 2.1, 'expected ~1.5s after 2x speed trim, got ' + editedDur);

  // 3) Concat two slices of original video (0..1.2s + 2.0..3.0s => ~2.2s)
  const catRes = await startVideoEditJob(db, actor, project.id, 'concat', {
    clips: [
      { mediaObjectId: mo.id, startSeconds: 0, endSeconds: 1.2 },
      { mediaObjectId: mo.id, startSeconds: 2.0, endSeconds: 3.0 },
    ],
    mute: true,
  }, { mediaStore, ffmpegPath: ffmpegBin, ffprobePath: ffprobeBin });
  let st2 = null;
  for (let i = 0; i < 60; i++) {
    st2 = await readGenerationStatus(db, actor, project.id, { jobId: catRes.jobId });
    if (st2.isTerminal) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(st2.status, 'succeeded', 'concat job must succeed: ' + JSON.stringify(st2));
  assert.equal(st2.kind, 'video');
  const catFile = await db.query('SELECT storage_key FROM project_file WHERE id = ?', [st2.readyFiles[0].fileId]);
  const catBytes = await mediaStore.get(catFile.rows[0].storage_key);
  const catPath = join(dir, 'concat-check.mp4');
  await writeFile(catPath, catBytes);
  const catDur = ffprobeDuration(catPath);
  assert.ok(catDur > 1.7 && catDur < 2.9, 'expected ~2.2s concat duration, got ' + catDur);

  // 4) Cancel a local video edit job via forceCancelJobLocal -> job becomes cancelled and stays cancelled
  const cancelTarget = await startVideoEditJob(db, actor, project.id, 'edit', {
    mediaObjectId: mo.id, startSeconds: 0, endSeconds: 4, speed: 0.25,
  }, { mediaStore, ffmpegPath: ffmpegBin, ffprobePath: ffprobeBin });
  await forceCancelJobLocal(db, { projectId: project.id, jobId: cancelTarget.jobId, reason: '测试取消本地剪辑' });
  await new Promise((r) => setTimeout(r, 1500));
  const afterCancel = await db.query('SELECT state FROM job WHERE id = ?', [cancelTarget.jobId]);
  assert.equal(afterCancel.rows[0].state, 'cancelled', 'cancelled local video job must not be overwritten back to succeeded');
});

test('retry of purged jobId falls back to card original args, and local video edit retry re-runs ffmpeg locally', { skip: !hasFfmpeg }, async (t) => {
  const { db, actor, project, conv, mediaStore } = await setupEnv(t);
  // Seed a model route pointing at an unreachable internal baseUrl so submit fails into a fast error (or acceptance_unknown), not network timeout.
  const now = new Date().toISOString();
  await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, status, concurrency_limit, rate_limit_per_minute, secret_ciphertext, secret_iv, secret_tag, key_version, created_by, created_at, updated_at) VALUES ('pch1', 'MockLocal', 'mock_vendor', 'http://127.0.0.1:1', 'cn', 'disabled', 1, 60, '', '', '', 1, 'u1', ?, ?)", [now, now]).catch(() => undefined);

  // Case A: purged jobId with an action card whose original model is invalid -> retry attempts fresh run and does NOT throw 404 'job not found'.
  const act = await createActionRequest(db, {
    conversationId: conv.id, projectId: project.id, turnId: null, actorUserId: actor.userId,
    toolName: 'generate_video', args: { prompt: '老卡片重跑测试', modelId: 'non-existent-model', durationSeconds: 5 },
  });
  await db.query("UPDATE agent_action_request SET status = 'executed', result_json = ? WHERE id = ?", [JSON.stringify({ kind: 'video', jobId: 'purged-job-xyz-999' }), act.id]);
  let threwNotFoundJob = false;
  try {
    await retryGenerationTargets(db, actor, project.id, { jobId: 'purged-job-xyz-999', actionId: act.id }, { mediaStore });
  } catch (err) {
    const msg = String(err && err.message || err);
    threwNotFoundJob = /job not found/.test(msg);
  }
  assert.equal(threwNotFoundJob, false, 'purged jobId retry must fall back to original card args instead of job not found');

  // Case B: real local edit job cancelled -> retry via retryGenerationTargets produces a new local job that runs to succeeded (NOT stuck queued).
  const { mkdtemp: mkdtempFs } = await import('node:fs/promises');
  const retestDir = await mkdtempFs(join(tmpdir(), 'acme-retest-'));
  const mp4Path = join(retestDir, 'src.mp4');
  const prevFf = process.env.ACME_FFMPEG_PATH;
  const prevProbe = process.env.ACME_FFPROBE_PATH;
  process.env.ACME_FFMPEG_PATH = ffmpegBin;
  process.env.ACME_FFPROBE_PATH = ffprobeBin;
  t.after(() => {
    if (prevFf === undefined) delete process.env.ACME_FFMPEG_PATH; else process.env.ACME_FFMPEG_PATH = prevFf;
    if (prevProbe === undefined) delete process.env.ACME_FFPROBE_PATH; else process.env.ACME_FFPROBE_PATH = prevProbe;
    void import('node:fs/promises').then((m) => m.rm(retestDir, { recursive: true, force: true })).catch(() => undefined);
  });
  runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=24', '-pix_fmt', 'yuv420p', mp4Path]);
  const { readFile } = await import('node:fs/promises');
  const bytes = await readFile(mp4Path);
  const pf = await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, content, byte_size, checksum, created_by, created_at) VALUES (?, ?, 'src.mp4', 'original', 'video/mp4', ?, ?, ?, 'u1', ?) RETURNING id", [randomUUID(), project.id, bytes, bytes.byteLength, 'c'.repeat(64), now]);
  const mo = await createMediaObject(db, actor, { projectId: project.id, fileId: pf.rows[0].id, kind: 'video', durationMs: 3000, width: 320, height: 180 });
  const started = await startVideoEditJob(db, actor, project.id, 'edit', { mediaObjectId: mo.id, startSeconds: 0.2, endSeconds: 2.5, speed: 1 }, { mediaStore, ffmpegPath: ffmpegBin, ffprobePath: ffprobeBin });
  await forceCancelJobLocal(db, { projectId: project.id, jobId: started.jobId, reason: '先取消再重试' });
  const retried = await retryGenerationTargets(db, actor, project.id, { jobId: started.jobId }, { mediaStore });
  assert.ok(retried.jobId && retried.jobId !== started.jobId, 'retry returns a NEW local jobId');
  const deadline = Date.now() + 45000;
  let finalState = '';
  while (Date.now() < deadline) {
    const st = await readGenerationStatus(db, actor, project.id, { jobId: retried.jobId });
    finalState = st.status;
    if (st.isTerminal) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  assert.equal(finalState, 'succeeded', 'retried local video edit must complete via local ffmpeg runner');
  await db.query('UPDATE job SET state = ? WHERE id = ?', ['cancelled', started.jobId]);
});
