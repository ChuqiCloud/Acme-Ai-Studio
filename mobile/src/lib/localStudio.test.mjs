import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'mobile-dual-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const name of ['pairing', 'localStudio']) {
  const source = readFileSync(join(root, 'src', 'lib', name + '.ts'), 'utf8');
  const out = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  writeFileSync(join(dir, name + '.mjs'), out.code, 'utf8');
}
const pairing = await import(pathToFileURL(join(dir, 'pairing.mjs')).href);
const ls = await import(pathToFileURL(join(dir, 'localStudio.mjs')).href);

test('pairing payload parses legacy code, P2P QR with linkSecret, and pasted URLs', () => {
  assert.equal(pairing.parsePairingPayload('ABC-DEF').code, 'ABCDEF');
  const p = pairing.parsePairingPayload('acme-studio://pair?code=GHJ-KMN&p2p=1&secret=abcdef0123456789abcdef&url=' + encodeURIComponent('http://192.168.1.5:8000'));
  assert.equal(p.code, 'GHJKMN');
  assert.equal(p.linkSecret, 'abcdef0123456789abcdef');
  assert.equal(p.p2p, true);
  assert.equal(p.url, 'http://192.168.1.5:8000');
  assert.equal(pairing.pairingCodeFromQrPayload('acme-studio://pair?code=ABC-DEF&p2p=1&secret=xyz0123456789abcd'), 'ABCDEF');
});

function makeMemFs(fakeFetch) {
  const texts = new Map();
  const bytes = new Map();
  return {
    texts, bytes,
    async readText(p) { return texts.has(p) ? texts.get(p) : null; },
    async writeText(p, t) { texts.set(p, t); },
    async writeBytes(p, b) { bytes.set(p, b); return 'file:///' + p; },
    async readBytesAsDataUri(p, ct) { return 'data:' + (ct || 'image/png') + ';base64,' + Buffer.from(bytes.get(p) || []).toString('base64'); },
    async exists(p) { return texts.has(p) || bytes.has(p); },
    async download(url, rel, headers) {
      const r = await fakeFetch(url, { method: 'GET', headers: headers || {} });
      if (!r.ok) throw new Error('download http ' + r.status);
      bytes.set(rel, new Uint8Array(await r.arrayBuffer()));
      return 'file:///' + rel;
    },
  };
}

function makeKeys(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async getItem(k) { return store.get(k) ?? null; },
    async setItem(k, v) { store.set(k, v); },
    async deleteItem(k) { store.delete(k); },
  };
}

async function setupEngine(providerKind, model, extra = {}) {
  const fakeFetch = extra.fakeFetch;
  const fs = makeMemFs(fakeFetch);
  const securePort = ls.createSecureByokKeyStore(makeKeys());
  const preset = ls.getProviderPreset(providerKind);
  const engine = ls.createLocalStudioEngine({ fs, keys: securePort, fetchImpl: fakeFetch, sleep: async () => {}, idGen: (() => { let i = 0; return () => 'g-' + (++i); })() });
  await engine.saveProfile(extra.scope || 'image', {
    baseUrl: extra.baseUrl || preset.defaultBaseUrl,
    model,
    protocolPreference: extra.protocol || 'auto',
    provider: providerKind,
  }, 'sk-test-key');
  return { engine, fs };
}

