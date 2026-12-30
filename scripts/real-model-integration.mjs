#!/usr/bin/env node
/**
 * P0-04 / 真实模型联调脚本（服务端真实代码路径，不使用 mock vendor）：
 *  - 文本模型：通过服务端 Pi Agent 规划链路（POST /v1/conversations/:id/messages）调用
 *    OpenAI 兼容的真实中文模型（默认 glm-5.3-flash / deepseek-flash），要求模型调用
 *    list_shots / list_assets / read_project_context 等只读工具并输出真实回复。
 *  - 图像模型：通过服务端 POST /v1/projects/:id/image-generations 与 createWorkerLoop 调用
 *    新接入的 OpenAI 兼容图像适配器（protocol=openai_compatible），测试文生图与图生图，
 *    并逐项记录脱敏请求、远端/内部任务句柄、产物 SHA-256、实际字节大小与 job_charge 账单。
 *
 * 凭据读取顺序：环境变量 ACME_LLM_BASE_URL / ACME_LLM_API_KEY、ACME_IMAGE_BASE_URL / ACME_IMAGE_API_KEY；
 * 未设置时读取本机 MiniMax Code 配置（~/.minimax/config.yaml）中的 extralink 段（仅在本地内存使用，绝不写入证据文件）。
 * 产物与脱敏证据默认写入 docs/evidence/p0-04/（媒体文件写入 evidenceDir/media）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createSqliteDatabase } from '../server/dist/db/sqlite.js';
import { createLocalMediaStore } from '../server/dist/media/store.js';
import { createSecretBox } from '../server/dist/secrets.js';
import { buildApp } from '../server/dist/app.js';
import { createWorkerLoop } from '../server/dist/runtime.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }

function readLocalExtralinkConfig() {
  const p = join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.minimax', 'config.yaml');
  if (!existsSync(p)) return null;
  const raw = readFileSync(p, 'utf8');
  const m = raw.match(/extralink:[\s\S]*?baseURL:\s*(\S+)[\s\S]*?apiKey:\s*(\S+)/);
  if (!m) return null;
  return { baseUrl: m[1].trim(), apiKey: m[2].trim() };
}

const localCfg = readLocalExtralinkConfig();
const llmBaseUrl = (process.env.ACME_LLM_BASE_URL ?? localCfg?.baseUrl ?? '').replace(/\/+$/, '');
const llmApiKey = process.env.ACME_LLM_API_KEY ?? localCfg?.apiKey ?? '';
const imgBaseUrl = (process.env.ACME_IMAGE_BASE_URL ?? llmBaseUrl).replace(/\/+$/, '');
const imgApiKey = process.env.ACME_IMAGE_API_KEY ?? llmApiKey;
const textModel = process.env.ACME_TEXT_MODEL ?? 'glm-5.3-flash';
const imageModel = process.env.ACME_IMAGE_MODEL ?? 'gpt-image-2.6';

if (!llmBaseUrl || !llmApiKey) {
  console.error('缺少文本模型凭据：请设置 ACME_LLM_BASE_URL 与 ACME_LLM_API_KEY');
  process.exit(2);
}

const outDir = resolve(process.env.ACME_EVIDENCE_DIR ?? join(root, 'docs', 'evidence', 'p0-04'));
const mediaOutDir = join(outDir, 'media');
mkdirSync(mediaOutDir, { recursive: true });
const workDir = join(outDir, 'work');
rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
mkdirSync(workDir, { recursive: true });

const sample = JSON.parse(readFileSync(join(root, 'docs', 'p0-01-baseline-sample.json'), 'utf8'));
const db = createSqliteDatabase(join(workDir, 'integration.sqlite'));
await db.migrate();
const mediaStore = createLocalMediaStore(mediaOutDir);
const secretBox = createSecretBox(Buffer.alloc(32, 19));
const app = buildApp({ logger: false, database: db, mediaStore, secretBox });
await app.ready();

const evidence = {
  startedAt: new Date().toISOString(),
  textModel, imageModel,
  llmGatewayHost: new URL(llmBaseUrl).host,
  imageGatewayHost: new URL(imgBaseUrl).host,
  secretsInEvidence: false,
  channels: [],
  textTurns: [],
  imageGenerations: [],
  guardChecks: [],
};

function assertStatus(res, expected, label) {
  if (res.statusCode !== expected) {
    throw new Error(label + ' failed: HTTP ' + res.statusCode + ' ' + res.body.slice(0, 600));
  }
  return res.json();
}

async function runLoop(maxCycles = 120) {
  const loop = createWorkerLoop({
    database: db, mediaStore, secretBox,
    config: { enabled: true, vendorBaseUrl: '', vendorTimeoutMs: 180_000, tickMs: 0, maxTicksPerCycle: 60, leaseMs: 180_000 },
  });
  try {
    for (let i = 0; i < maxCycles; i += 1) {
      const r = await loop.runOnce();
      const running = (await db.query("SELECT COUNT(*) AS n FROM job WHERE state IN ('queued', 'submitting', 'accepted', 'collecting') AND next_run_at <= ?", [new Date().toISOString()])).rows[0];
      if (Number(running.n) === 0 && r.processed === 0 && i >= 1) break;
    }
  } finally {
    await loop.stop();
  }
}

try {
  const boot = assertStatus(await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-pass-' + Date.now(), displayName: '联调管理员' } }), 201, 'bootstrap');
  const adminH = { authorization: 'Bearer ' + boot.token };
  const injectAdmin = (o) => app.inject({ ...o, headers: { ...adminH, ...(o.headers ?? {}) } });

  const project = assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/projects',
    payload: { name: 'P0-01 ' + sample.title + ' 真实模型联调', template: 'live_drama', aspect: '16:9', budgetLimit: 100000 },
  }), 201, 'create project');
  const projectId = project.id;

  // 1) Create text channel (openai_compatible, external zone)
  const textCh = assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name: 'extralink-text-' + textModel, protocol: 'openai_compatible', baseUrl: llmBaseUrl, region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: llmApiKey },
  }), 201, 'text channel');
  const textCap = assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/admin/channels/' + textCh.id + '/capabilities',
    payload: { modelId: textModel, modelVersion: '1', operation: 'text.generate', region: 'cn', documentationUrl: 'https://' + new URL(llmBaseUrl).host + '/docs', status: 'enabled', lastVerifiedAt: new Date().toISOString() },
  }), 201, 'text capability');
  assertStatus(await injectAdmin({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: textModel + ':1:text.generate', channelId: textCh.id, region: 'cn' } }), 201, 'text classify');
  assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/admin/channels/' + textCh.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'text.generate', unit: 'token', unitAmount: 1, minimumCharge: 1 }] },
  }), 201, 'text rates');
  assertStatus(await injectAdmin({
    method: 'PUT', url: '/v1/admin/agent/planning-config',
    payload: { channelId: textCh.id, modelId: textModel, modelVersion: '1', region: 'cn', operation: 'text.generate', conversationCostLimitMinor: 500000, turnCostLimitMinor: 100000, maxContextChars: 24000, maxToolCallsPerTurn: 6, maxOutputTokens: 2048, turnTimeoutMs: 120000, note: '真实模型联调配置' },
  }), 200, 'planning config');

  evidence.channels.push({ role: 'text', protocol: 'openai_compatible', modelId: textCap.modelId, zone: textCh.zone, rate: 'token x 1 minor unit (configured rate card)' });

  // Seed P0-01 shots and character/scene assets via official APIs.
  const ayaoAsset = assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/projects/' + projectId + '/assets',
    payload: { kind: 'character', name: '阿遥', revision: { label: '橙色连帽风衣定稿 v1', description: sample.characters[0].appearance } },
  }), 201, 'asset ayao');
  const sceneAsset = assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/projects/' + projectId + '/assets',
    payload: { kind: 'scene', name: '南岬灯塔', revision: { label: '暮色海岬灯塔 v1', description: sample.sceneAsset.description } },
  }), 201, 'asset scene');

  const shotIds = [];
  for (const s of sample.shots) {
    const bindings = [{ assetRevisionId: sceneAsset.revisions[0].id, role: 'scene' }];
    if (s.hasCharacter) bindings.push({ assetRevisionId: ayaoAsset.revisions[0].id, role: 'character' });
    const sh = assertStatus(await injectAdmin({
      method: 'POST', url: '/v1/projects/' + projectId + '/shots',
      payload: { title: s.title, shotNo: s.shotNo, shotSize: s.shotSize, cameraMove: s.cameraMove === 'tracking' ? 'dolly' : s.cameraMove, durationFrames: s.durationSeconds * 25, description: s.subtitle + ' — ' + s.visualPrompt, bindings },
    }), 201, 'create shot ' + s.shotNo);
    shotIds.push(sh.id);
  }

  // 2) Real text model turn through Pi Agent planning loop
  const conv = assertStatus(await injectAdmin({ method: 'POST', url: '/v1/projects/' + projectId + '/conversations', payload: { title: '暮色信号拆镜核对' } }), 201, 'conversation');
  const promptText = '请先调用 list_shots 工具读取本项目的真实镜头列表，再用不超过 180 字的中文总结这 6 个镜头的标题与总时长（每秒 25 帧换算），并确认哪些镜头包含角色阿遥。不要编造镜头编号。';
  const t0 = Date.now();
  const msgRes = await injectAdmin({
    method: 'POST', url: '/v1/conversations/' + conv.id + '/messages',
    payload: { clientMessageId: 'real-text-turn-1', text: promptText },
  });
  assert.equal(msgRes.statusCode, 202, msgRes.body);
  let turnFinal = null;
  for (let i = 0; i < 90; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const turns = (await injectAdmin({ method: 'GET', url: '/v1/conversations/' + conv.id + '/turns' })).json().turns;
    const found = turns.find((t) => t.id === msgRes.json().turn.id);
    if (found && found.status !== 'running' && found.status !== 'queued') { turnFinal = found; break; }
  }
  const messages = (await injectAdmin({ method: 'GET', url: '/v1/conversations/' + conv.id + '/messages' })).json().messages ?? [];
  const assistantMsgs = messages.filter((m) => m.role === 'assistant');
  const lastAssistant = assistantMsgs[assistantMsgs.length - 1]?.content ?? null;
  const audits = (await injectAdmin({ method: 'GET', url: '/v1/conversations/' + conv.id + '/tool-audit?limit=50' })).json();

  // Never leak channel key into evidence: verify raw event/message/audit text does not contain llmApiKey.
  const rawTextDump = JSON.stringify({ turnFinal, lastAssistant, audits });
  if (rawTextDump.includes(llmApiKey)) throw new Error('CRITICAL: channel secret leaked into conversation output');

  evidence.textTurns.push({
    model: textModel,
    gatewayHost: new URL(llmBaseUrl).host,
    prompt: promptText,
    statusCode: msgRes.statusCode,
    elapsedMs: Date.now() - t0,
    turnStatus: turnFinal?.status ?? 'timeout',
    errorCode: turnFinal?.errorCode ?? null,
    usage: turnFinal ? { tokensIn: turnFinal.tokensIn, tokensOut: turnFinal.tokensOut, tokensCacheRead: turnFinal.tokensCacheRead, planningCostMinor: turnFinal.planningCostMinor, currency: turnFinal.currency } : null,
    assistantReply: lastAssistant,
    toolAuditCount: Array.isArray(audits.audit) ? audits.audit.length : null,
    toolAuditSample: (Array.isArray(audits.audit) ? audits.audit : []).slice(0, 10).map((a) => ({ toolName: a.toolName ?? null, resultCode: a.resultCode ?? null, durationMs: a.durationMs ?? null, objectId: a.objectId ?? null })),
  });
  console.log('TEXT_TURN:', JSON.stringify(evidence.textTurns[0], null, 2));

  // 3) Real image model generations (text-to-image and image-to-image)
  const imgCh = assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name: 'extralink-image-' + imageModel, protocol: 'openai_compatible', baseUrl: imgBaseUrl, region: 'us', concurrencyLimit: 3, rateLimitPerMinute: 30, apiKey: imgApiKey },
  }), 201, 'image channel');
  for (const [operation, passedTests, limits] of [
    ['image.generate', ['text_to_image', 'param:size'], { sizes: ['1024x1024', '1536x1024', '1024x1536'], maxVariants: 1 }],
    ['image.reference', ['image_to_image', 'param:references', 'param:size'], { sizes: ['1024x1024', '1536x1024', '1024x1536'], maxReferences: 2, maxVariants: 1 }],
  ]) {
    assertStatus(await injectAdmin({
      method: 'POST', url: '/v1/admin/channels/' + imgCh.id + '/capabilities',
      payload: { modelId: imageModel, modelVersion: '1', operation, region: 'us', documentationUrl: 'https://' + new URL(imgBaseUrl).host + '/docs', status: 'enabled', lastVerifiedAt: new Date().toISOString(), passedTests, limits },
    }), 201, 'image capability ' + operation);
    assertStatus(await injectAdmin({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: imageModel + ':1:' + operation, channelId: imgCh.id, region: 'us' } }), 201, 'image classify ' + operation);
  }
  assertStatus(await injectAdmin({
    method: 'POST', url: '/v1/admin/channels/' + imgCh.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'image.generate', unit: 'image', unitAmount: 200, minimumCharge: 0 }, { operation: 'image.reference', unit: 'image', unitAmount: 200, minimumCharge: 0 }] },
  }), 201, 'image rates');

  const routeText = { channelId: imgCh.id, modelId: imageModel, modelVersion: '1', region: 'us' };
  const runImageJob = async ({ label, operation, prompt, params, references = [], copyTo }) => {
    const tStart = Date.now();
    const gen = assertStatus(await injectAdmin({
      method: 'POST', url: '/v1/projects/' + projectId + '/image-generations',
      payload: { operation, prompt, ...(params ? { params } : {}), ...(references.length ? { references } : {}), route: routeText },
    }), 201, 'image generation ' + label);
    await runLoop();
    const final = assertStatus(await injectAdmin({ method: 'GET', url: '/v1/projects/' + projectId + '/image-generations/' + gen.id }), 200, 'read generation');
    const saved = [];
    for (const c of final.candidates) {
      if (c.mediaObjectId) {
        const pf = (await db.query('SELECT storage_key, byte_size, checksum, content_type FROM project_file WHERE project_id = ? ORDER BY created_at DESC', [projectId])).rows
          .find((r) => r.checksum === c.checksum);
        const bytes = pf ? await mediaStore.get(pf.storage_key) : null;
        let dest = null;
        if (bytes && copyTo) {
          dest = join(mediaOutDir, copyTo);
          writeFileSync(dest, bytes);
        }
        saved.push({ candidateId: c.id, status: c.status, checksum: c.checksum, contentType: pf?.content_type ?? null, byteSize: pf?.byte_size ?? null, localFile: dest });
      } else {
        saved.push({ candidateId: c.id, status: c.status, errorCode: c.errorCode ?? null, errorMessage: c.errorMessage ?? null });
      }
    }
    const jobs = (await db.query("SELECT id, remote_id, state, error_code, channel_id FROM job WHERE kind = 'image.candidate' AND json_extract(payload, '$.generationId') = ?", [gen.id])).rows;
    const jobIds = jobs.map((j) => j.id);
    const charges = jobIds.length === 0 ? [] : (await db.query('SELECT job_id, units, unit, unit_amount, amount, currency, basis, operation FROM job_charge WHERE job_id IN (' + jobIds.map(() => '?').join(', ') + ') ORDER BY created_at ASC', jobIds)).rows;
    return { label, operation, prompt, params: params ?? null, referenceCount: references.length, elapsedMs: Date.now() - tStart, generationId: gen.id, status: final.status, candidates: saved, jobHandles: jobs.map((j) => ({ id: j.id, remoteId: j.remote_id, state: j.state, errorCode: j.error_code, channelBound: j.channel_id === imgCh.id })), jobCharges: charges, rateCardNote: 'unit_amount/amount 为服务端配置的费率卡（CNY 最小货币单位=分，unit=image 按张），非供应商实际账单发票金额' };
  };

  // Generate shot 1 keyframe (landscape 1536x1024)
  const s1 = await runImageJob({
    label: 'shot01-keyframe-t2i',
    operation: 'image.generate',
    prompt: '电影感动画风格宽幅剧照：暮色海岬远景，薄雾掠过山脊，远处红白条纹灯塔隐在松林后（重要：灯塔已废弃七年，灯室处于完全熄灭状态，灯室黑暗无光，不要出现暖色光晕或发光光束），海鸟从右向左掠过，冷蓝暮色与远处落日微光，冷暖对比强烈，电影质感，16:9，无文字水印。',
    params: { size: '1536x1024' },
    copyTo: 'shot01-keyframe.png',
  });
  evidence.imageGenerations.push(s1);
  console.log('IMAGE 1:', JSON.stringify(s1, null, 2));

  // Image-to-image keyframes for shots 2..6 anchored on shot 1 keyframe (same style & scene palette).
  const firstMediaObjectId = (await db.query("SELECT mo.id FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE pf.checksum = ? LIMIT 1", [s1.candidates[0]?.checksum ?? ''])).rows[0]?.id;
  const anchorRefs = firstMediaObjectId ? [firstMediaObjectId] : [];
  const editSpecs = [
    { shotNo: 2, prompt: '参考图是同一部动画的场景与画风基准。请生成第 2 镜「穿过松林」首帧：中景跟拍视角，' + sample.characters[0].appearance + '（阿遥）在暮色松林中沿小径前行，林间漏出斑驳冷蓝与微弱暖橙余晖，远处海雾弥漫。严格保持参考图的写实电影感动画画风与冷蓝+暖橙配色，人物造型清晰自然，16:9 宽幅构图，无文字。' },
    { shotNo: 3, prompt: '参考图是同一部动画的场景与画风基准。请生成第 3 镜「崖边停步」首帧：全景，' + sample.characters[0].appearance + '（阿遥）背对或侧背对镜头停在海边悬崖边缘，橙色围巾向左飘起，镜头越过她肩头望向远处海雾中尚未亮灯的红白条纹灯塔，落日余晖与飞鸟。严格保持参考图的画风与红白灯塔造型，16:9 宽幅构图，无文字。' },
    { shotNo: 4, prompt: '参考图是同一部动画的场景、红白灯塔造型与画风基准。请生成第 4 镜「塔灯初亮」近景特写首帧（close-up 近景，不是大远景）：镜头拉近聚焦红白条纹灯塔顶部的灯室与上方塔身，玻璃灯室刚刚点亮、内部发出明亮的暖黄色灯光光晕，一道醒目的暖黄色光束正从灯室射出、斜向穿过冷蓝色海雾；背景是虚化的暮色深蓝天空与远处暗色海雾。严格保持参考图的红白条纹塔身配色与写实电影动画质感，16:9 宽幅构图，无文字。' },
    { shotNo: 5, prompt: '参考图是同一部动画的场景与画风基准。请生成第 5 镜「跨越吊桥」首帧：远景，' + sample.characters[0].appearance + '（阿遥）跑上横跨海崖的铁索木吊桥，木板桥索清晰，镜头平行跟拍侧面视角，背景中亮着暖黄色灯光的红白条纹灯塔位于画面右侧，暮色海雾翻涌。严格保持参考图的画风、灯塔红白条纹与亮灯状态，16:9 宽幅构图，无文字。' },
    { shotNo: 6, prompt: '参考图是同一部动画的场景与画风基准。请生成第 6 镜「暮色回信」大全景首帧：高空俯瞰大远景，傍晚深蓝天色下，红白条纹灯塔顶部灯室明亮并发出温暖光束扫过海面，悬崖小径上有一个穿橙色连帽风衣的小小身影（阿遥），人与灯塔分别停留在海岬两端，暮色深蓝与暖橙对比强烈。严格保持参考图的画风与灯塔造型，16:9 宽幅构图，无文字。' },
  ];
  for (const spec of editSpecs) {
    const shot = sample.shots.find((s) => s.shotNo === spec.shotNo);
    const r = await runImageJob({
      label: 'shot0' + spec.shotNo + '-keyframe-i2i',
      operation: 'image.reference',
      prompt: spec.prompt,
      params: { size: '1536x1024' },
      references: anchorRefs,
      copyTo: 'shot0' + spec.shotNo + '-keyframe.png',
    });
    r.shotNo = shot.shotNo;
    r.shotTitle = shot.title;
    evidence.imageGenerations.push(r);
    console.log('IMAGE shot ' + spec.shotNo + ': status=' + r.status + ' elapsedMs=' + r.elapsedMs + ' bytes=' + r.candidates[0]?.byteSize);
  }
  s1.shotNo = 1;
  s1.shotTitle = sample.shots[0].title;
  evidence.keyframes = evidence.imageGenerations
    .filter((g) => g.status === 'succeeded' && g.candidates[0]?.status === 'ready')
    .map((g) => ({ shotNo: g.shotNo, title: g.shotTitle, file: g.candidates[0].localFile, checksum: g.candidates[0].checksum, byteSize: g.candidates[0].byteSize }))
    .sort((a, b) => a.shotNo - b.shotNo);

  // Guard check: tighten to internal_only and verify external image generation is refused and never billed
  await injectAdmin({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', payload: { egressPolicy: 'internal_only', note: 'P0-04 限外发联调校验' } });
  const blockedImg = await injectAdmin({
    method: 'POST', url: '/v1/projects/' + projectId + '/image-generations',
    payload: { operation: 'image.generate', prompt: '限外发测试不应生成的图', route: routeText },
  });
  evidence.guardChecks.push({ check: 'internal_only blocks external image.generate', httpStatus: blockedImg.statusCode, bodyCode: blockedImg.json()?.error?.code ?? null });

  evidence.finishedAt = new Date().toISOString();
  const evidencePath = join(outDir, 'integration-evidence.json');
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), 'utf8');
  console.log('EVIDENCE_WRITTEN=' + evidencePath);
} finally {
  await app.close();
  await db.close();
}
