/**
 * Local review instance: boots a real API on SQLite with a configured planning route, prices the
 * route operations, and seeds a project with shots plus a seller-level budget.
 *
 * The planning provider is the Pi `fauxProvider` stream, which the server accepts through its
 * `planningStreamFn` test hook. That means the studio exercises the real conversation routes,
 * event log, frozen quotes, confirmations and batch dispatch — only the model's replies are pre-
 * scripted, because no external provider is called from a review machine.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../server/dist/app.js';
import { createSqliteDatabase } from '../../server/dist/db/sqlite.js';
import { createLocalMediaStore } from '../../server/dist/media/store.js';
import { createSecretBox } from '../../server/dist/secrets.js';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';

const port = Number(process.env.API_PORT ?? 8787);
const dir = await mkdtemp(join(tmpdir(), 'acme-web-preview-'));
const db = createSqliteDatabase(join(dir, 'preview.sqlite'));
await db.migrate();
const mediaStore = createLocalMediaStore(join(dir, 'media'));
const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'planner-1', maxTokens: 2048 }] });
const app = buildApp({ logger: false, database: db, mediaStore, secretBox: createSecretBox(Buffer.alloc(32, 9)), planningStreamFn: faux.provider.streamSimple });

const admin = (await app.inject({
  method: 'POST', url: '/v1/auth/bootstrap',
  payload: { username: 'admin', password: 'admin-password-123', displayName: '管理员' },
})).json();
const adminH = { authorization: 'Bearer ' + admin.token };
const asAdmin = (opts) => app.inject({ ...opts, headers: { ...adminH, ...(opts.headers ?? {}) } });

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
async function channel(name, modelId, operations, items, region = 'cn') {
  const ch = (await asAdmin({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name, protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region, concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-preview-123456' },
  })).json();
  for (const operation of operations) {
    await asAdmin({ method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities', payload: { modelId, modelVersion: 'v1', operation, region, documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT } });
    await asAdmin({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':v1:' + operation, channelId: ch.id, region } });
  }
  await asAdmin({ method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates', payload: { version: 'v1', currency: 'CNY', items } });
}

await channel('规划通道', 'planner-1', ['text.chat'], [{ operation: 'text.chat', unit: 'token', unitAmount: 2, minimumCharge: 5 }]);
await channel('本地派生通道', 'local-derive', ['derive.local'], [{ operation: 'derive.local', unit: 'request', unitAmount: 300, minimumCharge: 300 }]);
await channel('图像通道', 'image-1', ['image.reference'], [{ operation: 'image.reference', unit: 'image', unitAmount: 700 }]);
await channel('视频通道', 'video-1', ['video.firstFrame'], [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 200 }]);

await asAdmin({
  method: 'PUT', url: '/v1/admin/agent/planning-config',
  payload: { channelId: (await asAdmin({ method: 'GET', url: '/v1/admin/channels' })).json().channels.find((c) => c.name === '规划通道').id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn', operation: 'text.chat', conversationCostLimitMinor: 5000, turnCostLimitMinor: 1000, maxOutputTokens: 512, turnTimeoutMs: 15000 },
});

// Only the installation-level fixtures live here: an admin, priced routes, the planning route and
// a director account. Projects are created per review run by the browser check, so a small seeded
// budget is not consumed by the previous run.
await asAdmin({ method: 'POST', url: '/v1/admin/users', payload: { username: 'director', password: 'director-pass-123', displayName: '陈导' } });

process.stdout.write(JSON.stringify({ api: 'http://127.0.0.1:' + port }) + '\n');

await app.listen({ port, host: '127.0.0.1' });

// The scripted planner: first turn proposes a skill plan and quotes, later turns acknowledge.
// The scripted planner: each turn reads context, proposes the skill plan, then answers in prose.
// The queue is refilled after every completed turn so a review session can keep chatting.
function fill() {
  const stamp = Date.now().toString(36);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('read_project_context', { maxChars: 1500 }, { id: 'call-ctx-' + stamp })]),
    fauxAssistantMessage([fauxToolCall('propose_skill_plan', { goal: '先建立画风与角色设定，再逐镜出分镜和 5 秒试拍', skillPackageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'] }, { id: 'call-plan-' + stamp })]),
    fauxAssistantMessage([fauxText('计划已更新：先用画风与角色设定打底，再逐镜生成分镜和试拍。右侧的报价卡可以缩小镜头范围、重新报价，一次确认即可整批开始。')]),
  ]);
}
fill();
setInterval(fill, 3000).unref();
