import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createSecretBox } from '../dist/secrets.js';
import { hashPassword } from '../dist/domain/identity.js';
import { createChannel, listCapabilities } from '../dist/domain/channels.js';
import { createProject } from '../dist/domain/projects.js';
import { setProjectPolicy } from '../dist/domain/egress.js';
import { createConversation, createTurn, getPlanningConfig, updatePlanningConfig } from '../dist/domain/conversations.js';
import {
  STUDIO_TOOL_CATALOG, createActionRequest, decideActionRequest, executeWriteTool,
  listActionRequests, readSkillDocuments, runPaidGeneration,
} from '../dist/domain/agent-actions.js';
import { buildPlanningSystemPrompt, buildPlanningTools, PLANNING_TOOL_NAMES } from '../dist/domain/agent.js';
import { HARNESS_SKILLS, listHarnessSkills, findHarnessSkill } from '../dist/domain/harness-skills.js';
import {
  HARNESS_CONFIG_TOOL_NAMES, assertInstanceAdmin, classifyScreenplayParagraph,
  describeSelfIdentityForPrompt, discoverModelsForAgent, executeHarnessConfigAction,
  isSameOriginBaseUrl, listProviderChannelsForAgent, prepareHarnessConfigAction,
  readAgentSelfConfig, readGenerationStatus, requiresHumanConfirmation,
  runDelegatedTextModel, scrubSecretsInValue, stripSensitiveArgs, safeOriginOf,
} from '../dist/domain/agent-harness.js';

const box = createSecretBox(Buffer.alloc(32, 19));

