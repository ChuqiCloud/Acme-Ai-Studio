import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createSecretBox } from '../dist/secrets.js';
import { hashPassword } from '../dist/domain/identity.js';
import { createChannel } from '../dist/domain/channels.js';
import { createProject } from '../dist/domain/projects.js';
import { createConversation, getPlanningConfig, resolveConfiguredPlanningSubscription } from '../dist/domain/conversations.js';
import { selectAgentModel, listAgentModelCandidates } from '../dist/domain/agent-model-setup.js';
import { decideActionRequest, executeWriteTool, readSkillDocuments, listActionRequests } from '../dist/domain/agent-actions.js';
import { STUDIO_TOOL_CATALOG } from '../dist/domain/agent-actions.js';
import { buildPlanningTools, PLANNING_TOOL_NAMES } from '../dist/domain/agent.js';

const box = createSecretBox(Buffer.alloc(32, 9));

async function makeUser(db, role, id) {
  const now = new Date().toISOString();
  await db.query(
    'INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, id, id, hashPassword('password-123'), role, 'active', now, now],
  );
  return { userId: id, username: id, displayName: id, instanceRole: role, sessionId: 's-' + id, csrfToken: 'csrf-' + id, sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
}

test('selectAgentModel provisions text.chat capability, rate, route classification and planning config', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const admin = await makeUser(db, 'admin', 'admin-1');
    const ch = await createChannel(db, admin, box, {
      name: 'DeepSeek', protocol: 'openai_compatible', baseUrl: 'https://api.deepseek.com/v1', region: 'cn',
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-test-brain-key-123456',
    });
    const before = await getPlanningConfig(db);
    assert.equal(before.modelId, null);

    const res = await selectAgentModel(db, admin, { channelId: ch.id, modelId: 'deepseek-chat' });
    assert.equal(res.modelId, 'deepseek-chat');
    assert.equal(res.config.limits.conversationCostLimitMinor > 0, true);
    assert.equal(res.config.limits.turnCostLimitMinor > 0, true);
    assert.equal(res.config.autoApprovePaid, false);

    const proj = await createProject(db, admin, { name: '测试项目', template: 'brand_film', aspect: '16:9' });
    const sub = await resolveConfiguredPlanningSubscription(db, proj.id);
    assert.equal(sub.paidAllowed, true, 'planning must be allowed after selectAgentModel: ' + String(sub.disabledReason));

    // Idempotent re-selection with the same model must not fail on unique constraints
    const again = await selectAgentModel(db, admin, { channelId: ch.id, modelId: 'deepseek-chat' });
    assert.equal(again.modelId, 'deepseek-chat');

    const opts = await listAgentModelCandidates(db);
    assert.ok(opts.candidates.some((c) => c.modelId === 'deepseek-chat' && c.alreadyConfigured));
  } finally {
    await db.close();
  }
});

test('Agent write tools persist scripts, episodes, scenes, shots and assets; paid image requires confirmation unless approved', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const admin = await makeUser(db, 'admin', 'admin-2');
    const member = await makeUser(db, 'member', 'member-2');
    const proj = await createProject(db, admin, { name: '短片项目', template: 'comic_drama', aspect: '16:9' });
    // Give member content_write membership via project_member directly
    await db.query("UPDATE project_member SET role = 'editor' WHERE project_id = ? AND user_id = ?", [proj.id, member.userId]).catch(() => undefined);
    const ch = await createChannel(db, admin, box, {
      name: 'Ark', protocol: 'openai_compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', region: 'cn',
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-test-ark-key-123456',
    });
    await selectAgentModel(db, admin, { channelId: ch.id, modelId: 'deepseek-chat' });
    const conv = await createConversation(db, admin, { projectId: proj.id, title: '全流程' });

    const ep = await executeWriteTool(db, admin, conv.id, 'create_episode', { title: '第一集' });
    assert.equal(ep.created, true);
    const sc = await executeWriteTool(db, admin, conv.id, 'create_scene', { title: '雨夜街口', location: '街口', timeOfDay: '夜' });
    assert.equal(sc.created, true);
    const scr = await executeWriteTool(db, admin, conv.id, 'save_script', { title: 'v1', text: '夜雨，霓虹闪烁。\n\n少女推门而入。' });
    assert.equal(scr.saved, true);
    assert.equal(scr.paragraphCount, 2);

    const shots = await executeWriteTool(db, admin, conv.id, 'create_shots', {
      shots: [{ title: '镜1 全景', shotSize: '全景', durationSeconds: 4 }, { title: '镜2 近景', shotSize: '近景', durationSeconds: 3 }],
    });
    assert.equal(shots.count, 2);

    const asset = await executeWriteTool(db, admin, conv.id, 'create_asset', { kind: 'character', name: '阿遥', description: '橘色外套' });
    assert.equal(asset.created, true);

    // Paid image tool helper: createActionRequest + user decision; member cannot approve without content_write? member is editor (content_write allowed)
    const { createActionRequest } = await import('../dist/domain/agent-actions.js');
    const req = await createActionRequest(db, {
      conversationId: conv.id, projectId: proj.id, actorUserId: admin.userId, toolName: 'generate_image',
      args: { prompt: '橘色外套少女，霓虹雨夜', modelId: 'nonexistent-model-xyz' },
    });
    assert.equal(req.status, 'pending');
    // Cancel path must never call upstream and is idempotent
    const cancelled = await decideActionRequest(db, admin, conv.id, req.id, 'cancel');
    assert.equal(cancelled.status, 'cancelled');
    const againCancel = await decideActionRequest(db, admin, conv.id, req.id, 'approve');
    assert.equal(againCancel.status, 'cancelled', 'cancelled request must never execute even if approved afterwards');
    const list = await listActionRequests(db, admin, conv.id);
    assert.equal(list.length, 1);

    // Skill docs return builtin Markdown instructions
    const docs = await readSkillDocuments(db, admin, { packageId: 'builtin.board' });
    assert.equal(docs.skills.length, 1);
    assert.ok(String(docs.skills[0].instructions).includes('分镜'));
    assert.ok(STUDIO_TOOL_CATALOG.length >= 24);

    // buildPlanningTools exposes the full workflow tools (read-only + write + paid + docs)
    const toolCtx = {
      db, actor: admin,
      conversation: conv,
      turn: { id: 't-test' },
      routeId: 'deepseek-chat:default:text.chat',
      limits: { maxToolCallsPerTurn: 40 },
      toolCalls: { count: 0, blocked: 0 },
      auditDetailMode: 'codes_only',
      emit: async () => {},
    };
    const tools = buildPlanningTools(toolCtx);
    const names = tools.map((t) => t.name);
    for (const expected of [...PLANNING_TOOL_NAMES, 'save_script', 'create_shots', 'generate_image', 'generate_video', 'read_skill_doc']) {
      assert.ok(names.includes(expected), 'missing tool ' + expected);
    }
    void member;
  } finally {
    await db.close();
  }
});
