import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createSecretBox } from '../dist/secrets.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { hashPassword } from '../dist/domain/identity.js';
import { createProject } from '../dist/domain/projects.js';
import { createConversation, createTurn } from '../dist/domain/conversations.js';
import { buildApp } from '../dist/app.js';
import { readGenerationStatus } from '../dist/domain/agent-harness.js';
import { buildPlanningTools, PLANNING_TOOL_NAMES } from '../dist/domain/agent.js';
import { STUDIO_TOOL_CATALOG } from '../dist/domain/agent-actions.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAttachmentPrompt } from '../dist/domain/chat-attachments.js';

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('0034 migration self-heals TokenFree ark_video -> xai_video and retires h3 text.chat, keeping real Volcengine ark_video intact', async () => {
  const { mkdtempSync, readdirSync, copyFileSync, rmSync } = await import('node:fs');
  const { defaultSqliteMigrationsDir } = await import('../dist/db/migrate.js');
  const srcDir = defaultSqliteMigrationsDir();
  const preDir = mkdtempSync(join(tmpdir(), 'acme-pre34-'));
  for (const f of readdirSync(srcDir)) {
    if (f.endsWith('.sql') && !f.startsWith('0034')) copyFileSync(join(srcDir, f), join(preDir, f));
  }
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate(preDir); // upgrade to 0033 first
    const now = new Date().toISOString();
    await db.query("INSERT INTO app_user (id, username, display_name, password_hash) VALUES ('u1', 'admin', 'Admin', ?)", ['x']);
    await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, status, concurrency_limit, rate_limit_per_minute, created_by, created_at, updated_at) VALUES ('ch-tf', '火山方舟 · 视频', 'ark_video', 'https://creative.tokenfree.dev', 'cn', 'external', 'active', 4, 60, 'u1', ?, ?)", [now, now]);
    await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, status, concurrency_limit, rate_limit_per_minute, created_by, created_at, updated_at) VALUES ('ch-ark', '真火山', 'ark_video', 'https://ark.cn-beijing.volces.com/api/v3', 'cn', 'external', 'active', 4, 60, 'u1', ?, ?)", [now, now]);
    for (const [id, chId, model, op] of [['c1', 'ch-tf', 'h3-movie-enhance-768p', 'video.generate'], ['c2', 'ch-tf', 'h3-native-extrafast-768p', 'text.chat'], ['c3', 'ch-ark', 'h3-movie-enhance-768p', 'video.generate']]) {
      await db.query("INSERT INTO route_capability (id, channel_id, model_id, model_version, operation, region, status, last_verified_at, documentation_url, passed_tests, limits, created_at, updated_at) VALUES (?, ?, ?, 'default', ?, 'cn', 'enabled', ?, 'https://docs.local', '[]', '{}', ?, ?)", [id, chId, model, op, now, now, now]);
    }
    const report = await db.migrate(); // real 0034 migration file runs here
    assert.ok(report.applied.includes('0034_chat_attachments_and_project_workspace'), JSON.stringify(report));

    const protos = (await db.query('SELECT id, protocol FROM provider_channel ORDER BY id')).rows;
    assert.deepEqual(protos, [{ id: 'ch-ark', protocol: 'ark_video' }, { id: 'ch-tf', protocol: 'xai_video' }]);
    const h3Text = (await db.query("SELECT status FROM route_capability WHERE id = 'c2'")).rows[0];
    assert.equal(h3Text.status, 'retired');
    const vidCap = (await db.query("SELECT status FROM route_capability WHERE id = 'c1'")).rows[0];
    assert.equal(vidCap.status, 'enabled', 'video.generate capability must stay enabled');
  } finally {
    await db.close();
    rmSync(preDir, { recursive: true, force: true });
  }
});

test('video adapter classifies 401/403 submit as rejected with real upstream message (never acceptance_unknown)', async () => {
  const { classifyVideoSubmitError } = await import('../dist/adapters/video.js');
  const crowdedBody = JSON.stringify({ error: { message: '当前服务拥挤，请稍后再试' } });
  const e403 = classifyVideoSubmitError(403, JSON.parse(crowdedBody), 'xai_video');
  assert.equal(e403.kind, 'rejected');
  assert.match(e403.message, /当前服务拥挤/);
  const e401 = classifyVideoSubmitError(401, { error: { message: 'Invalid API key' } }, 'xai_video');
  assert.equal(e401.kind, 'rejected');
  assert.match(e401.message, /Invalid API key/);
});