async function makeUser(db, role, id) {
  const now = new Date().toISOString();
  await db.query(
    'INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, id, id, hashPassword('password-123'), role, 'active', now, now],
  );
  return { userId: id, username: id, displayName: id, instanceRole: role, sessionId: 's-' + id, csrfToken: 'csrf-' + id, sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
}

async function withDb(fn) {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

const turnSeqMap = new Map();
async function makeToolCtx(db, admin, conv, turnLabel, extra = {}) {
  const seq = (turnSeqMap.get(conv.id) ?? 0) + 1;
  turnSeqMap.set(conv.id, seq);
  const { turn } = await createTurn(db, admin, { conversationId: conv.id, clientMessageId: 'cli-' + turnLabel + '-' + seq, text: '测试回合 ' + turnLabel });
  return {
    db, actor: admin, conversation: conv, turn,
    routeId: 'test:text.chat', limits: { maxToolCallsPerTurn: 40 },
    toolCalls: { count: 0, blocked: 0 }, auditDetailMode: 'codes_only',
    emit: async () => {}, ...extra,
  };
}

function findPlanningTool(ctx, name) {
  const found = buildPlanningTools(ctx).find((t) => t.name === name);
  assert.ok(found, 'planning tool not found: ' + name);
  return found;
}

test('catalog, PLANNING_TOOL_NAMES and buildPlanningTools expose all 12 harness tools + 4 built-in skills', async () => {
  await withDb(async (db) => {
    const admin = await makeUser(db, 'admin', 'h-admin');
    const proj = await createProject(db, admin, { name: '目录校验', template: 'comic_drama', aspect: '16:9' });
    const conv = await createConversation(db, admin, { projectId: proj.id, title: 'harness' });
    assert.equal(HARNESS_SKILLS.length, 11);
    assert.equal(listHarnessSkills().length, 11);
    assert.equal(findHarnessSkill('builtin.model-ops')?.packageId, 'builtin.model-ops');
    assert.equal(findHarnessSkill('builtin.no-such'), undefined);
    assert.ok(STUDIO_TOOL_CATALOG.length >= 36);
    const catalogNames = new Set(STUDIO_TOOL_CATALOG.map((t) => t.name));

    const newTools = [
      'get_agent_self_config', 'list_provider_channels', 'discover_provider_models',
      'configure_provider_channel', 'enable_model_capability', 'set_agent_brain_model', 'update_agent_settings',
      'call_text_model', 'check_generation_status', 'render_screenplay_flow', 'create_rough_cut', 'start_render_export',
    ];
    for (const name of newTools) {
      assert.ok(PLANNING_TOOL_NAMES.includes(name), 'PLANNING_TOOL_NAMES missing ' + name);
      assert.ok(catalogNames.has(name), 'STUDIO_TOOL_CATALOG missing ' + name);
    }
    for (const t of HARNESS_CONFIG_TOOL_NAMES) assert.ok(requiresHumanConfirmation(t));
    assert.ok(requiresHumanConfirmation('generate_image'));
    assert.ok(requiresHumanConfirmation('generate_video'));
    assert.ok(!requiresHumanConfirmation('save_script'));

    const ctx = await makeToolCtx(db, admin, conv, 'turn-cat');
    const planning = buildPlanningTools(ctx);
    for (const name of newTools) {
      assert.ok(planning.some((t) => t.name === name), 'buildPlanningTools missing ' + name);
    }
    for (const name of PLANNING_TOOL_NAMES) {
      assert.ok(planning.some((t) => t.name === name), 'PLANNING_TOOL_NAMES entry missing in buildPlanningTools: ' + name);
    }

    const self = await readAgentSelfConfig(db, admin, conv.id);
    assert.equal(self.brain.configured, false);
    assert.equal(self.policy.isInstanceAdmin, true);
    const limits = (await getPlanningConfig(db)).limits;
    const prompt = describeSelfIdentityForPrompt(self, limits, false);
    assert.ok(prompt.includes('当前大脑身份'));
    assert.ok(prompt.includes('自我认知'));
    const sys = buildPlanningSystemPrompt({}, limits, { selfIdentity: prompt, capabilitySummary: '【实例渠道摘要】' });
    assert.ok(sys.includes('当前大脑身份'));
    assert.ok(sys.includes('【实例渠道摘要】'));

    const listed = await readSkillDocuments(db, admin, {});
    assert.equal(listed.skills.length, 17);
    assert.equal(listed.skills.filter((s) => s.harnessBuiltin === true).length, 11);
    const doc = await readSkillDocuments(db, admin, { packageId: 'builtin.model-ops' });
    assert.equal(doc.skills.length, 1);
    assert.equal(doc.skills[0].harnessBuiltin, true);
    assert.ok(String(doc.skills[0].instructions).includes('渠道'));
    await assert.rejects(readSkillDocuments(db, admin, { packageId: 'builtin.nonexistent' }), (err) => err.code === 'NOT_FOUND');
  });
});

test('secret hygiene, origin comparison, admin gate and screenplay paragraph classification', async () => {
  const secret = 'sk-live-ABCDEFGHIJKLMNOPQRSTUVWX123456';
  const scrubbed = scrubSecretsInValue({ nested: [{ authorization: 'Bearer ' + secret, note: 'echo ' + secret }], apiKey: secret });
  assert.ok(!JSON.stringify(scrubbed).includes(secret));
  assert.equal(scrubbed.apiKey, '[redacted]');

  const stripped = stripSensitiveArgs({ channelId: 'c1', apiKey: secret, password: 'x', nested: { token: 't', credential: 'c', ok: 1 }, arr: [{ secret: 's' }] });
  assert.deepEqual(stripped, { channelId: 'c1', nested: { ok: 1 }, arr: [{}] });

  assert.equal(safeOriginOf('https://api.example.com/v1'), 'https://api.example.com');
  assert.equal(isSameOriginBaseUrl('https://api.example.com/v1', 'https://api.example.com/v2/chat'), true);
  assert.equal(isSameOriginBaseUrl('https://api.example.com/v1', 'https://evil.example.com/v1'), false);
  assert.equal(isSameOriginBaseUrl('https://api.example.com/v1', 'https://api.example.com:8443/v1'), false);

  assert.equal(classifyScreenplayParagraph('1. 内景 咖啡馆 · 日', 1).kind, 'scene_heading');
  assert.equal(classifyScreenplayParagraph('第2场 天台夜雨', 2).kind, 'scene_heading');
  assert.equal(classifyScreenplayParagraph('切至：', 3).kind, 'transition');
  assert.equal(classifyScreenplayParagraph('（压低声音）', 4).kind, 'parenthetical');
  const dlg = classifyScreenplayParagraph('阿遥：你终于来了。', 5);
  assert.equal(dlg.kind, 'dialogue');
  assert.equal(dlg.speaker, '阿遥');
  assert.equal(dlg.text, '你终于来了。');
  assert.equal(classifyScreenplayParagraph('他说：今天天气很好，我们出去走走吧', 6).kind, 'paragraph');
  assert.equal(classifyScreenplayParagraph('△霓虹在积水里碎成光斑', 7).kind, 'action');

  await withDb(async (db) => {
    const member = await makeUser(db, 'member', 'm-h');
    assert.throws(() => assertInstanceAdmin(member), (err) => err.code === 'FORBIDDEN' && err.details.code === 'ADMIN_REQUIRED');
    await assert.rejects(prepareHarnessConfigAction(db, member, 'update_agent_settings', { autoApprovePaid: true }), (err) => err.code === 'FORBIDDEN');
  });
});

test('config prepare/confirm-card lifecycle: keys never touch args/result/messages and domain change requires new key', async () => {
  await withDb(async (db) => {
    const admin = await makeUser(db, 'admin', 'cfg-admin');
    const proj = await createProject(db, admin, { name: '配置项目', template: 'brand_film', aspect: '16:9' });
    const conv = await createConversation(db, admin, { projectId: proj.id, title: '自主配置' });
    const firstKey = 'sk-first-1111222233334444555566667777';
    const secondKey = 'sk-second-999988887777666655554444';

    await assert.rejects(
      prepareHarnessConfigAction(db, admin, 'configure_provider_channel', { name: 'X', protocol: 'openai_compatible', baseUrl: 'https://api.x.test/v1', apiKey: firstKey }),
      (err) => err.details?.code === 'KEY_IN_TOOL_ARGS_FORBIDDEN' && !err.message.includes(firstKey),
    );

    const cards = [];
    const emitted = [];
    const toolCtx = await makeToolCtx(db, admin, conv, 'turn-cfg', { cards, secretBox: box, emit: async (type, payload) => { emitted.push({ type, payload }); } });
    const cfgTool = findPlanningTool(toolCtx, 'configure_provider_channel');
    const prep = await cfgTool.execute('tc-1', { name: 'DeepSeek Harness', protocol: 'openai_compatible', baseUrl: 'https://api.deepseek.com/v1', region: 'cn', needApiKey: true });
    assert.equal(prep.isError ?? false, false, JSON.stringify(prep));
    const toolOut = JSON.parse(prep.content.map((c) => c.text ?? '').join(''));
    assert.equal(toolOut.needsConfirmation, true);
    assert.equal(toolOut.needsApiKey, true);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].type, 'action_card');
    assert.equal(cards[0].actionId, toolOut.actionId);
    assert.ok(emitted.some((e) => e.type === 'action_requested'));

    const beforeChannels = await listProviderChannelsForAgent(db, admin, proj.id);
    assert.equal(beforeChannels.channels.length, 0);

    const approved = await decideActionRequest(db, admin, conv.id, toolOut.actionId, 'approve', undefined, box, firstKey);
    assert.equal(approved.status, 'executed', approved.errorMessage ?? '');
    const chId = approved.result.channel.channelId;
    assert.equal(approved.result.keyUpdated, true);
    assert.equal(approved.result.channel.hasApiKey, true);
    assert.ok(!JSON.stringify(approved).includes(firstKey));

    const rawActions = await db.query('SELECT * FROM agent_action_request WHERE id = ?', [toolOut.actionId]);
    const rawMsgs = await db.query('SELECT * FROM conversation_message WHERE conversation_id = ?', [conv.id]);
    const rawAudit = await db.query('SELECT * FROM agent_tool_audit WHERE conversation_id = ?', [conv.id]);
    const rawEvents = await db.query('SELECT * FROM conversation_event WHERE conversation_id = ?', [conv.id]);
    for (const r of [...rawActions.rows, ...rawMsgs.rows, ...rawAudit.rows, ...rawEvents.rows]) {
      assert.ok(!JSON.stringify(r).includes(firstKey), 'database row leaked key');
    }

    const again = await decideActionRequest(db, admin, conv.id, toolOut.actionId, 'approve', undefined, box, firstKey);
    assert.equal(again.status, 'executed');
    assert.equal(again.id, toolOut.actionId);
    assert.equal((await listProviderChannelsForAgent(db, admin, proj.id)).channels.length, 1);

    const sameOriginPrep = await prepareHarnessConfigAction(db, admin, 'configure_provider_channel', { channelId: chId, baseUrl: 'https://api.deepseek.com/beta' });
    assert.equal(sameOriginPrep.needsApiKey, false);
    const sameOut = await executeHarnessConfigAction(db, box, admin, proj.id, 'configure_provider_channel', sameOriginPrep.args);
    assert.equal(sameOut.result.keyUpdated, false);

    const crossPrep = await prepareHarnessConfigAction(db, admin, 'configure_provider_channel', { channelId: chId, baseUrl: 'https://other-host.example.com/v1' });
    assert.equal(crossPrep.needsApiKey, true);
    assert.equal(crossPrep.args.originChanged, true);
    await assert.rejects(
      executeHarnessConfigAction(db, box, admin, proj.id, 'configure_provider_channel', crossPrep.args),
      (err) => err.details?.code === 'NEW_KEY_REQUIRED_FOR_NEW_ORIGIN',
    );
    const crossOut = await executeHarnessConfigAction(db, box, admin, proj.id, 'configure_provider_channel', crossPrep.args, secondKey);
    assert.equal(crossOut.result.keyUpdated, true);
    assert.ok(!JSON.stringify(crossOut).includes(secondKey));
  });
});

