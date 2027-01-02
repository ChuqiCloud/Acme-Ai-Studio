import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fauxProvider } from '@earendil-works/pi-ai';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { bootstrap, bearer } from './helpers.mjs';

function textStreamProvider(replyText, usage = { input: 900, output: 120 }) {
  const fn = (model, context, options) => {
    fn.last = { model, context, options };
    const events = [{ type: 'text_delta', delta: replyText }, { type: 'done', message: { usage, stopReason: 'stop' } }];
    return { async *[Symbol.asyncIterator]() { for (const ev of events) yield ev; } };
  };
  fn.last = null;
  return fn;
}

async function setup(t, opts = {}) {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'vision-check', maxTokens: 2048 }] });
  const dir = await mkdtemp(join(tmpdir(), 'acme-qc-'));
  const db = createSqliteDatabase(join(dir, 'db.sqlite'));
  await db.migrate();
  const mediaStore = createLocalMediaStore(join(dir, 'media'));
  const app = buildApp({
    logger: false, database: db, mediaStore, secretBox: createSecretBox(Buffer.alloc(32, 21)),
    planningStreamFn: faux.provider.streamSimple,
    ...(opts.visionStreamFn ? { visionStreamFn: opts.visionStreamFn } : {}),
  });
  const admin = await bootstrap(app);
  const headers = bearer(admin.token);
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });
  const chRes = await app.inject({ method: 'POST', url: '/v1/admin/channels', headers, payload: { name: '视觉质检渠道', protocol: 'openai_compatible', baseUrl: 'https://qc.example.com/v1', region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-qc-vision-test-1234567890' } });
  assert.equal(chRes.statusCode, 201, chRes.body);
  const chId = chRes.json().id;
  // model id 'gpt-4o-vision' matches modelLikelySupportsVision => true
  const cap = await app.inject({ method: 'POST', url: '/v1/admin/channels/' + chId + '/capabilities', headers, payload: { modelId: 'gpt-4o-vision', modelVersion: '1', operation: 'text.chat', region: 'cn', documentationUrl: 'https://docs.example.com/v', status: 'enabled', lastVerifiedAt: '2026-12-30T00:00:00.000Z' } });
  assert.equal(cap.statusCode, 201, cap.body);
  const cls = await app.inject({ method: 'POST', url: '/v1/admin/route-classifications', headers, payload: { routeId: 'gpt-4o-vision:1:text.chat', channelId: chId, region: 'cn' } });
  assert.equal(cls.statusCode, 201, cls.body);
  const rate = await app.inject({ method: 'POST', url: '/v1/admin/channels/' + chId + '/rates', headers, payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', variant: 'default', unitAmount: 10, minimumCharge: 1 }] } });
  assert.equal(rate.statusCode, 201, rate.body);
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '穿帮质检项目', template: 'live_drama', aspect: '16:9', budgetLimit: 1000000 } })).json();
  const projectId = proj.id;
  const ep = (await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/episodes', headers, payload: { episodeNo: 1, title: '第一集' } })).json();
  const sc = (await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/scenes', headers, payload: { episodeId: ep.id, sceneNo: 1, title: '南岬灯塔夜景', location: '南岬灯塔', timeOfDay: '夜' } })).json();
  assert.ok(sc.id, 'scene created');
  const now = new Date().toISOString();
  const mkShot = async (no, title) => {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s' + no, projectId, ep.id, sc.id, no, title, '第 ' + no + ' 镜描述', 'wide', 'static', 120, 'planned', null, now, now]);
    return 's' + no;
  };
  const s1 = await mkShot(1, '阿遥站在灯塔下');
  const s2 = await mkShot(2, '阿遥转身面向海面');
  const s3 = await mkShot(3, '灯塔亮起');
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  for (const sid of [s1, s2]) {
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-' + sid, projectId, sid, 'character', 'ar1', null, now]);
  }
  // Attach a ready image candidate to shot s1 and s2 via proper image_generation + shot_generation + image_candidate.
  const addCandidate = async (shotId, candId, bytes) => {
    const genId = 'gen-' + candId;
    const fileId = 'file-' + candId;
    const mediaId = 'media-' + candId;
    const checksum = createHash('sha256').update(bytes).digest('hex');
    await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, content) VALUES (?, ?, ?, 'original', 'image/png', NULL, ?, ?, ?)", [fileId, projectId, 'frame.png', bytes.length, checksum, bytes]);
    await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image', 'image/png', ?, ?)", [mediaId, projectId, fileId, bytes.length, checksum]);
    const reqHash = createHash('sha256').update(genId).digest('hex');
    await db.query(
      "INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash, status, created_by, created_at) VALUES (?, ?, 'image.generate', ?, 1, ?, ?, 'gpt-4o-vision', '1', 'cn', 'external', ?, 'succeeded', ?, ?)",
      [genId, projectId, 'p-' + genId, 'gpt-4o-vision:1:image.generate', chId, reqHash, null, now],
    ).catch(async (e) => {
      // Some columns may differ: try with actor_user_id instead of created_by
      await db.query(
        "INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash, status, created_at) VALUES (?, ?, 'image.generate', ?, 1, ?, ?, 'gpt-4o-vision', '1', 'cn', 'external', ?, 'succeeded', ?)",
        [genId, projectId, 'p-' + genId, 'gpt-4o-vision:1:image.generate', chId, reqHash, now],
      ).catch(() => { throw e; });
    });
    await db.query("INSERT INTO shot_generation (id, project_id, shot_id, generation_id, sequence, created_by, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)", ['sg-' + candId, projectId, shotId, genId, null, now]);
    await db.query("INSERT INTO image_candidate (id, generation_id, project_id, candidate_index, status, media_object_id, file_id, checksum, content_type, byte_size, width, height, created_at, completed_at) VALUES (?, ?, ?, 0, 'ready', ?, ?, ?, 'image/png', ?, 1280, 720, ?, ?)", [candId, genId, projectId, mediaId, fileId, checksum, bytes.length, now, now]);
    return { genId, fileId, mediaId };
  };
  await addCandidate(s1, 'c1', Buffer.from('FAKEPNG1'));
  await addCandidate(s2, 'c2', Buffer.from('FAKEPNG2'));
  t.after(async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });
  return { app, db, headers, mediaStore, projectId, ep, sc, s1, s2, s3, now, chId };
}

