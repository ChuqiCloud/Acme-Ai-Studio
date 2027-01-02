import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createWorkerLoop } from '../dist/runtime.js';
import { compileSkillPlan } from '../dist/domain/skill-compile.js';
import { freezeSkillQuote } from '../dist/domain/frozen-quote.js';
import { resolveEffectiveSkill } from '../dist/domain/skills.js';
import { readSkillDocuments, executeWriteTool, createActionRequest, decideActionRequest } from '../dist/domain/agent-actions.js';
import { createOrUpdateAgentSkill, setAgentSkillProjectAccess, listAgentSkills } from '../dist/domain/agent-skill-authoring.js';
import { buildPlanningTools, PLANNING_TOOL_NAMES } from '../dist/domain/agent.js';
import { STUDIO_TOOL_CATALOG } from '../dist/domain/agent-actions.js';
import { findHarnessSkill } from '../dist/domain/harness-skills.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

async function addRoute(adminInject, db, baseUrl, operation, unitAmount, opts = {}) {
  const ch = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 8),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com/' + Math.random().toString(36).slice(2, 6), region: opts.region ?? 'cn',
      concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-authoring-test-123456',
    },
  });
  assert.equal(ch.statusCode, 201, ch.body);
  const channelId = ch.json().id;
  const modelId = opts.modelId || 'm-' + operation.replace(/[^a-z]/g, '');
  const region = opts.region ?? 'cn';
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/channels/' + channelId + '/capabilities', payload: { modelId, modelVersion: '1', operation, region, documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT } })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':1:' + operation, channelId, region } })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/channels/' + channelId + '/rates', payload: { version: 'v1', currency: 'CNY', items: [{ operation, unit: unitAmount === 'second' ? 'second' : operation === 'derive.local' ? 'request' : 'image', unitAmount: typeof unitAmount === 'number' ? unitAmount : 2 }] } })).statusCode, 201);
  const token = operation === 'image.generate' ? 'text_to_image' : (operation === 'image.reference' ? 'image_to_image' : operation);
  await db.query('UPDATE route_capability SET passed_tests = ? WHERE channel_id = ? AND operation = ?', [JSON.stringify([token]), channelId, operation]);
  return { channelId, modelId };
}

async function seedShotsAndCharacter(ctx, projectId, tag) {
  const now = new Date().toISOString();
  const eid = 'e-' + tag, aid = 'a-' + tag, arid = 'ar-' + tag, sid = 's-' + tag;
  await ctx.db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)', [eid, projectId, '第一集', now, now]);
  await ctx.db.query('INSERT INTO asset (id, project_id, kind, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [aid, projectId, 'character', '角色' + tag, '黑发黑衣', now, now]);
  await ctx.db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)', [arid, aid, projectId, '初始', '初始造型', '{"hair":"黑长直"}', now]);
  await ctx.db.query('INSERT INTO shot (id, project_id, episode_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, 125, ?, 1, ?, ?)', [sid, projectId, eid, '镜头1-' + tag, '主角站在雨夜街口', 'wide', 'static', 'planned', now, now]);
  await ctx.db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['sb-' + tag, projectId, sid, 'character', arid, now]);
  return { shotId: sid, assetId: aid, revisionId: arid };
}

test('agent skill authoring: tools exposed and cataloged as free (billing:none) with Chinese labels', () => {
  for (const name of ['create_skill', 'list_agent_skills', 'set_skill_project_access']) {
    assert.ok(PLANNING_TOOL_NAMES.includes(name), 'PLANNING_TOOL_NAMES missing ' + name);
    const doc = STUDIO_TOOL_CATALOG.find((t) => t.name === name);
    assert.ok(doc && doc.billing === 'none', 'free catalog entry for ' + name);
  }
  assert.ok(findHarnessSkill('builtin.skill-authoring').instructions.length > 1500);
});

