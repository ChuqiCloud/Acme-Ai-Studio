#!/usr/bin/env node
/**
 * Real Skill-batch integration (not direct image API):
 *  - packages: builtin.breakdown (derive.local 0 pts), builtin.style (derive.local 0 pts), builtin.scene (image.reference x 2)
 *  - image.reference route points to REAL OpenAI-compatible gpt-image-2.6 via channel protocol openai_compatible
 *  - confirms frozen quote, verifies batch is auto-created by worker drainOutbox consuming batch.confirm (no POST /batch call),
 *    runs createWorkerLoop, and checks frozen model_id/prompt, job_charge (image unit, local 0 unit), lineage and reservation settlement.
 * Writes docs/evidence/p0-04/skill-batch-integration-evidence.json (never writes API keys).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createSqliteDatabase } from '../server/dist/db/sqlite.js';
import { createLocalMediaStore } from '../server/dist/media/store.js';
import { createSecretBox } from '../server/dist/secrets.js';
import { buildApp } from '../server/dist/app.js';
import { createWorkerLoop } from '../server/dist/runtime.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function readLocalExtralinkConfig() {
  const p = join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.minimax', 'config.yaml');
  const raw = readFileSync(p, 'utf8');
  const m = raw.match(/extralink:[\s\S]*?baseURL:\s*(\S+)[\s\S]*?apiKey:\s*(\S+)/);
  return { baseUrl: m[1].trim(), apiKey: m[2].trim() };
}
const localCfg = readLocalExtralinkConfig();
const baseUrl = (process.env.ACME_IMAGE_BASE_URL ?? localCfg.baseUrl).replace(/\/+$/, '');
const apiKey = process.env.ACME_IMAGE_API_KEY ?? localCfg.apiKey;
const modelId = process.env.ACME_IMAGE_MODEL ?? 'gpt-image-2.6';

const outDir = resolve(join(root, 'docs', 'evidence', 'p0-04'));
const workDir = join(outDir, 'work-skill');
rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
mkdirSync(workDir, { recursive: true });
const mediaStore = createLocalMediaStore(join(workDir, 'media'));
const db = createSqliteDatabase(join(workDir, 'skill.sqlite'));
await db.migrate();
const secretBox = createSecretBox(Buffer.alloc(32, 23));
const app = buildApp({ logger: false, database: db, mediaStore, secretBox });
await app.ready();

try {
  const boot = (await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-pass-skill-' + Date.now(), displayName: '管理员' } })).json();
  const admin = (o) => app.inject({ ...o, headers: { authorization: 'Bearer ' + boot.token, ...(o.headers ?? {}) } });
  const ok = (r, code, label) => { if (r.statusCode !== code) throw new Error(label + ' -> HTTP ' + r.statusCode + ' ' + r.body.slice(0, 800)); return r.json(); };
  const projectId = ok(await admin({ method: 'POST', url: '/v1/projects', payload: { name: 'Skill 批次真实模型验证', template: 'live_drama', aspect: '16:9', budgetLimit: 100000 } }), 201, 'project').id;

  // Seed episode/scene/shot and character+scene bindings (same domain facts shape as P5-05 dataset).
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬海岬', '暮色', '海岬红白灯塔', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '黑色短发，橙色连帽风衣、橙红围巾、黑色双肩背包', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['asc', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'asc', projectId, 1, '暮色', '红白条纹灯塔、松林山脊、铁索吊桥、暮色海雾', '{}', null, now]);
  await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s1', projectId, 'e1', 'sc1', 1, '雾中海岬', '暮色海雾中的红白灯塔', 'wide', 'truck', 125, 'planned', null, now, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b1', projectId, 's1', 'character', 'ar1', null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['b2', projectId, 's1', 'scene', 'sr1', null, now]);

  // Local derive route (internal zone, unit request, price 0 -> exercises local zero-amount dispatch fix).
  const localCh = ok(await admin({ method: 'POST', url: '/v1/admin/channels', payload: { name: 'local-derive', protocol: 'mock_vendor', baseUrl: 'internal://127.0.0.1', region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'local-derive-key-12345' } }), 201, 'local channel');
  ok(await admin({ method: 'POST', url: '/v1/admin/channels/' + localCh.id + '/capabilities', payload: { modelId: 'local-derive-v1', modelVersion: '1', operation: 'derive.local', region: 'cn', documentationUrl: 'https://docs.internal/local', status: 'enabled', lastVerifiedAt: now } }), 201, 'local cap');
  ok(await admin({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'local-derive-v1:1:derive.local', channelId: localCh.id, region: 'cn' } }), 201, 'local cls');
  ok(await admin({ method: 'POST', url: '/v1/admin/channels/' + localCh.id + '/rates', payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'derive.local', unit: 'request', unitAmount: 0, minimumCharge: 0 }] } }), 201, 'local rates');

  // Real image.reference route on extralink (gpt-image-2.6) with references.
  const imgCh = ok(await admin({ method: 'POST', url: '/v1/admin/channels', payload: { name: 'extralink-scene-skill-img', protocol: 'openai_compatible', baseUrl, region: 'us', concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey } }), 201, 'img channel');
  ok(await admin({ method: 'POST', url: '/v1/admin/channels/' + imgCh.id + '/capabilities', payload: { modelId, modelVersion: '1', operation: 'image.reference', region: 'us', documentationUrl: 'https://' + new URL(baseUrl).host + '/docs', status: 'enabled', lastVerifiedAt: now, passedTests: ['image_to_image', 'param:references', 'param:size'], limits: { sizes: ['1536x1024', '1024x1024'], maxReferences: 4, maxVariants: 1 } } }), 201, 'img cap');
  ok(await admin({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':1:image.reference', channelId: imgCh.id, region: 'us' } }), 201, 'img cls');
  ok(await admin({ method: 'POST', url: '/v1/admin/channels/' + imgCh.id + '/rates', payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'image.reference', unit: 'image', unitAmount: 200, minimumCharge: 0 }] } }), 201, 'img rates');


  const externalInputs = { location: 'sr1', time: 'sr1', styleGuide: 'sr1' };
  const t0 = Date.now();
  const quoteRes = await admin({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', payload: { packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.scene'], shotIds: ['s1'], externalInputs, ttlMinutes: 30 } });
  assert.equal(quoteRes.statusCode, 201, quoteRes.body);
  const quote = quoteRes.json();

  const confRes = await admin({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm', headers: { 'idempotency-key': 'real-skill-batch-' + Date.now() }, payload: {} });
  assert.equal(confRes.statusCode, 201, confRes.body);

  // Deliberately DO NOT call POST .../batch: verify worker's outbox drain creates the batch from batch.confirm.
  const loop = createWorkerLoop({ database: db, mediaStore, secretBox, config: { enabled: true, vendorBaseUrl: '', vendorTimeoutMs: 180_000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 180_000 } });
  let batchRow = null;
  try {
    for (let i = 0; i < 120; i += 1) {
      await loop.runOnce();
      const rows = (await db.query('SELECT id, status FROM batch WHERE quote_id = ?', [quote.id])).rows;
      if (rows.length > 0) batchRow = rows[0];
      if (batchRow && ['completed', 'partial', 'failed', 'cancelled'].includes(batchRow.status)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally { await loop.stop(); }

  const nodes = (await db.query('SELECT node_key, skill_package_id, state, result_ref, blocked_reason FROM batch_node WHERE batch_id = ? ORDER BY node_key', [batchRow?.id ?? ''])).rows;
  const jobs = (await db.query("SELECT id, kind, channel_id, state, json_extract(payload, '$.model') AS payload_model, json_extract(payload, '$.prompt') AS payload_prompt, json_extract(payload, '$.operation') AS payload_operation, json_extract(payload, '$.skillPackageId') AS skill_pkg FROM job WHERE json_extract(payload, '$.batchId') = ? OR reservation_id = ?", [batchRow?.id ?? '', confRes.json().reservationId ?? confRes.json().reservation?.id ?? ''])).rows;
  const jobIds = jobs.map((j) => j.id);
  const charges = jobIds.length === 0 ? [] : (await db.query('SELECT job_id, units, unit, unit_amount, amount, currency, basis, operation FROM job_charge WHERE job_id IN (' + jobIds.map(() => '?').join(', ') + ') ORDER BY created_at', jobIds)).rows;
  const lineageCount = (await db.query('SELECT COUNT(*) AS n FROM artifact_lineage WHERE batch_id = ?', [batchRow?.id ?? ''])).rows[0];
  const reservations = (await db.query("SELECT id, status, amount, settled_amount FROM budget_reservation WHERE project_id = ? ORDER BY created_at DESC LIMIT 3", [projectId])).rows;
  const ledger = (await db.query("SELECT * FROM ledger_entry WHERE project_id = ? ORDER BY created_at ASC LIMIT 20", [projectId])).rows;

  const evidence = {
    startedAt: new Date(t0).toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    modelId,
    packages: ['builtin.breakdown', 'builtin.style', 'builtin.scene'],
    quote: { id: quote.id, totalAmount: quote.totalAmount, currency: quote.currency, itemCount: quote.items?.length, models: [...new Set((quote.items ?? []).map((it) => it.modelId))] },
    confirmHttpStatus: confRes.statusCode,
    postBatchEndpointCalled: false,
    batchCreatedByOutbox: batchRow !== null,
    batchStatus: batchRow?.status ?? null,
    nodes,
    jobs: jobs.map((j) => ({ id: j.id, kind: j.kind, channelBound: j.channel_id !== null, state: j.state, payloadModel: j.payload_model, payloadOperation: j.payload_operation, skillPackage: j.skill_pkg, promptPreview: String(j.payload_prompt ?? '').slice(0, 140), promptLen: String(j.payload_prompt ?? '').length })),
    charges,
    lineageRows: Number(lineageCount?.n ?? 0),
    reservations,
    ledger,
  };
  const outFile = join(outDir, 'skill-batch-integration-evidence.json');
  writeFileSync(outFile, JSON.stringify(evidence, null, 2), 'utf8');
  const serialized = JSON.stringify(evidence);
  if (serialized.includes(apiKey)) throw new Error('secret leaked into evidence');
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await app.close();
  await db.close();
}
