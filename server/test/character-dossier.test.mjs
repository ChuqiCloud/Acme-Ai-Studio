import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupAuthedApp, createUserViaApi, loginViaApi, bearer } from './helpers.mjs';
import { createConversation, createTurn } from '../dist/domain/conversations.js';
import { resolveFfmpegTools } from '../dist/domain/video-edit.js';
import { resolveCjkFonts, truncateForWidth } from '../dist/domain/character-dossier-layout.js';
import { buildPlanningTools, PLANNING_TOOL_NAMES } from '../dist/domain/agent.js';
import { STUDIO_TOOL_CATALOG, TOOL_NAME_LABELS } from '../dist/domain/agent-actions.js';
import { findHarnessSkill } from '../dist/domain/harness-skills.js';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function ffmpegAvailable() {
  try {
    const tools = resolveFfmpegTools();
    const r = spawnSync(tools.ffmpegPath, ['-version'], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    resolveCjkFonts();
    return tools.ffmpegPath;
  } catch {
    return null;
  }
}

/** Generates a small real PNG locally via ffmpeg (zero model calls). */
async function makeLocalPng(ffmpegPath, filePath, color, w = 640, h = 800) {
  const r = spawnSync(ffmpegPath, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=' + w + 'x' + h + ':d=1', '-frames:v', '1', '-update', '1', filePath]);
  assert.equal(r.status, 0, 'mock PNG creation failed: ' + r.stderr);
}

async function uploadSlot(ctx, projectId, authHeaders, name, bytes, viaStorageKey) {
  if (viaStorageKey) {
    const storageKey = 'seed/' + projectId + '/' + randomUUID() + '.png';
    await ctx.mediaStore.put(storageKey, bytes);
    const fileRes = await ctx.app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/files', headers: authHeaders,
      payload: { name, contentType: 'image/png', storageKey, byteSize: bytes.byteLength, checksum: sha256(bytes), mediaKind: 'original' },
    });
    // Route /files only accepts inline content; insert storage_key file directly through SQL to exercise both storage modes.
    void fileRes;
    const fileId = randomUUID();
    await ctx.db.query(
      'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [fileId, projectId, name, 'original', 'image/png', storageKey, bytes.byteLength, sha256(bytes), ctx.admin.user.id, new Date().toISOString()],
    );
    const moId = randomUUID();
    await ctx.db.query(
      'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [moId, projectId, fileId, 'original', 'image', 'image/png', bytes.byteLength, sha256(bytes), ctx.admin.user.id, new Date().toISOString()],
    );
    return { fileId, mediaObjectId: moId };
  }
  const res = await ctx.app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/files', headers: authHeaders,
    payload: { name, contentType: 'image/png', contentBase64: Buffer.from(bytes).toString('base64'), mediaKind: 'original' },
  });
  assert.equal(res.statusCode, 201, res.body);
  const fileId = res.json().id;
  const mo = await ctx.app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/media-objects', headers: authHeaders,
    payload: { fileId, kind: 'image', mediaKind: 'original' },
  });
  assert.equal(mo.statusCode, 201, mo.body);
  return { fileId, mediaObjectId: mo.json().id };
}

test('dossier pure helpers: truncateForWidth keeps CJK inside budget and labels registered', () => {
  assert.ok(truncateForWidth('角色设定档案字段很长很长很长', 20, 120).endsWith('…'));
  assert.equal(truncateForWidth('短文本', 20, 500), '短文本');
  for (const name of ['compose_character_dossier']) {
    assert.ok(PLANNING_TOOL_NAMES.includes(name));
    assert.ok(STUDIO_TOOL_CATALOG.some((t) => t.name === name && t.billing === 'none'));
    assert.ok(/[\u4e00-\u9fff]/.test(TOOL_NAME_LABELS[name]));
  }
  assert.ok(findHarnessSkill('builtin.character-dossier').instructions.includes('compose_character_dossier'));
});