test('enable_model_capability validates protocol boundaries, creates route + rate, and set_agent_brain_model switches brain', async () => {
  await withDb(async (db) => {
    const admin = await makeUser(db, 'admin', 'cap-admin');
    const proj = await createProject(db, admin, { name: '能力项目', template: 'comic_drama', aspect: '16:9' });
    const conv = await createConversation(db, admin, { projectId: proj.id, title: '能力' });
    const ch = await createChannel(db, admin, box, {
      name: '兼容文本渠道', protocol: 'openai_compatible', baseUrl: 'https://openai-compat.example.com/v1',
      region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-cap-1234567890abcdef1234567890',
    });

    await assert.rejects(
      prepareHarnessConfigAction(db, admin, 'enable_model_capability', { channelId: ch.id, modelId: 'sora-2', operation: 'video.generate' }),
      (err) => err.details?.code === 'PROTOCOL_CAPABILITY_MISMATCH',
    );

    const prepCap = await prepareHarnessConfigAction(db, admin, 'enable_model_capability', {
      channelId: ch.id,
      models: [
        { modelId: 'gpt-sub-1', operation: 'text.chat', unitAmount: 5 },
        { modelId: 'img-1', operation: 'image.generate', unitAmount: 20 },
        { modelId: 'img-ref-1', operation: 'image.reference', unitAmount: 25 },
      ],
    });
    const execCap = await executeHarnessConfigAction(db, box, admin, proj.id, prepCap.toolName, prepCap.args);
    assert.equal(execCap.result.models.length, 3);
    const caps = await listCapabilities(db, { channelId: ch.id });
    const imgCap = caps.find((c) => c.operation === 'image.generate');
    assert.ok(imgCap.passedTests.includes('text_to_image'));
    assert.ok(!imgCap.passedTests.includes('param:size'));
    const refCap = caps.find((c) => c.operation === 'image.reference');
    assert.equal(refCap.limits.maxReferences, 4);
    assert.ok(!refCap.passedTests.includes('param:variants'));

    const prepBrain = await prepareHarnessConfigAction(db, admin, 'set_agent_brain_model', { channelId: ch.id, modelId: 'gpt-sub-1' });
    const req = await createActionRequest(db, {
      conversationId: conv.id, projectId: proj.id, actorUserId: admin.userId, toolName: prepBrain.toolName, args: prepBrain.args,
    });
    assert.equal(req.status, 'pending');
    const decided = await decideActionRequest(db, admin, conv.id, req.id, 'approve', undefined, box);
    assert.equal(decided.status, 'executed', decided.errorMessage ?? '');
    assert.equal(decided.result.modelId, 'gpt-sub-1');
    const self = await readAgentSelfConfig(db, admin, conv.id);
    assert.equal(self.brain.modelId, 'gpt-sub-1');
    assert.equal(self.brain.channel.channelName, '兼容文本渠道');

    const noKeyCh = await createChannel(db, admin, box, {
      name: '无Key渠道', protocol: 'anthropic_compatible', baseUrl: 'https://anthropic.example.com', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 10,
    });
    const keyPrep = await prepareHarnessConfigAction(db, admin, 'set_agent_brain_model', { channelId: noKeyCh.id, modelId: 'claude-sub' });
    assert.equal(keyPrep.toolName, 'configure_provider_channel');
    assert.equal(keyPrep.needsApiKey, true);
    assert.equal(keyPrep.args.pendingBrainSwitch.modelId, 'claude-sub');

    const prepSettings = await prepareHarnessConfigAction(db, admin, 'update_agent_settings', { autoApprovePaid: true, maxToolCallsPerTurn: 55 });
    const settingsReq = await createActionRequest(db, {
      conversationId: conv.id, projectId: proj.id, actorUserId: admin.userId, toolName: prepSettings.toolName, args: prepSettings.args,
    });
    assert.equal((await getPlanningConfig(db)).autoApprovePaid, false);
    const setDone = await decideActionRequest(db, admin, conv.id, settingsReq.id, 'approve', undefined, box);
    assert.equal(setDone.status, 'executed', setDone.errorMessage ?? '');
    assert.equal((await getPlanningConfig(db)).autoApprovePaid, true);
    assert.equal((await getPlanningConfig(db)).limits.maxToolCallsPerTurn, 55);

    await setProjectPolicy(db, admin, { projectId: proj.id, egressPolicy: 'internal_only' });
    const listed = await listProviderChannelsForAgent(db, admin, proj.id);
    const chView = listed.channels.find((c) => c.channelId === ch.id);
    assert.equal(chView.blockedByProjectEgress, true);
    assert.ok(!JSON.stringify(listed).includes('sk-cap-1234567890abcdef1234567890'));
  });
});