test('joinApiUrl never duplicates or clobbers version segments across vendor base URLs', () => {
  assert.equal(ls.joinApiUrl('https://ark.cn-beijing.volces.com/api/v3', '/api/v3', '/images/generations'), 'https://ark.cn-beijing.volces.com/api/v3/images/generations');
  assert.equal(ls.joinApiUrl('https://open.bigmodel.cn/api/paas/v4', '/api/paas/v4', '/videos/generations'), 'https://open.bigmodel.cn/api/paas/v4/videos/generations');
  assert.equal(ls.joinApiUrl('https://api.openai.com/v1', '/v1', '/videos'), 'https://api.openai.com/v1/videos');
  assert.equal(ls.joinApiUrl('https://api.openai.com', '/v1', '/videos'), 'https://api.openai.com/v1/videos');
  assert.equal(ls.joinApiUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', '/v1', '/models'), 'https://dashscope.aliyuncs.com/compatible-mode/v1/models');
  assert.equal(ls.joinApiUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', '/v1', '/images/generations'), 'https://dashscope.aliyuncs.com/compatible-mode/v1/images/generations');
  assert.equal(ls.joinApiUrl('https://open.bigmodel.cn/api/paas/v4', '/v1', '/images/generations'), 'https://open.bigmodel.cn/api/paas/v4/images/generations');
  assert.equal(ls.joinApiUrl('https://ark.cn-beijing.volces.com/api/v3', '/v1', '/models'), 'https://ark.cn-beijing.volces.com/api/v3/models');
  assert.equal(ls.joinApiUrl('https://api.deepseek.com', '/v1', '/models'), 'https://api.deepseek.com/v1/models');
  assert.equal(ls.joinApiUrl('https://api.minimaxi.com/v1/video_generation', '/v1', '/video_generation'), 'https://api.minimaxi.com/v1/video_generation');
});

test('P2P ECDH key generation never relies on @noble cached globalThis.crypto (Hermes compatibility)', () => {
  const cryptoTs = readFileSync(join(root, 'src', 'lib', 'p2p', 'shared', 'crypto.ts'), 'utf8');
  assert.ok(!/utils\.randomSecretKey\s*\(/.test(cryptoTs), 'must not call @noble randomSecretKey()');
  const entry = readFileSync(join(root, 'index.ts'), 'utf8');
  assert.ok(entry.indexOf("./src/lib/p2p/polyfillCrypto") < entry.indexOf('expo'), 'polyfill must run before any other imports in index.ts');
});

test('all 9 provider presets resolve /models URLs that actually exist on each platform', () => {
  const expected = {
    ark: 'https://ark.cn-beijing.volces.com/api/v3/models',
    dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
    zhipu: 'https://open.bigmodel.cn/api/paas/v4/models',
    minimax: 'https://api.minimaxi.com/v1/models',
    siliconflow: 'https://api.siliconflow.cn/v1/models',
    openai: 'https://api.openai.com/v1/models',
    moonshot: 'https://api.moonshot.cn/v1/models',
    deepseek: 'https://api.deepseek.com/v1/models',
  };
  for (const p of ls.BYOK_PROVIDERS) {
    if (!p.defaultBaseUrl) continue;
    const url = ls.joinApiUrl(p.defaultBaseUrl, '/v1', '/models');
    assert.equal(url, expected[p.kind], 'preset ' + p.kind + ' /models URL mismatch');
    assert.ok(!url.includes('/v1/v1/'), 'no double /v1 for ' + p.kind);
  }
});

test('fetchRemoteModels pulls real /models endpoints per provider with Bearer auth and ranks image/video models first', async () => {
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    seen.push({ url: String(url), auth: init.headers.authorization });
    return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'doubao-seedream-4-5-251128' }, { id: 'ep-202512310001-abcde' }, { id: 'doubao-seedance-1-5-pro-251215' }] }), { status: 200 });
  };
  const fs = makeMemFs(fakeFetch);
  const kv = makeKeys({ 'acme.byok.apikey.image.v1': 'sk-saved', 'acme.byok.apikey.origin.image.v1': 'https://ark.cn-beijing.volces.com' });
  const keys = ls.createSecureByokKeyStore(kv);
  const engine = ls.createLocalStudioEngine({ fs, keys, fetchImpl: fakeFetch, sleep: async () => {} });
  const r = await engine.fetchRemoteModels({ scope: 'image', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', provider: 'ark' });
  assert.equal(seen[0].url, 'https://ark.cn-beijing.volces.com/api/v3/models');
  assert.equal(seen[0].auth, 'Bearer sk-saved');
  assert.equal(r.recommended[0], 'doubao-seedream-4-5-251128');
  assert.ok(r.models.includes('ep-202512310001-abcde'), 'endpoint IDs are preserved for user');
  await engine.fetchRemoteModels({ scope: 'image', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', provider: 'zhipu', apiKey: 'zk' });
  assert.equal(seen[1].url, 'https://open.bigmodel.cn/api/paas/v4/models');
  await assert.rejects(
    () => engine.fetchRemoteModels({ scope: 'image', baseUrl: 'https://attacker.example/v1', provider: 'custom' }),
    /Key/
  );
  assert.equal(seen.length, 2, 'no request was sent to unbound origin with stored key');
});

test('BYOK keys live only in SecureStore port; local image & video work with PC completely offline and survive engine restart', async () => {
  let pollCount = 0;
  const fakeFetch = async (url, init = {}) => {
    assert.ok(!String(url).startsWith('http://127.0.0.1'), 'standalone mode NEVER calls localhost PC');
    if (String(url).includes('/images/generations')) {
      assert.equal(init.method, 'POST');
      return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('PNG-BYTES').toString('base64') }] }), { status: 200 });
    }
    if (String(url).includes('/videos/generations') && init.method === 'POST') {
      return new Response(JSON.stringify({ request_id: 'req-123' }), { status: 200 });
    }
    if (String(url).endsWith('/videos/req-123')) {
      pollCount += 1;
      return new Response(JSON.stringify(pollCount < 2 ? { status: 'pending' } : { status: 'done', video: { url: 'https://cdn.example/video.mp4' } }), { status: 200 });
    }
    if (String(url) === 'https://cdn.example/video.mp4') {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    }
    throw new Error('unexpected url ' + url);
  };
  const fs = makeMemFs(fakeFetch);
  const kv = makeKeys();
  const securePort = ls.createSecureByokKeyStore(kv);
  const engine = ls.createLocalStudioEngine({ fs, keys: securePort, fetchImpl: fakeFetch, sleep: async () => {}, idGen: (() => { let i = 0; return () => 'id-' + (++i); })() });
  await engine.saveProfile('image', { baseUrl: 'https://api.example.com', model: 'gpt-image-1', protocolPreference: 'auto' }, 'sk-image-secret');
  await engine.saveProfile('video', { baseUrl: 'https://api.example.com', model: 'grok-imagine-video', protocolPreference: 'auto' }, 'sk-video-secret');
  assert.equal(kv.store.get('acme.byok.apikey.image.v1'), 'sk-image-secret');
  assert.equal(fs.texts.has('acme.byok.apikey.image.v1'), false, 'API key MUST NOT be written to plain filesystem');

  const proj = await engine.createProject({ name: '电脑关机也能拍', aspect: '9:16' });
  const img = await engine.generateImage({ projectId: proj.id, prompt: '雨夜霓虹街道' });
  assert.equal(img.status, 'succeeded', img.error);
  assert.equal(img.localFiles.length, 1);
  assert.ok(img.previewDataUri.startsWith('data:image/png;base64,'));

  const vid = await engine.generateVideo({ projectId: proj.id, prompt: '镜头推进', maxPollAttempts: 10, pollIntervalMs: 1 });
  assert.equal(vid.status, 'succeeded', vid.error);
  assert.equal(vid.localFiles.length, 1);

  const engine2 = ls.createLocalStudioEngine({ fs, keys: securePort, fetchImpl: fakeFetch, sleep: async () => {} });
  assert.equal((await engine2.listProjects()).length, 1);
  assert.equal((await engine2.listGenerations(proj.id)).every((g) => g.status === 'succeeded'), true);
});