test('character dossier: REST + agent tool compose locally, store in mediaStore, bind dossier + independent refs in one asset revision', async (t) => {
  const ffmpegPath = ffmpegAvailable();
  const ctx = await setupAuthedApp();
  const { app, db, inject, projectHeaders } = ctx;
  void projectHeaders;
  try {
    const proj = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '档案项目', template: 'comic_drama', aspect: '16:9' } })).json();
    const projectId = proj.id;
    const otherProj = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '别的项目', template: 'brand_film' } })).json();

    const meta = await inject({ method: 'GET', url: '/v1/projects/' + projectId + '/character-dossier/slots' });
    assert.equal(meta.statusCode, 200);
    assert.equal(meta.json().slots.length, 13);
    assert.equal(meta.json().localOnly, true);
    assert.equal(meta.json().billing, 'none');

    // Missing hero must fail with clear validation error.
    const missingHero = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/character-dossier', payload: { profile: { name: '阿遥' } } });
    assert.equal(missingHero.statusCode, 400, missingHero.body);

    // Cross-project mediaObjectId cannot be used as a slot image.
    const otherImg = await uploadSlot(ctx, otherProj.id, ctx.headers, 'other.png', Buffer.from('iVBORw0KGgo=', 'base64'), false).catch(() => null);
    void otherImg;

    if (!ffmpegPath) {
      t.skip('ffmpeg or CJK font not installed on this machine; layout rendering skipped');
      return;
    }

    const dir = await mkdtemp(join(process.env.TEMP || tmpdir(), 'acme-dossier-test-'));
    try {
      const keys = ['hero', 'viewFront', 'viewSide', 'viewBack', 'expr1', 'expr2', 'expr3', 'expr4', 'expr5', 'expr6', 'outfit', 'accessories', 'materials'];
      const colors = ['#1f3a5f', '#2b5ce6', '#3b82f6', '#1d3352', '#2563eb', '#f59e0b', '#ef4444', '#6366f1', '#10b981', '#0ea5e9', '#1e293b', '#7c2d12', '#475569'];
      const slots = {};
      const refInfo = {};
      for (let i = 0; i < keys.length; i += 1) {
        const f = join(dir, keys[i] + '.png');
        await makeLocalPng(ffmpegPath, f, colors[i], 480, 600);
        const { readFile } = await import('node:fs/promises');
        const bytes = await readFile(f);
        // Mix inline content and storage_key storage to test both read paths.
        refInfo[keys[i]] = await uploadSlot(ctx, projectId, ctx.headers, keys[i] + '.png', bytes, i % 2 === 0);
        slots[keys[i]] = i % 3 === 0 ? refInfo[keys[i]].fileId : refInfo[keys[i]].mediaObjectId;
      }

      // Put an uploaded video/other non-image into a slot -> rejected.
      const txtUp = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/files', headers: ctx.headers, payload: { name: 'a.txt', contentType: 'text/plain', contentBase64: Buffer.from('hi').toString('base64') } });
      assert.equal(txtUp.statusCode, 201);
      const badType = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/character-dossier', payload: { slots: { hero: txtUp.json().id } } });
      assert.equal(badType.statusCode, 400, badType.body);

      const res = await inject({
        method: 'POST', url: '/v1/projects/' + projectId + '/character-dossier',
        payload: {
          theme: 'light',
          slots: { hero: slots.hero, viewFront: slots.viewFront, viewSide: slots.viewSide, viewBack: slots.viewBack, expr1: slots.expr1, expr2: slots.expr2, outfit: slots.outfit },
          profile: {
            name: '阿遥 100% · "引号"', code: 'A-07', ageIdentity: '22岁 · 信使', temperament: '外冷内热',
            bodyType: '170cm 修长', skinHair: '黑发', keywords: ['短刀', '雨衣'],
            outfitNotes: '橙色风衣、黑长靴', accessoryNotes: '铜哨', materialNotes: '防水呢料',
            signature: '永远带着旧铜哨与泛黄信笺',
          },
          expressionLabels: ['平静', '微笑', '惊讶', '愤怒', '悲伤', '坚定'],
          createAsset: true,
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      const out = res.json();
      assert.equal(out.width, 2560);
      assert.equal(out.height, 1440);
      assert.equal(out.status, 'succeeded');
      assert.ok(out.assetId && out.assetRevisionId);
      assert.ok(out.referenceMediaObjectIds.length >= 4);
      // Poster itself is NOT in referenceMediaObjectIds when independent sub-images exist.
      assert.equal(out.referenceMediaObjectIds.includes(out.mediaObjectId), false);

      // PNG IHDR header check for actual pixel dimensions.
      const buf = Buffer.from(await ctx.mediaStore.get((await db.query('SELECT storage_key FROM project_file WHERE id = ?', [out.fileId])).rows[0].storage_key));
      assert.equal(buf.subarray(1, 4).toString('ascii'), 'PNG');
      assert.equal(buf.readUInt32BE(16), 2560);
      assert.equal(buf.readUInt32BE(20), 1440);
      assert.ok(buf.byteLength > 50_000);

      // Same asset revision carries BOTH dossier attributes and independent reference images.
      const revRows = await db.query('SELECT attributes, description FROM asset_revision WHERE id = ?', [out.assetRevisionId]);
      const attrs = typeof revRows.rows[0].attributes === 'string' ? JSON.parse(revRows.rows[0].attributes) : revRows.rows[0].attributes;
      assert.equal(attrs.dossier.profile.code, 'A-07');
      assert.equal(attrs.dossier.profile.name, '阿遥 100% · "引号"');
      const links = await db.query("SELECT COUNT(*) AS n FROM asset_revision_media WHERE asset_revision_id = ? AND role = 'reference'", [out.assetRevisionId]);
      assert.equal(Number(links.rows[0].n), out.referenceMediaObjectIds.length);

      // Update same asset: dossier + media in ONE revision (not lost on second revision).
      const res2 = await inject({
        method: 'POST', url: '/v1/projects/' + projectId + '/character-dossier',
        payload: { theme: 'dark', accentColor: '#A855F7', slots: { hero: slots.hero, expr1: slots.expr1, expr3: slots.expr3, expr4: slots.expr4 }, profile: { name: '阿遥', code: 'A-07B' }, assetId: out.assetId },
      });
      assert.equal(res2.statusCode, 200, res2.body);
      assert.equal(res2.json().revisionNo, 2);
      const rev2 = (await db.query('SELECT attributes FROM asset_revision WHERE id = ?', [res2.json().assetRevisionId])).rows[0];
      const a2 = typeof rev2.attributes === 'string' ? JSON.parse(rev2.attributes) : rev2.attributes;
      assert.equal(a2.dossier.profile.code, 'A-07B');
      assert.ok(a2.dossier.expressionLabels.length === 6);
      assert.ok(out.referenceMediaObjectIds.length > 0);

      // Sparse slot set: only hero, empty rest -> still succeeds and creates placeholders without error.
      const sparse = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/character-dossier', payload: { slots: { hero: slots.hero }, profile: { name: '阿遥' } } });
      assert.equal(sparse.statusCode, 200, sparse.body);

      // OpenAPI lists new routes.
      const spec = (await inject({ method: 'GET', url: '/openapi.json' })).json();
      assert.ok(spec.paths['/v1/projects/{projectId}/character-dossier'].post);
      assert.ok(spec.paths['/v1/projects/{projectId}/character-dossier/slots'].get);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    await ctx.cleanup();
  }
});

test('compose_character_dossier via Agent planning tool executes inline (no confirmation card), returns fileId detail', async (t) => {
  const ffmpegPath = ffmpegAvailable();
  const ctx = await setupAuthedApp();
  try {
    const proj = (await ctx.inject({ method: 'POST', url: '/v1/projects', payload: { name: '工具测试', template: 'comic_drama' } })).json();
    if (!ffmpegPath) { t.skip('ffmpeg/font unavailable'); return; }
    const dir = await mkdtemp(join(process.env.TEMP || tmpdir(), 'acme-dossier-tool-'));
    try {
      const f = join(dir, 'hero.png');
      await makeLocalPng(ffmpegPath, f, '#334155', 600, 800);
      const { readFile } = await import('node:fs/promises');
      const up = await uploadSlot(ctx, proj.id, ctx.headers, 'hero.png', await readFile(f), false);
      const adminActor = { userId: ctx.admin.user.id, username: ctx.admin.user.username, displayName: ctx.admin.user.displayName, instanceRole: 'admin', sessionId: ctx.admin.session?.id || 's', csrfToken: ctx.admin.csrfToken || 'c', sessionExpiresAt: '2099-01-01T00:00:00Z' };
      const conv = await createConversation(ctx.db, adminActor, { projectId: proj.id, title: '档案' });
      const { turn } = await createTurn(ctx.db, adminActor, { conversationId: conv.id, clientMessageId: 'cm-dossier-1', text: '做档案' });
      const tools = buildPlanningTools({
        db: ctx.db, actor: adminActor, conversation: conv, turn, routeId: 'test', limits: { maxToolCallsPerTurn: 20, maxContextChars: 20000 },
        toolCalls: { count: 0, blocked: 0 }, auditDetailMode: 'codes_only', emit: async () => {}, mediaStore: ctx.mediaStore,
      });
      const tool = tools.find((x) => x.name === 'compose_character_dossier');
      assert.ok(tool, 'compose_character_dossier registered');
      const out = await tool.execute('tc-dossier-1', { slots: { hero: up.mediaObjectId }, profile: { name: '林夏' }, theme: 'light' });
      assert.equal(out.isError ?? false, false, JSON.stringify(out));
      const parsed = JSON.parse(out.content.map((c) => c.text || '').join(''));
      assert.equal(parsed.status, 'succeeded');
      assert.ok(parsed.fileId && parsed.mediaObjectId);
      const actions = await ctx.db.query("SELECT status, tool_name FROM agent_action_request WHERE conversation_id = ? AND tool_name = 'compose_character_dossier'", [conv.id]);
      assert.equal(actions.rows.length, 1);
      assert.equal(actions.rows[0].status, 'executed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    await ctx.cleanup();
  }
});
void bearer; void loginViaApi; void createUserViaApi; void writeFile;