test('discoverModelsForAgent: keyless channel asks for card, bare baseUrl rejected, stored key calls upstream /models', async () => {
  await withDb(async (db) => {
    const admin = await makeUser(db, 'admin', 'disc-admin');
    const proj = await createProject(db, admin, { name: '发现项目', template: 'brand_film', aspect: '16:9' });
    const noKey = await createChannel(db, admin, box, {
      name: '待配Key', protocol: 'openai_compatible', baseUrl: 'https://no-key.example.com/v1', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 10,
    });
    const r1 = await discoverModelsForAgent(db, box, admin, proj.id, { channelId: noKey.id });
    assert.equal(r1.needsKey, true);

    await assert.rejects(
      discoverModelsForAgent(db, box, admin, proj.id, { baseUrl: 'https://bare.example.com/v1' }),
      (err) => err.details?.code === 'KEY_INPUT_REQUIRES_CARD',
    );

    const withKey = await createChannel(db, admin, box, {
      name: '有Key', protocol: 'openai_compatible', baseUrl: 'https://models.example.com/v1', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 10,
      apiKey: 'sk-discovery-key-abcdefgh12345678',
    });
    const seen = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      seen.push({ url: String(url), auth: opts?.headers?.authorization });
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'dall-e-3' }, { id: 'sora-1' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const res = await discoverModelsForAgent(db, box, admin, proj.id, { channelId: withKey.id });
      assert.equal(res.models.length, 3);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].auth, 'Bearer sk-discovery-key-abcdefgh12345678');
      assert.ok(!JSON.stringify(res).includes('sk-discovery-key-abcdefgh12345678'));
      await setProjectPolicy(db, admin, { projectId: proj.id, egressPolicy: 'internal_only' });
      await assert.rejects(
        discoverModelsForAgent(db, box, admin, proj.id, { channelId: withKey.id }),
        (err) => err.details?.code === 'EGRESS_BLOCKED',
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('runDelegatedTextModel calls OpenAI-compatible child model via SSE with in-memory key and enforces budget + egress', async () => {
  const secret = 'sk-child-delegation-abcdef1234567890';
  const upstreamAuth = [];
  const upstreamBodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      upstreamAuth.push(req.headers.authorization);
      upstreamBodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const chunk1 = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'child-llm', choices: [{ index: 0, delta: { role: 'assistant', content: '子模型结论：' }, finish_reason: null }] };
      const chunk2 = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'child-llm', choices: [{ index: 0, delta: { content: '建议强化悬念' }, finish_reason: null }] };
      const chunk3 = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'child-llm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 } };
      res.write('data: ' + JSON.stringify(chunk1) + '\n\n');
      res.write('data: ' + JSON.stringify(chunk2) + '\n\n');
      res.write('data: ' + JSON.stringify(chunk3) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await withDb(async (db) => {
      const admin = await makeUser(db, 'admin', 'dlg-admin');
      const proj = await createProject(db, admin, { name: '委派项目', template: 'comic_drama', aspect: '16:9' });
      const conv = await createConversation(db, admin, { projectId: proj.id, title: '委派' });
      await updatePlanningConfig(db, admin, { conversationCostLimitMinor: 5000, turnCostLimitMinor: 1000 });
      const ch = await createChannel(db, admin, box, {
        name: '子模型渠道', protocol: 'openai_compatible', baseUrl: 'internal://127.0.0.1:' + port + '/v1', region: 'cn',
        concurrencyLimit: 1, rateLimitPerMinute: 60, apiKey: secret,
      });
      const prep = await prepareHarnessConfigAction(db, admin, 'enable_model_capability', {
        channelId: ch.id, models: [{ modelId: 'child-llm', operation: 'text.chat', unitAmount: 10 }],
      });
      await executeHarnessConfigAction(db, box, admin, proj.id, prep.toolName, prep.args);

      const res = await runDelegatedTextModel(db, box, admin, conv.id, { modelId: 'child-llm', prompt: '请审稿这场戏' });
      assert.equal(res.text, '子模型结论：建议强化悬念');
      assert.equal(res.tokensIn, 120);
      assert.equal(res.tokensOut, 80);
      assert.equal(res.costMinor, 2);
      assert.equal(res.modelId, 'child-llm');
      assert.equal(upstreamAuth[0], 'Bearer ' + secret);
      assert.ok(!JSON.stringify(res).includes(secret));
      assert.ok(!upstreamBodies[0].includes(secret));

      await assert.rejects(
        runDelegatedTextModel(db, box, admin, conv.id, { modelId: 'child-llm', prompt: 'x', turnSpentMinor: 1e9 }),
        (err) => err.details?.code === 'PLANNING_TURN_LIMIT_REACHED',
      );

      // Dedicated external-zone channel is blocked for an internal_only project before any network call.
      const extCh = await createChannel(db, admin, box, {
        name: '外部子模型', protocol: 'openai_compatible', baseUrl: 'https://external-sub.example.com/v1', region: 'cn',
        concurrencyLimit: 1, rateLimitPerMinute: 60, apiKey: 'sk-ext-sub-1234567890abcdef',
      });
      await executeHarnessConfigAction(db, box, admin, proj.id, 'enable_model_capability', {
        channelId: extCh.id, models: [{ modelId: 'ext-llm', operation: 'text.chat', unitAmount: 10 }],
      });
      await setProjectPolicy(db, admin, { projectId: proj.id, egressPolicy: 'internal_only' });
      await assert.rejects(
        runDelegatedTextModel(db, box, admin, conv.id, { modelId: 'ext-llm', channelId: extCh.id, prompt: 'x' }),
        (err) => err.details?.code === 'EGRESS_BLOCKED' || err.code === 'FORBIDDEN',
      );
      // Meanwhile the internal:// child model on 127.0.0.1 IS allowed under internal_only.
      const allowedInternal = await runDelegatedTextModel(db, box, admin, conv.id, { modelId: 'child-llm', channelId: ch.id, prompt: '内网渠道仍可用' });
      assert.equal(allowedInternal.text, '子模型结论：建议强化悬念');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runPaidGeneration image adapts unverified size/negativePrompt/variants and readGenerationStatus queries work', async () => {
  await withDb(async (db) => {
    const admin = await makeUser(db, 'admin', 'gen-admin');
    const proj = await createProject(db, admin, { name: '生图参数自适应', template: 'comic_drama', aspect: '16:9' });
    const conv = await createConversation(db, admin, { projectId: proj.id, title: '生图' });
    const ch = await createChannel(db, admin, box, {
      name: '生图渠道', protocol: 'openai_compatible', baseUrl: 'https://images.example.com/v1', region: 'cn',
      concurrencyLimit: 1, rateLimitPerMinute: 60, apiKey: 'sk-image-gen-1234567890abcdef',
    });
    const prep = await prepareHarnessConfigAction(db, admin, 'enable_model_capability', {
      channelId: ch.id, models: [{ modelId: 'flux-img-1', operation: 'image.generate', unitAmount: 20 }],
    });
    await executeHarnessConfigAction(db, box, admin, proj.id, prep.toolName, prep.args);

    const out = await runPaidGeneration(db, admin, proj.id, 'generate_image', {
      prompt: '雨夜霓虹下的少女背影', modelId: 'flux-img-1', size: '1024x1024', negativePrompt: '模糊', candidates: 4,
    });
    assert.equal(out.submitted, true, JSON.stringify(out));
    assert.equal(out.candidateCount, 1);
    assert.ok(Array.isArray(out.adjustments) && out.adjustments.length >= 2, JSON.stringify(out.adjustments));

    const act = await createActionRequest(db, { conversationId: conv.id, projectId: proj.id, actorUserId: admin.userId, toolName: 'generate_image', args: { prompt: '取消测试' } });
    const cancelled = await decideActionRequest(db, admin, conv.id, act.id, 'cancel');
    assert.equal(cancelled.status, 'cancelled');
    const laterApprove = await decideActionRequest(db, admin, conv.id, act.id, 'approve');
    assert.equal(laterApprove.status, 'cancelled');

    const status = await readGenerationStatus(db, admin, proj.id, { generationId: out.generationId });
    assert.equal(status.kind, 'image');
    assert.equal(status.generationId, out.generationId);
    assert.ok(['pending', 'running', 'succeeded', 'partial', 'failed'].includes(String(status.status)));

    await assert.rejects(readGenerationStatus(db, admin, proj.id, {}), /generationId|jobId/);
    void listActionRequests;
  });
});

test('screenplay flow card, rough cut creation and package export via tools', async () => {
  await withDb(async (db) => {
    const admin = await makeUser(db, 'admin', 'sf-admin');
    const proj = await createProject(db, admin, { name: '剧本流程', template: 'comic_drama', aspect: '16:9' });
    const conv = await createConversation(db, admin, { projectId: proj.id, title: '剧本流' });

    const cutCtx = await makeToolCtx(db, admin, conv, 't-1');
    const cutResEmpty = await findPlanningTool(cutCtx, 'create_rough_cut').execute('c0', {});
    assert.equal(cutResEmpty.isError, true, 'empty project rough cut must return isError');

    await executeWriteTool(db, admin, conv.id, 'create_episode', { title: '第一集' });
    await executeWriteTool(db, admin, conv.id, 'save_script', {
      title: '第1集 v1',
      text: '1. 内景 咖啡馆 · 夜\n\n△窗外下着大雨。\n\n（低声）\n\n阿遥：东西带来了吗？\n\n切至：',
    });
    await executeWriteTool(db, admin, conv.id, 'create_shots', {
      shots: [
        { title: '镜1 全景咖啡馆', shotSize: '全景', durationSeconds: 4 },
        { title: '镜2 特写阿遥', shotSize: '特写', durationSeconds: 3 },
      ],
    });
    await executeWriteTool(db, admin, conv.id, 'create_asset', { kind: 'character', name: '阿遥', description: '短发侦探' });

    const ctx = await makeToolCtx(db, admin, conv, 't-2');
    const sfOut = await findPlanningTool(ctx, 'render_screenplay_flow').execute('c1', {});
    assert.equal(sfOut.isError ?? false, false);
    assert.ok(ctx.screenplayCard, 'render_screenplay_flow sets ctx.screenplayCard');
    const card = ctx.screenplayCard;
    assert.equal(card.type, 'screenplay_flow');
    assert.equal(card.stages.length, 7);
    assert.equal(card.stages[0].done, true);
    assert.equal(card.stages[1].done, true);
    assert.equal(card.totalShotCount, 2);
    assert.equal(card.shots.length, 2);
    assert.deepEqual(card.script.paragraphs.map((p) => p.kind), ['scene_heading', 'action', 'parenthetical', 'dialogue', 'transition']);

    const cutOut = await findPlanningTool(ctx, 'create_rough_cut').execute('c2', { note: '第一版粗剪' });
    assert.equal(cutOut.isError ?? false, false, JSON.stringify(cutOut));
    assert.equal(cutOut.details.created, true);
    assert.equal(cutOut.details.clipCount, 2);

    const expOut = await findPlanningTool(ctx, 'start_render_export').execute('c3', { format: 'package', kind: 'review' });
    assert.equal(expOut.isError ?? false, false, JSON.stringify(expOut));
    assert.equal(expOut.details.exported, true, JSON.stringify(expOut.details));
    assert.equal(expOut.details.status, 'succeeded');

    await findPlanningTool(ctx, 'render_screenplay_flow').execute('c4', {});
    const stages2 = ctx.screenplayCard.stages;
    assert.equal(stages2.find((s) => s.key === 'cut').done, true);
    assert.equal(stages2.find((s) => s.key === 'export').done, true);
  });
});