test('0039 migration tables exist and QC routes registered', async (t) => {
  const { app, db, headers, projectId } = await setup(t);
  for (const tbl of ['continuity_check_run', 'continuity_finding', 'review_annotation_resolution', 'review_repair_request', 'review_annotation_reply']) {
    const r = await db.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [tbl]);
    assert.equal(r.rows.length, 1, 'missing table ' + tbl);
  }
  const runs = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/continuity/checks', headers });
  assert.equal(runs.statusCode, 200, runs.body);
  const findings = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/continuity/findings', headers });
  assert.equal(findings.statusCode, 200, findings.body);
});

test('continuity QC: vision findings parsed, billed, actions and pre-export check', async (t) => {
  const visionReply = JSON.stringify([
    { category: 'wardrobe', severity: 'high', title: '第 2 镜风衣颜色由橙色变白色', detail: '第 1 镜阿遥穿橙色风衣，第 2 镜变成白色外套。', suggestion: '只重画第 2 镜保持橙色风衣', scriptJustification: '' },
  ]);
  const provider = textStreamProvider(visionReply);
  const { app, headers, projectId, s1, s2, s3 } = await setup(t, { visionStreamFn: provider });
  // 1) Run check anchored at shot 1 (covers s1+s2+s3) - rule finding for s3 (no bindings) + vision finding (wardrobe).
  const res = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/continuity/checks', headers, payload: { scope: 'anchor', shotId: s2 } });
  assert.equal(res.statusCode, 201, res.body);
  const run = res.json();
  assert.equal(run.status, 'completed', JSON.stringify(run));
  assert.equal(run.visionUsed, true);
  assert.equal(run.checkedPairs, 1, 'only the pair with two media frames (s1-s2) is sent to vision; s3 has no frame');
  assert.equal(run.tokensIn, 900, 'one vision call billed 900 input tokens');
  assert.equal(run.costMinor, 11, 'cost = ceil((900 in + 120 out) * 10 / 1000) = 11');
  const wardrobe = run.findings.find((f) => f.category === 'wardrobe');
  assert.ok(wardrobe, 'wardrobe finding parsed: ' + JSON.stringify(run.findings.map((f) => f.title)));
  assert.equal(wardrobe.severity, 'high');
  assert.equal(wardrobe.shotANo, 1);
  assert.equal(wardrobe.shotBNo, 2);
  const lastCtx = provider.last;
  assert.ok(lastCtx && Array.isArray(lastCtx.context.messages), 'vision got transcript');
  const sysMsg = lastCtx.context.messages.find((m) => m.role === 'system');
  const sysTxt = typeof lastCtx.context.systemPrompt === 'string' && lastCtx.context.systemPrompt ? lastCtx.context.systemPrompt : (sysMsg ? (typeof sysMsg.content === 'string' ? sysMsg.content : JSON.stringify(sysMsg.content)) : '');
  assert.match(sysTxt, /穿帮质检员|JSON/, 'vision system prompt present: ' + sysTxt.slice(0, 80));
  const userMsg = lastCtx.context.messages.find((m) => m.role === 'user');
  const userJSON = JSON.stringify(userMsg);
  assert.match(userJSON, /"type":"image"/, 'vision call includes image blocks');
  assert.match(userJSON, /镜头 A/, 'vision prompt explains image order');

  // 2) story_intent action writes a confirmed plot memory
  const story = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/continuity/findings/' + wardrobe.id + '/actions', headers, payload: { action: 'story_intent', note: '剧情设定换装' } });
  assert.equal(story.statusCode, 200, story.body);
  assert.equal(story.json().finding.status, 'story_intent');
  assert.match(String(story.json().memoryKey), /镜·/);
  const mem = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/memory?category=plot', headers });
  const memItem = mem.json().items.find((m) => m.locked === true && m.status === 'confirmed');
  assert.ok(memItem, 'locked confirmed plot memory written');
  assert.match(String(memItem.content), /剧情需要/);

  // 3) ignore action
  const ignored = run.findings.find((f) => f.source === 'rule');
  assert.ok(ignored, 'rule finding exists for shot 3 missing bindings');
  const ig = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/continuity/findings/' + ignored.id + '/actions', headers, payload: { action: 'ignore' } });
  assert.equal(ig.json().finding.status, 'ignored');

  // 4) repair action creates a pending confirmation card (generate_image) that never auto-executes
  const rep = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/continuity/findings/' + wardrobe.id + '/actions', headers, payload: { action: 'repair' } });
  assert.equal(rep.statusCode, 200, rep.body);
  assert.equal(rep.json().finding.status, 'repairing');
  const actionId = rep.json().actionRequestId;
  assert.ok(actionId, 'repair created an action request id');
  const sysConv = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/conversations', headers });
  assert.ok(sysConv.json().conversations.some((c) => c.title === 'AI 质检与返修'), 'system QC conversation exists');
  assert.ok(rep.json().conversationId, 'repair action returns the QC conversationId for direct navigation');
  const actRow = (await app.inject({ method: 'GET', url: '/v1/conversations/' + rep.json().conversationId + '/actions', headers })).json();
  const actList = Array.isArray(actRow) ? actRow : (actRow.actions ?? []);
  assert.ok(actList.some((a) => a.id === actionId && a.status === 'pending' && a.toolName === 'generate_image'), 'pending generate_image card exists and never auto-executes: ' + JSON.stringify(actList.map((a) => [a.id, a.status])));

  // 5) pre-export check with no cut revision -> 400 CUT_REVISION_REQUIRED
  const preNoCut = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/pre-export-check', headers });
  assert.equal(preNoCut.statusCode, 400, preNoCut.body);

  // 6) create a cut revision with one clip and run pre-export check
  const revRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/cut/revisions', headers, payload: { fpsNum: 24, fpsDen: 1, note: '检查用', clips: [{ shotId: s2, mediaObjectId: 'media-c2', inFrame: 0, outFrame: 120 }], cues: [] } });
  assert.equal(revRes.statusCode, 201, 'cut revision created: ' + revRes.body);
  if (revRes && revRes.statusCode < 300) {
    const pre = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/pre-export-check', headers });
    assert.equal(pre.statusCode, 200, pre.body);
    const report = pre.json();
    assert.ok(Array.isArray(report.items) && report.items.length >= 6, 'pre-export items present');
    assert.ok(report.items.some((i) => i.id === 'clips'), 'clips item checked');
    assert.ok(report.items.some((i) => i.id === 'ffmpeg'), 'ffmpeg item checked');
    const fItem = report.items.find((i) => i.id === 'findings');
    assert.ok(fItem, 'findings item present');
    assert.equal(fItem.status, 'pass', 'all high findings were handled (story_intent + repair) so findings check passes: ' + JSON.stringify(fItem));
    assert.ok(report.items.some((i) => i.id === 'clips' && i.status === 'pass'), 'clips present with media');
    assert.ok(report.items.some((i) => i.id === 'subtitles' && i.status === 'warn'), 'no subtitles warns');
  }
});