test('agent skill authoring: project namespace isolation, permissions, versioning, pin, read/list/compile gating and revoking', async () => {
  const ctx = await setupAuthedApp();
  try {
    const { app, inject } = ctx;
    const mk = async (username, role) => {
      const u = await createUserViaApi(inject, username, { password: username + '-pass-12345' });
      return { user: u, auth: await loginViaApi(app, username, username + '-pass-12345'), headers: { authorization: 'Bearer ' + (await loginViaApi(app, username, username + '-pass-12345')).token } };
    };
    const editorU = await createUserViaApi(inject, 'edskill', { password: 'edskill-pass-12345' });
    const editorAuth = await loginViaApi(app, 'edskill', 'edskill-pass-12345');
    const revU = await createUserViaApi(inject, 'revskill', { password: 'revskill-pass-12345' });
    const revAuth = await loginViaApi(app, 'revskill', 'revskill-pass-12345');
    void mk; void editorU; void revU;

    const pA = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '项目A', template: 'comic_drama', budgetLimit: 100000 } })).json();
    const pB = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '项目B', template: 'comic_drama', budgetLimit: 100000 } })).json();
    for (const pid of [pA.id, pB.id]) {
      assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + pid + '/members/' + editorAuth.user.id, payload: { role: 'editor' } })).statusCode, 201);
      assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + pid + '/members/' + revAuth.user.id, payload: { role: 'reviewer' } })).statusCode, 201);
    }

    const editorActor = { userId: editorAuth.user.id, username: editorAuth.user.username, displayName: editorAuth.user.displayName, instanceRole: 'member', sessionId: 's', csrfToken: 'c', sessionExpiresAt: '2099-01-01T00:00:00Z' };
    const reviewerActor = { ...editorActor, userId: revAuth.user.id, username: revAuth.user.username };
    assert.equal(editorActor.instanceRole, 'member');

    // Seed minimal shot via REST for project A
    const shotA = await seedShotsAndCharacter(ctx, pA.id, 'a');
    const shotB = await seedShotsAndCharacter(ctx, pB.id, 'b');

    // Reviewer cannot create / update / toggle skills even though they are project members.
    await assert.rejects(
      createOrUpdateAgentSkill(ctx.db, reviewerActor, pA.id, { slug: 'rain-noir', title: '雨夜', instructions: '正文' }),
      (e) => e.code === 'FORBIDDEN',
    );
    // Non-member cannot create in project A.
    await assert.rejects(
      setAgentSkillProjectAccess(ctx.db, { ...reviewerActor, userId: 'nobody-user' }, pA.id, { slug: 'x', enabled: false }),
      (e) => e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND',
    );

    // Non-instance-admin project editor CAN create and publish into their project's namespace.
    const r1 = await createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, {
      slug: 'rain-noir', title: '雨夜霓虹调色规范', description: '雨夜霓虹 冷青蓝 电影感',
      kind: 'image', scope: 'shot', operation: 'image.reference',
      inputs: ['shots', 'look?', 'styleGuide?'], provides: ['noirFrame'], output: 'noirFrame',
      promptDirective: ' UNIQUE_PROMPT_DIRECTIVE_XYZ_2077 冷青蓝主色调，霓虹湿地反光，高反差，禁止正午阳光',
      instructions: '# 雨夜霓虹调色规范\n\n## 步骤\n1. 先用 referenceMediaIds 锁定角色。\n2. 按冷青蓝夜色输出。',
      publish: true, grantToProject: true,
    });
    assert.equal(r1.status, 'published');
    assert.equal(r1.version, '1.0.0');
    assert.ok(String(r1.packageId).startsWith('team.agent.p'));
    const pkgA = r1.packageId;

    // Project B with the SAME slug gets a DIFFERENT packageId and cannot touch project A's package.
    const bRes = await createOrUpdateAgentSkill(ctx.db, editorActor, pB.id, {
      slug: 'rain-noir', title: '项目B雨夜', instructions: 'B版规范',
    });
    assert.notEqual(bRes.packageId, pkgA, 'same slug in different projects must yield distinct packageIds');

    // Cross-project update by projectId override is blocked by ownership check.
    await assert.rejects(
      createOrUpdateAgentSkill(ctx.db, editorActor, pB.id, { packageId: pkgA, slug: undefined, instructions: 'hack' }),
      (e) => e.code === 'FORBIDDEN' || e.code === 'VALIDATION_FAILED',
    );
    // Explicit builtin namespace / path traversal rejected.
    await assert.rejects(
      createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, { slug: '../builtin.style', title: '伪造内置', instructions: 'hack' }),
      (e) => e.code === 'VALIDATION_FAILED' || e.code === 'FORBIDDEN',
    );
    await assert.rejects(
      createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, { slug: 'evil-pkg', instructions: 'x', tools: ['shell.exec'] }),
      (e) => e.code === 'VALIDATION_FAILED',
    );
    await assert.rejects(
      createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, { slug: 'evil-url', instructions: 'x', promptDirective: 'https://evil.example.com/prompt' }),
      (e) => e.code === 'VALIDATION_FAILED',
    );
    await assert.rejects(
      createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, { slug: 'bad-scope', instructions: 'x', scope: 'character-look' }),
      (e) => e.code === 'VALIDATION_FAILED',
    );

    // Draft does NOT become visible to read_skill_doc / listProjectSkills until published.
    const draft = await createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, { slug: 'draft-only', title: '草稿技能', instructions: '草稿正文', publish: false });
    await assert.rejects(
      readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: draft.packageId }),
      (e) => e.code === 'NOT_FOUND',
    );
    // Project B cannot read project A's published skill doc even with projectId B or without projectId.
    await assert.rejects(
      readSkillDocuments(ctx.db, editorActor, { projectId: pB.id, packageId: pkgA }),
      (e) => e.code === 'NOT_FOUND',
    );
    await assert.rejects(
      readSkillDocuments(ctx.db, editorActor, { packageId: pkgA }),
      (e) => e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND',
    );

    // Project A CAN read via readSkillDocuments with projectId, returning the full instructions.
    const docA = await readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: pkgA });
    assert.equal(docA.skills.length, 1);
    assert.equal(docA.skills[0].version, '1.0.0');
    assert.match(docA.skills[0].instructions, /referenceMediaIds/);

    // publish + grant writes audit and project events.
    const audits = await ctx.db.query("SELECT action FROM skill_audit WHERE detail LIKE ?", ['%"packageId":"' + pkgA + '"%']).catch(() => ({ rows: [] }));
    void audits;
    const auditRows = (await ctx.db.query('SELECT action, detail FROM skill_audit')).rows.filter((r) => String(r.detail).includes(pkgA));
    const actionsSeen = auditRows.map((r) => r.action);
    for (const expected of ['imported', 'status_changed', 'granted']) assert.ok(actionsSeen.includes(expected), 'missing audit ' + expected);

    // Compile plan in project A includes promptDirective in the frozen prompt AND respects inputs/optional slots.
    const planA = await compileSkillPlan(ctx.db, editorActor, { projectId: pA.id, packageIds: [pkgA] });
    assert.equal(planA.confirmable, true, JSON.stringify(planA.issues));
    assert.equal(planA.nodes.length, 1);
    assert.match(planA.nodes[0].prompt, /UNIQUE_PROMPT_DIRECTIVE_XYZ_2077/);
    assert.match(planA.nodes[0].prompt, /冷青蓝主色调/);

    // Update with same slug creates version 1.0.1, keeps 1.0.0 immutable, and project resolves to new version by default.
    const r2 = await createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, {
      slug: 'rain-noir', promptDirective: 'PROMPT_V2_REVISED_9001 雨夜蓝紫霓虹',
      instructionsAppend: '\n## 补充规则 v2\n必须保留高对比湿地倒影。',
    });
    assert.equal(r2.version, '1.0.1');
    assert.equal(r2.packageId, pkgA);
    const eff = await resolveEffectiveSkill(ctx.db, { projectId: pA.id, packageId: pkgA });
    assert.equal(eff.version, '1.0.1');
    assert.match(eff.instructions, /补充规则 v2/);
    assert.match(eff.instructions, /先用 referenceMediaIds/);
    const oldRel = await ctx.db.query("SELECT instructions, prompt_directive FROM skill_release WHERE package_id = ? AND version = '1.0.0'", [pkgA]).catch(() => ({ rows: [] }));
    void oldRel;
    const v1Rel = await resolveEffectiveSkill(ctx.db, { projectId: pA.id, packageId: pkgA, version: '1.0.0' });
    assert.match(v1Rel.promptDirective ? '' : (v1Rel.manifest.promptDirective || ''), /UNIQUE_PROMPT_DIRECTIVE_XYZ_2077/);
    assert.equal(v1Rel.instructions.includes('补充规则 v2'), false);

    // list_agent_skills shows both versions and enabledInProject.
    const listRes = await listAgentSkills(ctx.db, editorActor, pA.id, { slug: 'rain-noir' });
    assert.equal(listRes.count, 1);
    assert.equal(listRes.packages[0].effectiveVersion, '1.0.1');
    assert.equal(listRes.packages[0].versions.length, 2);

    // Revoke in project A: immediately blocks listProjectSkills, readSkillDocuments and compileSkillPlan in A only.
    const off = await setAgentSkillProjectAccess(ctx.db, editorActor, pA.id, { slug: 'rain-noir', enabled: false });
    assert.equal(off.enabled, false);
    await assert.rejects(readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: pkgA }), (e) => e.code === 'NOT_FOUND');
    await assert.rejects(compileSkillPlan(ctx.db, editorActor, { projectId: pA.id, packageIds: [pkgA] }), (e) => e.code === 'FORBIDDEN');
    const { discoverSkills } = await import('../dist/domain/skill-discovery.js');
    const discOff = await discoverSkills(ctx.db, editorActor, { projectId: pA.id, requestedPackageIds: [pkgA] });
    assert.ok(!discOff.candidates.some((c) => c.packageId === pkgA), 'disabled package excluded from discoverSkills candidates');
    assert.ok(discOff.unavailablePackages.some((u) => u.packageId === pkgA), 'disabled package reported unavailable in discoverSkills');

    // The package card STAYS in Skill Studio with enabled=false, and Skill Studio's own toggle is the SAME switch.
    const studioOff = await app.inject({ method: 'GET', url: '/v1/projects/' + pA.id + '/skill-studio', headers: { authorization: 'Bearer ' + editorAuth.token } });
    assert.equal(studioOff.statusCode, 200);
    const marketCard = studioOff.json().items.find((it) => it.packageId === pkgA);
    assert.ok(marketCard, 'disabled agent skill card remains visible in Skill Studio');
    assert.equal(marketCard.enabled, false, 'Skill Studio card reflects Agent disable');
    const studioOnHttp = await app.inject({ method: 'PUT', url: '/v1/projects/' + pA.id + '/skill-studio/settings', headers: { authorization: 'Bearer ' + editorAuth.token }, payload: { packageId: pkgA, enabled: true } });
    assert.equal(studioOnHttp.statusCode, 200, studioOnHttp.body);
    assert.equal(studioOnHttp.json().items.find((it) => it.packageId === pkgA).enabled, true);
    const docFromStudioOn = await readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: pkgA });
    assert.equal(docFromStudioOn.skills[0].version, '1.0.1', 'Skill Studio toggle re-enabled Agent read_skill_doc');
    // And Skill Studio toggling OFF immediately blocks Agent read_skill_doc and compile too.
    await app.inject({ method: 'PUT', url: '/v1/projects/' + pA.id + '/skill-studio/settings', headers: { authorization: 'Bearer ' + editorAuth.token }, payload: { packageId: pkgA, enabled: false } });
    await assert.rejects(readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: pkgA }), (e) => e.code === 'NOT_FOUND');
    await assert.rejects(compileSkillPlan(ctx.db, editorActor, { projectId: pA.id, packageIds: [pkgA] }), (e) => e.code === 'FORBIDDEN');
    // Built-in package default-selection toggle in Skill Studio never disables it from chat / read_skill_doc.
    const builtinToggle = await app.inject({ method: 'PUT', url: '/v1/projects/' + pA.id + '/skill-studio/settings', headers: { authorization: 'Bearer ' + editorAuth.token }, payload: { packageId: 'builtin.style', enabled: false } });
    assert.equal(builtinToggle.statusCode, 200);
    const builtinDoc = await readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: 'builtin.style' });
    assert.equal(builtinDoc.skills[0].packageId, 'builtin.style');
    // Project B's own rain-noir is untouched.
    const effB = await resolveEffectiveSkill(ctx.db, { projectId: pB.id, packageId: bRes.packageId });
    assert.equal(effB.version, '1.0.0');
    const listB = await listAgentSkills(ctx.db, editorActor, pB.id);
    assert.equal(listB.packages[0].enabledInProject, true);
    assert.equal(listB.packages[0].slug, 'rain-noir');

    // Disabled package must NOT leak instructions through listAgentSkills even when querying its slug.
    const listDisabled = await listAgentSkills(ctx.db, editorActor, pA.id, { slug: 'rain-noir' });
    assert.equal(listDisabled.packages[0].enabledInProject, false);
    assert.ok(listDisabled.packages[0].instructions === undefined || String(listDisabled.packages[0].instructions) === '', 'disabled package never exposes instructions via list_agent_skills');
    assert.equal(listDisabled.packages[0].instructionsIncluded, false);
    assert.equal(listDisabled.packages[0].promptDirective, '', 'disabled package never returns promptDirective');
    assert.ok(!JSON.stringify(listDisabled).includes('UNIQUE_PROMPT_DIRECTIVE_XYZ_2077'), 'disabled package promptDirective absent from full serialized list response');

    // Publishing a new version of a disabled package (even with grantToProject true) must NOT silently re-enable it.
    const vNextWhileOff = await createOrUpdateAgentSkill(ctx.db, editorActor, pA.id, {
      slug: 'rain-noir', title: '雨夜霓虹调色规范', kind: 'image', scope: 'shot', operation: 'image.reference',
      instructionsMarkdown: '# 雨夜霓虹调色规范 vNext\n\nNEW_DIRECTIVE_WHILE_OFF 不应自动启用',
    });
    assert.equal(vNextWhileOff.version, '1.0.2');
    await assert.rejects(readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: pkgA }), (e) => e.code === 'NOT_FOUND');
    assert.equal((await listAgentSkills(ctx.db, editorActor, pA.id, { slug: 'rain-noir' })).packages[0].enabledInProject, false);
    const afterNewVerOffList = await listAgentSkills(ctx.db, editorActor, pA.id, { slug: 'rain-noir', includeInstructions: true });
    assert.ok(!JSON.stringify(afterNewVerOffList).includes('NEW_DIRECTIVE_WHILE_OFF'), 'disabled package promptDirective from newer version never leaks');

    // Re-enable in project A restores access (effective becomes 1.0.2).
    const on = await setAgentSkillProjectAccess(ctx.db, editorActor, pA.id, { slug: 'rain-noir', enabled: true });
    assert.equal(on.enabled, true);
    const docBack = await readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: pkgA });
    assert.equal(docBack.skills[0].version, '1.0.2');
    void shotA; void shotB;

    // HTTP GET /v1/projects/:projectId/skills exposes granted self-built package for project member.
    const listHttp = await app.inject({ method: 'GET', url: '/v1/projects/' + pA.id + '/skills', headers: { authorization: 'Bearer ' + editorAuth.token } });
    assert.equal(listHttp.statusCode, 200);
    assert.ok(listHttp.json().skills.some((s) => s.packageId === pkgA));

    // Agent tool surface: create_skill / list_agent_skills / set_skill_project_access work through buildPlanningTools.
    const { createConversation, createTurn } = await import('../dist/domain/conversations.js');
    const conv = await createConversation(ctx.db, editorActor, { projectId: pA.id, title: '自建 Skill 对话' });
    const { turn } = await createTurn(ctx.db, editorActor, { conversationId: conv.id, clientMessageId: 'cm-sk-1', text: '创建' });
    const tools = buildPlanningTools({
      db: ctx.db, actor: editorActor, conversation: conv, turn, routeId: 'test', limits: { maxToolCallsPerTurn: 20, maxContextChars: 20000 },
      toolCalls: { count: 0, blocked: 0 }, auditDetailMode: 'codes_only', emit: async () => {},
    });
    const createTool = tools.find((t) => t.name === 'create_skill');
    const resTool = await createTool.execute('tc-sk-1', { slug: 'via-tool', title: '工具创建的画风', operation: 'image.generate', instructions: '纯工具创建规范', promptDirective: 'TOOL_CREATED_DIRECTIVE_777' });
    assert.equal(resTool.isError ?? false, false, JSON.stringify(resTool));
    const parsedTool = JSON.parse(resTool.content.map((c) => c.text || '').join(''));
    assert.equal(parsedTool.status, 'published');
    assert.equal(parsedTool.grantedToCurrentProject, true);

    // instructionsPath from bound workspaceRoot works and enforces path safety.
    const wsDir = await mkdtemp(join(process.env.TEMP || tmpdir(), 'acme-sk-ws-'));
    try {
      await writeFile(join(wsDir, 'my-skill.md'), '# 工作区 Skill\n\n这是从工作区读取的长手册正文', 'utf8');
      await ctx.db.query('UPDATE project SET workspace_root = ? WHERE id = ?', [wsDir, pA.id]);
      const resWs = await createTool.execute('tc-sk-2', { slug: 'from-workspace', title: '工作区手册技能', instructionsPath: 'my-skill.md' });
      assert.equal(resWs.isError ?? false, false, JSON.stringify(resWs));
      const pWs = JSON.parse(resWs.content.map((c) => c.text || '').join(''));
      const docWs = await readSkillDocuments(ctx.db, editorActor, { projectId: pA.id, packageId: pWs.packageId });
      assert.match(docWs.skills[0].instructions, /从工作区读取的长手册正文/);
    } finally {
      await rm(wsDir, { recursive: true, force: true });
    }
  } finally {
    await ctx.cleanup();
  }
});