test('Volcengine Ark official contracts: images/generations + contents/generations/tasks with first_frame role', async () => {
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    seen.push({ url: String(url), body: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null, headers: init.headers });
    if (url.endsWith('/images/generations')) return new Response(JSON.stringify({ data: [{ url: 'https://ark-cdn/img.png' }] }), { status: 200 });
    if (url.endsWith('/contents/generations/tasks') && init.method === 'POST') return new Response(JSON.stringify({ id: 'ark-task-1' }), { status: 200 });
    if (url.endsWith('/contents/generations/tasks/ark-task-1')) return new Response(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://ark-cdn/v.mp4' } }), { status: 200 });
    if (url === 'https://ark-cdn/img.png' || url === 'https://ark-cdn/v.mp4') return new Response(new Uint8Array([1, 2]), { status: 200 });
    throw new Error('unexpected ' + url);
  };
  const { engine } = await setupEngine('ark', 'doubao-seedream-4-5-251128', { fakeFetch, scope: 'image' });
  await engine.saveProfile('video', { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedance-1-5-pro-251215', protocolPreference: 'auto', provider: 'ark' }, 'sk-test-key');
  const proj = await engine.createProject({ name: 'ark' });
  const img = await engine.generateImage({ projectId: proj.id, prompt: '山城夜景', size: '1024x1024' });
  assert.equal(img.status, 'succeeded', img.error);
  assert.equal(seen[0].url, 'https://ark.cn-beijing.volces.com/api/v3/images/generations');
  assert.equal(seen[0].body.watermark, false);

  const ff = 'data:image/png;base64,' + Buffer.from('png').toString('base64');
  const vid = await engine.generateVideo({ projectId: proj.id, prompt: '推进镜头', firstFrameDataUri: ff, aspect: '9:16', durationSeconds: 5, pollIntervalMs: 1 });
  assert.equal(vid.status, 'succeeded', vid.error);
  const vPost = seen.find((s) => s.url.endsWith('/contents/generations/tasks') && s.body);
  assert.ok(vPost, 'Ark video POST was sent');
  assert.equal(vPost.url, 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
  assert.equal(vPost.body.content[1].role, 'first_frame');
  assert.equal(vPost.body.duration, 5);
  assert.equal(vPost.body.ratio, '9:16');
});

test('DashScope native contracts: X-DashScope-Async header, compatible-mode base stripped, task poll SUCCEEDED with results and video_url', async () => {
  const seen = [];
  let imgPolls = 0;
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    seen.push({ url: u, method: init.method || 'GET', headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (u === 'https://dashscope.aliyuncs.com/api/v1/services/aigc/image-generation/generation') {
      return new Response(JSON.stringify({ output: { task_id: 'ds-img-1', task_status: 'PENDING' } }), { status: 200 });
    }
    if (u === 'https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis') {
      return new Response(JSON.stringify({ output: { task_id: 'ds-vid-1', task_status: 'PENDING' } }), { status: 200 });
    }
    if (u === 'https://dashscope.aliyuncs.com/api/v1/tasks/ds-img-1') {
      imgPolls++;
      return new Response(JSON.stringify({ output: imgPolls < 2 ? { task_status: 'RUNNING' } : { task_status: 'SUCCEEDED', results: [{ url: 'https://oss.example/img.png' }] } }), { status: 200 });
    }
    if (u === 'https://dashscope.aliyuncs.com/api/v1/tasks/ds-vid-1') {
      return new Response(JSON.stringify({ output: { task_status: 'SUCCEEDED', video_url: 'https://oss.example/v.mp4' } }), { status: 200 });
    }
    if (u.startsWith('https://oss.example/')) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    throw new Error('unexpected ' + u);
  };
  const { engine } = await setupEngine('dashscope', 'wan2.6-t2i', { fakeFetch, scope: 'image' });
  await engine.saveProfile('video', { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'wan2.6-t2v', protocolPreference: 'auto', provider: 'dashscope' }, 'sk-test-key');
  const proj = await engine.createProject({ name: 'ds' });
  const img = await engine.generateImage({ projectId: proj.id, prompt: '橘猫', size: '960x1696' });
  assert.equal(img.status, 'succeeded', img.error);
  assert.equal(seen[0].headers['X-DashScope-Async'], 'enable');
  assert.equal(seen[0].body.input.messages[0].content[0].text, '橘猫');
  assert.equal(seen[0].body.parameters.size, '960*1696');

  const vid = await engine.generateVideo({ projectId: proj.id, prompt: '猫跑过窗台', aspect: '16:9', pollIntervalMs: 1 });
  assert.equal(vid.status, 'succeeded', vid.error);
  const vsub = seen.find((s) => s.url.endsWith('video-synthesis'));
  assert.equal(vsub.headers['X-DashScope-Async'], 'enable');
  assert.equal(vsub.body.parameters.ratio, '16:9');
});

test('Zhipu official contracts: /paas/v4/images/generations, /paas/v4/videos/generations, /paas/v4/async-result/{id}', async () => {
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    seen.push({ url: u, body: init.body ? JSON.parse(init.body) : null });
    if (u.endsWith('/images/generations')) return new Response(JSON.stringify({ data: [{ url: 'https://z-cdn/img.png' }] }), { status: 200 });
    if (u.endsWith('/videos/generations')) return new Response(JSON.stringify({ id: 'zvid-1', task_status: 'PROCESSING' }), { status: 200 });
    if (u.endsWith('/async-result/zvid-1')) return new Response(JSON.stringify({ task_status: 'SUCCESS', video_result: [{ url: 'https://z-cdn/v.mp4' }] }), { status: 200 });
    if (u.startsWith('https://z-cdn/')) return new Response(new Uint8Array([1]), { status: 200 });
    throw new Error('unexpected ' + u);
  };
  const { engine } = await setupEngine('zhipu', 'glm-image', { fakeFetch, scope: 'image' });
  await engine.saveProfile('video', { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'cogvideox-3', protocolPreference: 'auto', provider: 'zhipu' }, 'sk-test-key');
  const proj = await engine.createProject({ name: 'z' });
  const img = await engine.generateImage({ projectId: proj.id, prompt: '星夜' });
  assert.equal(img.status, 'succeeded', img.error);
  assert.equal(seen[0].url, 'https://open.bigmodel.cn/api/paas/v4/images/generations');
  const vid = await engine.generateVideo({ projectId: proj.id, prompt: '流星划过', durationSeconds: 5, pollIntervalMs: 1 });
  assert.equal(vid.status, 'succeeded', vid.error);
  assert.ok(seen.some((s) => s.url === 'https://open.bigmodel.cn/api/paas/v4/async-result/zvid-1'));
});

test('MiniMax V2 + Image contracts and legacy V1 file_id retrieve flow', async () => {
  const seen = [];
  const fakeFetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u === 'https://api.minimaxi.com/v1/images/generations') return new Response(JSON.stringify({ data: [{ url: 'https://mm-cdn/i.jpg' }], base_resp: { status_code: 0 } }), { status: 200 });
    if (u === 'https://api.minimaxi.com/v2/video_generation') return new Response(JSON.stringify({ task_id: 'mm-v2-1', base_resp: { status_code: 0 } }), { status: 200 });
    if (u === 'https://api.minimaxi.com/v2/query/video_generation/mm-v2-1') return new Response(JSON.stringify({ task: { status: 'succeeded', content: { url: 'https://mm-cdn/v2.mp4' } } }), { status: 200 });
    if (u === 'https://api.minimaxi.com/v1/video_generation') return new Response(JSON.stringify({ task_id: 'mm-v1-1', base_resp: { status_code: 0 } }), { status: 200 });
    if (u === 'https://api.minimaxi.com/v1/query/video_generation?task_id=mm-v1-1') return new Response(JSON.stringify({ status: 'Success', file_id: '7788' }), { status: 200 });
    if (u === 'https://api.minimaxi.com/v1/files/retrieve?file_id=7788') return new Response(JSON.stringify({ file: { download_url: 'https://mm-cdn/v1.mp4' } }), { status: 200 });
    if (u.startsWith('https://mm-cdn/')) return new Response(new Uint8Array([1]), { status: 200 });
    throw new Error('unexpected ' + u);
  };
  const { engine } = await setupEngine('minimax', 'MiniMax-H3-Image', { fakeFetch, scope: 'image' });
  await engine.saveProfile('video', { baseUrl: 'https://api.minimaxi.com', model: 'MiniMax-H3', protocolPreference: 'auto', provider: 'minimax' }, 'sk-test-key');
  const proj = await engine.createProject({ name: 'mm' });
  const img = await engine.generateImage({ projectId: proj.id, prompt: '海报', aspect: '16:9' });
  assert.equal(img.status, 'succeeded', img.error);
  const v2 = await engine.generateVideo({ projectId: proj.id, prompt: '海浪', durationSeconds: 5, pollIntervalMs: 1 });
  assert.equal(v2.status, 'succeeded', v2.error);
  await engine.saveProfile('video', { baseUrl: 'https://api.minimaxi.com', model: 'MiniMax-Hailuo-2.3', protocolPreference: 'auto', provider: 'minimax' }, 'sk-test-key');
  const v1 = await engine.generateVideo({ projectId: proj.id, prompt: '月光', durationSeconds: 6, pollIntervalMs: 1 });
  assert.equal(v1.status, 'succeeded', v1.error);
  assert.ok(seen.includes('https://api.minimaxi.com/v1/files/retrieve?file_id=7788'));
});

test('OpenAI video uses multipart form + /content stream download with Bearer auth; submit network failure never blind-retried', async () => {
  let contentHeaders = null;
  const fakeFetch = async (url, init = {}) => {
    if (init.method === 'POST') {
      assert.ok(init.body instanceof FormData, 'OpenAI video POST is multipart FormData');
      assert.equal(init.body.get('model'), 'sora-2');
      return new Response(JSON.stringify({ id: 'video_abc', status: 'queued' }), { status: 200 });
    }
    if (String(url).endsWith('/videos/video_abc')) {
      return new Response(JSON.stringify({ id: 'video_abc', status: 'completed' }), { status: 200 });
    }
    if (String(url).endsWith('/videos/video_abc/content')) {
      contentHeaders = init.headers;
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    }
    throw new Error('unexpected ' + url);
  };
  const { engine } = await setupEngine('openai', 'sora-2', { fakeFetch, scope: 'video', baseUrl: 'https://api.openai.com' });
  const r = await engine.generateVideo({ projectId: 'p', prompt: '猫弹钢琴', durationSeconds: 4, aspect: '16:9', pollIntervalMs: 1 });
  assert.equal(r.status, 'succeeded', r.error);
  assert.equal(contentHeaders.authorization, 'Bearer sk-test-key');

  let networkPosts = 0;
  const failFetch = async () => { networkPosts++; throw new Error('socket hang up'); };
  const { engine: eng2 } = await setupEngine('openai', 'sora-2', { fakeFetch: failFetch, scope: 'video' });
  const f = await eng2.generateVideo({ projectId: 'p1', prompt: 'test' });
  assert.equal(f.status, 'submit_unknown');
  assert.equal(networkPosts, 1, 'submit must be attempted exactly once');
});