test('review collab: annotation resolution, replies, repair request, video view, cut compare', async (t) => {
  const { app, db, headers, projectId, s1, s2 } = await setup(t);
  const cutShape = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/cut/revisions', headers, payload: { fpsNum: 24, fpsDen: 1, note: 'r1', clips: [{ shotId: s1, mediaObjectId: 'media-c1', inFrame: 0, outFrame: 120 }, { shotId: s2, mediaObjectId: 'media-c2', inFrame: 0, outFrame: 120 }], cues: [] } });
  assert.equal(cutShape.statusCode, 201, 'cut revision created for video view: ' + cutShape.body);
  // Annotation via existing review route (candidate annotation on s1/c1)
  const annRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/annotations', headers, payload: { scope: 'candidate', shotId: s1, candidateId: 'c1', sourceFrame: 10, body: '第 1 镜风衣下摆有穿帮，请修复', blocking: true } });
  assert.equal(annRes.statusCode, 201, annRes.body);
  const annId = annRes.json().annotation.id;
  // resolution side table
  const setRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/annotations/' + annId + '/resolution', headers, payload: { status: 'in_progress', note: '正在返修' } });
  assert.equal(setRes.statusCode, 200, setRes.body);
  assert.equal(setRes.json().resolution.status, 'in_progress');
  // reply
  const reply = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/annotations/' + annId + '/replies', headers, payload: { body: '已交 AI 重画' } });
  assert.equal(reply.statusCode, 201, reply.body);
  const listReplies = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/annotations/' + annId + '/replies', headers });
  assert.equal(listReplies.json().replies.length, 1);
  // collab state reflects resolution + counts
  const collab = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/collab', headers });
  assert.equal(collab.statusCode, 200, collab.body);
  assert.equal(collab.json().annotations[0].resolution, 'in_progress');
  assert.equal(collab.json().annotations[0].replyCount, 1);
  assert.equal(collab.json().counts.openBlocking, 1);
  // idempotent reply with same clientReplyId
  const rA = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/annotations/' + annId + '/replies', headers, payload: { body: '幂等回复测试', clientReplyId: 'crid-1' } });
  const rB = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/annotations/' + annId + '/replies', headers, payload: { body: '幂等回复测试', clientReplyId: 'crid-1' } });
  assert.equal(rA.statusCode, 201);
  assert.equal(rB.statusCode, 201);
  assert.equal(rB.json().replayed, true);
  const afterDup = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/annotations/' + annId + '/replies', headers });
  assert.equal(afterDup.json().replies.length, 2, 'duplicate clientReplyId stored once');
  // pre-export blocking reflects unresolved blocking annotation (in_progress still blocks; resolved unblocks)
  const preBlocked = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/pre-export-check', headers });
  assert.equal(preBlocked.statusCode, 200);
  assert.equal(preBlocked.json().items.find((i) => i.id === 'blocking').status, 'fail', 'in_progress blocking annotation still blocks export');
  // cut-scope annotation belongs to its owning clip
  const revIdEarly = cutShape.json().id ?? cutShape.json().revision?.id;
  const cutAnn = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/annotations', headers, payload: { scope: 'cut', cutRevisionId: revIdEarly, sequenceFrame: 130, body: '第 2 段粗剪画面跳帧', blocking: false } });
  assert.equal(cutAnn.statusCode, 201, cutAnn.body);
  const vvEarly = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/video-view?revisionId=' + revIdEarly, headers });
  assert.equal(vvEarly.json().clips[1].annotations.some((a) => a.id === cutAnn.json().annotation.id), true, 'cut annotation mapped into owning clip.annotations');
  const markerIds = vvEarly.json().markers.filter((m) => m.id === cutAnn.json().annotation.id);
  assert.equal(markerIds.length, 1, 'cut annotation appears exactly once on marker lane');
  // Dispatch a real repair request -> must produce a pending generate_image card and link to conversation
  const rrDispatch = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/repair-requests', headers, payload: { shotId: s1, annotationId: annId, body: '重画风衣下摆', autoDispatch: true } });
  assert.equal(rrDispatch.statusCode, 201, rrDispatch.body);
  const rrRec = rrDispatch.json().repairRequest;
  assert.equal(rrRec.status, 'dispatched');
  assert.ok(rrRec.actionRequestId, 'dispatched repair request created a real actionRequestId');
  assert.ok(rrRec.conversationId, 'dispatched repair request linked to QC conversation');
  // repair request + update status
  const rr = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/repair-requests', headers, payload: { shotId: s1, annotationId: annId, body: '重画第 1 镜风衣下摆' } });
  assert.equal(rr.statusCode, 201, rr.body);
  const repairId = rr.json().repairRequest.id;
  const patch = await app.inject({ method: 'PATCH', url: '/v1/projects/' + projectId + '/review/repair-requests/' + repairId, headers, payload: { status: 'dispatched', actionRequestId: 'act-x' } });
  assert.equal(patch.json().repairRequest.status, 'dispatched');
  const listRR = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/repair-requests', headers });
  assert.equal(listRR.json().repairRequests.length, 2, 'two repair requests (one auto-dispatched + one manual draft->dispatched) listed');
  // resolve annotation -> openBlocking drops to 0
  const resolved = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/review/annotations/' + annId + '/resolution', headers, payload: { status: 'resolved', note: '已修复' } });
  assert.equal(resolved.json().resolution.status, 'resolved');
  const collab2 = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/collab', headers });
  assert.equal(collab2.json().counts.openBlocking, 0);
  assert.equal(collab2.json().counts.resolved, 1);
  const preAfter = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/pre-export-check', headers });
  assert.equal(preAfter.json().items.find((i) => i.id === 'blocking').status, 'pass', 'blocking check passes after all blocking annotations resolved');
  // video-view & compare when a cut exists
  if (cutShape.statusCode < 300) {
    const revId = cutShape.json().id ?? cutShape.json().revision?.id ?? cutShape.json().revisionId;
    const vv = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/video-view?revisionId=' + revId, headers });
    assert.equal(vv.statusCode, 200, vv.body);
    const payload = vv.json();
    assert.equal(payload.clips.length, 2, 'video view has 2 clips');
    assert.ok(Array.isArray(payload.markers) && payload.markers.length >= 1, 'markers include annotation/findings');
    assert.equal(payload.clips[0].versions.length, 1, 'shot 1 clip exposes ready candidate versions for A/B');
    const cmp = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/review/compare?baseRevisionId=' + revId + '&targetRevisionId=' + revId, headers });
    assert.equal(cmp.statusCode, 200, cmp.body);
    assert.equal(cmp.json().sameTotalFrames, true);
    assert.equal(cmp.json().changedClips.length, 0);
  }
});