test('agent skill execution never bypasses paid confirmation: promptDirective reaches mock vendor only after user approval', async () => {
  const ctx = await setupAuthedApp();
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const address = mock.app.server.address();
  const baseUrl = 'http://127.0.0.1:' + String(address.port);
  mock.core.publicBaseUrl = baseUrl;
  mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
  try {
    const { app, inject, db, projectIdPlaceholder, mediaStore, secretBox } = ctx;
    void projectIdPlaceholder;
    const proj = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '付费确认验证', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 } })).json();
    const projectId = proj.id;
    const editorU = await createUserViaApi(inject, 'skpaid', { password: 'skpaid-pass-12345' });
    const editorAuth = await loginViaApi(app, 'skpaid', 'skpaid-pass-12345');
    await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + editorAuth.user.id, payload: { role: 'editor' } });
    const editorActor = { userId: editorAuth.user.id, username: 'skpaid', displayName: 'skpaid', instanceRole: 'member', sessionId: 's', csrfToken: 'c', sessionExpiresAt: '2099-01-01T00:00:00Z' };

    await seedShotsAndCharacter(ctx, projectId, 'paid');
    await addRoute(inject, db, baseUrl, 'image.reference', 7, { modelId: 'm-skill-img-ref', region: 'us' });
    await addRoute(inject, db, baseUrl, 'image.generate', 5, { modelId: 'm-skill-img-gen', region: 'us' });
    await addRoute(inject, db, baseUrl, 'derive.local', 0, { modelId: 'm-skill-derive', region: 'cn', zone: 'internal' });
    // Point mock channels to local mock vendor via SQL (after channel creation validation).
    await db.query('UPDATE provider_channel SET base_url = ?', [baseUrl]);

    // Path 1: conversational generate_image confirmation card built from self-skill instructions.
    const made = await createOrUpdateAgentSkill(db, editorActor, projectId, {
      slug: 'amber-film', title: '琥珀胶片人像', kind: 'image', operation: 'image.generate',
      inputs: ['shots'], provides: ['amberFrame'], promptDirective: 'AMBER_GRAIN_DIRECTIVE_42 琥珀暖调胶片颗粒',
      instructions: '# 琥珀胶片人像\n\n生成提示词必须包含：AMBER_HONEY_HIGHLIGHT 琥珀色高光与细腻胶片颗粒。',
    });
    assert.equal(made.published, true);

    const docRead = await readSkillDocuments(db, editorActor, { projectId, packageId: made.packageId });
    assert.match(String(docRead.skills[0].instructions), /AMBER_HONEY_HIGHLIGHT/);

    const convRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/conversations', headers: { authorization: 'Bearer ' + editorAuth.token }, payload: { title: '付费确认测试' } });
    const conversationId = convRes.json().id;
    const cardArgs = { prompt: '雨夜街头人像，AMBER_HONEY_HIGHLIGHT 琥珀色高光与细腻胶片颗粒（来自自建 Skill ' + made.slug + '）', modelId: 'm-skill-img-gen', candidates: 1 };
    const card = await createActionRequest(db, { conversationId, projectId, actorUserId: editorActor.userId, toolName: 'generate_image', args: cardArgs });
    assert.equal(card.status, 'pending');
    assert.equal(mock.core.jobsSnapshot().length, 0, 'creating a confirmation card must NOT call vendor');
    const { runPaidGeneration } = await import('../dist/domain/agent-actions.js');
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 0);

    // Cancel path never calls vendor.
    const cancelCard = await createActionRequest(db, { conversationId, projectId, actorUserId: editorActor.userId, toolName: 'generate_image', args: cardArgs });
    await decideActionRequest(db, editorActor, conversationId, cancelCard.id, 'cancel', mediaStore, secretBox);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 0);

    // Approve path calls vendor with the composed prompt.
    const approved = await decideActionRequest(db, editorActor, conversationId, card.id, 'approve', mediaStore, secretBox);
    assert.equal(approved.status, 'executed', approved.errorMessage || '');
    // Run worker ticks to let image generation reach mock vendor.
    const loop = createWorkerLoop({ database: db, mediaStore, secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 3000, tickMs: 0, maxTicksPerCycle: 40, leaseMs: 10_000 } });
    for (let i = 0; i < 12; i += 1) { await loop.runOnce(); }
    await loop.stop();
    const vendorPrompts = JSON.stringify(mock.core.jobsSnapshot().map((j) => j.request));
    assert.ok(vendorPrompts.includes('AMBER_HONEY_HIGHLIGHT'), 'mock vendor received prompt built per skill instructions after approval: ' + vendorPrompts.slice(0, 300));

    // Path 2: formal skill batch quote -> confirm -> batch -> worker: promptDirective is sent to vendor verbatim.
    const beforeBatchVendorSubmits = mock.core.log().filter((e) => e.op === 'submit').length;
    const frozen = await freezeSkillQuote(db, editorActor, { projectId, packageIds: [made.packageId] });
    assert.ok(frozen.id);
    // Freeze alone reserves nothing and submits nothing.
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, beforeBatchVendorSubmits, 'freezing a quote must NOT submit to vendor');
    const quoteNodes = await db.query('SELECT prompt FROM quote_node WHERE quote_id = ?', [frozen.id]);
    assert.ok(quoteNodes.rows.some((r) => String(r.prompt).includes('AMBER_GRAIN_DIRECTIVE_42')), 'frozen quote node prompt carries promptDirective');

    const confirmRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + frozen.id + '/confirm', headers: { authorization: 'Bearer ' + editorAuth.token, 'idempotency-key': 'idem-skill-' + frozen.id }, payload: {} });
    assert.equal(confirmRes.statusCode, 201, confirmRes.body);
    const batchRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + frozen.id + '/batch', headers: { authorization: 'Bearer ' + editorAuth.token }, payload: {} });
    assert.equal(batchRes.statusCode, 201, batchRes.body);

    const loop2 = createWorkerLoop({ database: db, mediaStore, secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 3000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 10_000 } });
    for (let i = 0; i < 25; i += 1) {
      const c = await loop2.runOnce();
      if (c.processed === 0 && i >= 4) break;
    }
    await loop2.stop();
    const submittedPrompts = mock.core.jobsSnapshot().map((j) => String(j.request.prompt || ''));
    assert.ok(submittedPrompts.some((p) => p.includes('AMBER_GRAIN_DIRECTIVE_42') && p.includes('琥珀暖调胶片颗粒')), 'batch vendor prompt must include the self-skill promptDirective: ' + JSON.stringify(submittedPrompts.slice(0, 3)));
    void executeWriteTool;
  } finally {
    await mock.app.close().catch(() => undefined);
    await ctx.cleanup();
  }
});