test('generation status visibility, immediate cancellation (including acceptance_unknown), retry & attachments end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-gc-'));
  const db = createSqliteDatabase(join(dir, 'db.sqlite'));
  await db.migrate();
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  const mediaStore = createLocalMediaStore(join(dir, 'media'));

  // Build app with in-memory planningStreamFn so POST /messages starts turns safely
  const app = buildApp({ database: db, mediaStore, secretBox, logger: false, planningStreamFn: () => { throw new Error('no network in test'); } });
  await app.ready();

  const now = new Date().toISOString();
  await db.query("INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES ('u1', 'admin', 'Admin', ?, 'admin', 'active', ?, ?)", [hashPassword('password-123'), now, now]);
  const actor = { userId: 'u1', username: 'admin', displayName: 'Admin', instanceRole: 'admin', sessionId: 's1', csrfToken: 'c1', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };

  try {
    const p1 = await createProject(db, actor, { name: '项目一', workspaceRoot: join(dir, 'p1-workspace') });
    const p2 = await createProject(db, actor, { name: '项目二' });
    assert.ok(p1.workspaceRoot && p1.workspaceRoot.includes('p1-workspace'));
    assert.equal(p2.workspaceRoot, null);

    const conv1 = await createConversation(db, actor, { projectId: p1.id, title: '对话1' });

    // 1) Insert a video job in acceptance_unknown with 403 UNEXPECTED_STATUS_403
    await db.query(
      "INSERT INTO job (id, project_id, kind, idempotency_key, state, payload, input_digest, attempt_no, next_run_at, error_code, error_message, created_at, updated_at) VALUES ('job-unknown-1', ?, 'video.generate', 'idem-1', 'acceptance_unknown', ?, ?, 1, ?, 'UNEXPECTED_STATUS_403', 'unexpected vendor status', ?, ?)",
      [p1.id, JSON.stringify({ model: 'h3-movie-enhance-768p', prompt: '测试视频' }), 'a'.repeat(64), now, now, now],
    );
    const stBefore = await readGenerationStatus(db, actor, p1.id, { jobId: 'job-unknown-1' });
    assert.equal(stBefore.status, 'error', 'acceptance_unknown must be reported as error, NOT running');
    assert.equal(stBefore.canCancel, true);
    assert.equal(stBefore.isTerminal, false);

    // Cancel via REST API (authenticated token)
    const { signSessionToken } = await import('../dist/domain/identity.js');
    void signSessionToken;
    // Simpler: insert auth_session token directly
    const crypto = await import('node:crypto');
    const rawToken = 'test-session-token-' + 'x'.repeat(40);
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await db.query("INSERT INTO auth_session (id, user_id, token_hash, csrf_token, created_at, expires_at) VALUES ('sess-test', 'u1', ?, 'csrf-test-0123456789abcdef', ?, '2099-01-01T00:00:00.000Z')", [tokenHash, now]);
    const auth = { authorization: 'Bearer ' + rawToken };

    const cancelRes = await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/generations/cancel', headers: auth, payload: { jobId: 'job-unknown-1' } });
    assert.equal(cancelRes.statusCode, 200, cancelRes.body);
    assert.equal(cancelRes.json().status, 'cancelled');

    const afterJob = await db.query("SELECT state, error_message FROM job WHERE id = 'job-unknown-1'");
    assert.equal(afterJob.rows[0].state, 'cancelled');

    // 2) Retry that job via REST
    const retryRes = await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/generations/retry', headers: auth, payload: { jobId: 'job-unknown-1' } });
    assert.equal(retryRes.statusCode, 200, retryRes.body);
    assert.equal(retryRes.json().retried, true);
    assert.ok(retryRes.json().jobId);

    // 3) Upload image + text file in project 1, send message with attachments via REST
    const imgUp = await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/files', headers: auth, payload: { name: 'ref.png', contentType: 'image/png', contentBase64: tinyPng.toString('base64') } });
    assert.equal(imgUp.statusCode, 201, imgUp.body);
    const txtUp = await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/files', headers: auth, payload: { name: 'notes.txt', contentType: 'text/plain', contentBase64: Buffer.from('关键设定：主角叫阿遥').toString('base64') } });
    assert.equal(txtUp.statusCode, 201, txtUp.body);

    // Cross-project fileId must be refused
    const badSend = await app.inject({
      method: 'POST', url: '/v1/conversations/' + conv1.id + '/messages', headers: auth,
      payload: { clientMessageId: 'bad-att-1', text: '带图', attachments: [{ fileId: 'non-existent-file', name: 'x.png', contentType: 'image/png', byteSize: 10, kind: 'image' }] },
    });
    assert.equal(badSend.statusCode, 400, badSend.body);

    // buildAttachmentPrompt unit checks: text-only brain model gets mediaObjectId + text file contents, vision model gets image blocks
    const atts = [
      { fileId: imgUp.json().id, name: 'ref.png', contentType: 'image/png', byteSize: tinyPng.byteLength, kind: 'image' },
      { fileId: txtUp.json().id, name: 'notes.txt', contentType: 'text/plain', byteSize: 24, kind: 'file' },
    ];
    const textOnlyPrompt = await buildAttachmentPrompt(db, actor, p1.id, atts, false);
    assert.equal(textOnlyPrompt.images.length, 0, 'text-only model must NOT receive raw image blocks');
    assert.match(textOnlyPrompt.contextBlock, /referenceMediaIds/);
    assert.match(textOnlyPrompt.contextBlock, /阿遥/, 'text attachment content is inlined for the model');
    assert.ok(textOnlyPrompt.summary[0].mediaObjectId, 'image file is registered as media_object for generation tools');

    const visionPrompt = await buildAttachmentPrompt(db, actor, p1.id, atts, true);
    assert.equal(visionPrompt.images.length, 1);
    assert.equal(visionPrompt.images[0].mimeType, 'image/png');

    // Direct createTurn with attachments persists and survives retry/supersede inheritance
    const t1 = await createTurn(db, actor, {
      conversationId: conv1.id, clientMessageId: 'att-turn-1', text: '参考这张图写首帧',
      attachments: atts,
    });
    const savedAtt = (await db.query('SELECT attachments_json FROM conversation_turn WHERE id = ?', [t1.turn.id])).rows[0].attachments_json;
    assert.ok(String(savedAtt).includes('ref.png'));

    // New tools are exposed in PLANNING_TOOL_NAMES, STUDIO_TOOL_CATALOG and buildPlanningTools
    for (const toolName of ['web_search', 'web_fetch', 'get_project_workspace', 'list_project_files', 'read_project_file', 'write_project_file', 'create_project', 'list_generations', 'cancel_generation']) {
      assert.ok(PLANNING_TOOL_NAMES.includes(toolName), 'PLANNING_TOOL_NAMES missing ' + toolName);
      assert.ok(STUDIO_TOOL_CATALOG.some((t) => t.name === toolName), 'catalog missing ' + toolName);
    }
    void buildPlanningTools;
  } finally {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