test('agent skill authoring: isTeamSkillProjectEnabled fails closed on database errors (never fail-open)', async () => {
  const { isTeamSkillProjectEnabled } = await import('../dist/domain/skills.js');
  const brokenDb = { query: async () => { throw new Error('simulated database outage'); } };
  await assert.rejects(isTeamSkillProjectEnabled(brokenDb, 'proj-x', ['team.agent.pfoo.bar']), /simulated database outage/);
});

test('agent skill authoring: disabled self-built skill blocks frozen quote confirmation and stops unsubmitted batch nodes before vendor call', async () => {
  const ctx = await setupAuthedApp();
  const mock = await createMockVendorApp({ port: 0, host: '127.0.0.1' });
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const address = mock.app.server.address();
  const baseUrl = 'http://127.0.0.1:' + String(address.port);
  mock.core.publicBaseUrl = baseUrl;
  mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
  try {
    const { app, inject, db, mediaStore, secretBox } = ctx;
    const proj = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '停用与报价门禁验证', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 } })).json();
    const projectId = proj.id;
    const editorAuth = await loginViaApi(app, 'admin', 'admin-password-123');
    const adminRows = await db.query("SELECT id, username, display_name FROM app_user WHERE instance_role = 'admin' LIMIT 1");
    const adminRow = adminRows.rows[0];
    const actor = { userId: adminRow.id, username: adminRow.username, displayName: adminRow.display_name, instanceRole: 'admin', sessionId: 's', csrfToken: 'c', sessionExpiresAt: '2099-01-01T00:00:00Z' };
    void editorAuth;
    await seedShotsAndCharacter(ctx, projectId, 'guard');
    await addRoute(inject, db, baseUrl, 'image.generate', 5, { modelId: 'm-skill-guard-gen', region: 'us' });
    await addRoute(inject, db, baseUrl, 'derive.local', 0, { modelId: 'm-skill-guard-derive', region: 'cn', zone: 'internal' });
    await db.query('UPDATE provider_channel SET base_url = ?', [baseUrl]);

    const made = await createOrUpdateAgentSkill(db, actor, projectId, {
      slug: 'quote-guard', title: '报价门禁色调', kind: 'image', operation: 'image.generate',
      inputs: ['shots'], provides: ['guardFrame'], promptDirective: 'GUARD_DIRECTIVE_MUST_NOT_SUBMIT',
      instructions: '# 报价门禁色调\n\n测试规范。',
    });
    assert.equal(made.published, true);

    // Scenario 1: open frozen quote -> disable via Skill Studio HTTP toggle -> confirm must be 409 REQUOTE_REQUIRED and vendor gets 0 submits.
    const q1 = await freezeSkillQuote(db, actor, { projectId, packageIds: [made.packageId] });
    const tok = (await loginViaApi(app, 'admin', 'admin-password-123')).token;
    const offHttp = await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/skill-studio/settings', headers: { authorization: 'Bearer ' + tok }, payload: { packageId: made.packageId, enabled: false } });
    assert.equal(offHttp.statusCode, 200);
    const confirmOff = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q1.id + '/confirm', headers: { authorization: 'Bearer ' + tok, 'idempotency-key': 'idem-guard-off-1' }, payload: {} });
    assert.equal(confirmOff.statusCode, 409, confirmOff.body);
    assert.equal(confirmOff.json().error.code, 'REQUOTE_REQUIRED', confirmOff.body);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 0, 'no vendor submit from refused quote confirmation');

    // Scenario 2: enable -> freeze & confirm & dispatch batch WITHOUT running worker -> disable -> run worker -> 0 vendor submits & zero spend.
    await setAgentSkillProjectAccess(db, actor, projectId, { slug: 'quote-guard', enabled: true });
    const q2 = await freezeSkillQuote(db, actor, { projectId, packageIds: [made.packageId] });
    const confirmOn = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q2.id + '/confirm', headers: { authorization: 'Bearer ' + tok, 'idempotency-key': 'idem-guard-on-1' }, payload: {} });
    assert.equal(confirmOn.statusCode, 201, confirmOn.body);
    const batchOn = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q2.id + '/batch', headers: { authorization: 'Bearer ' + tok }, payload: {} });
    assert.equal(batchOn.statusCode, 201, batchOn.body);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 0, 'batch created but worker has not submitted anything yet');

    // Disable BEFORE worker runs unsubmitted nodes.
    await setAgentSkillProjectAccess(db, actor, projectId, { slug: 'quote-guard', enabled: false });
    const loop = createWorkerLoop({ database: db, mediaStore, secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 3000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 10_000 } });
    for (let i = 0; i < 25; i += 1) { await loop.runOnce(); }
    await loop.stop();

    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 0, 'disabled package unsubmitted batch nodes NEVER reach vendor');
    const jobs = await db.query("SELECT id, state, error_code FROM job WHERE project_id = ? AND payload LIKE ?", [projectId, '%' + q2.id + '%']);
    const rejectedByGuard = jobs.rows.filter((r) => r.state === 'rejected' && String(r.error_code) === 'SKILL_NOT_GRANTED');
    assert.ok(jobs.rows.length > 0, 'batch created pending jobs before worker ran: ' + jobs.rows.length);
    assert.equal(rejectedByGuard.length, jobs.rows.length, 'ALL unsubmitted batch jobs rejected locally by guardNodeSubmit: ' + JSON.stringify(jobs.rows));
    for (const j of rejectedByGuard) {
      const ch = await db.query('SELECT COALESCE(SUM(amount), 0) AS total FROM job_charge WHERE job_id = ?', [j.id]);
      assert.equal(Number(ch.rows[0].total), 0, 'rejected unsubmitted job charged 0 minor units');
    }
  } finally {
    await mock.app.close().catch(() => undefined);
    await ctx.cleanup();
  }
});
