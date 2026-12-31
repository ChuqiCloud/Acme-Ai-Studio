import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const src = readFileSync(join(root, 'src', 'lib', 'modelSetup.ts'), 'utf8');
const out = await transform(src, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'model-setup-test-'));
const f = join(dir, 'modelSetup.mjs');
writeFileSync(f, out.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const ms = await import(pathToFileURL(f).href);

test('Ark preset maps video to ark_video and image to openai_compatible (both backed by real Worker adapters)', () => {
  assert.equal(ms.resolveBackendChannelProtocol('ark', 'image', ms.getModelPreset('ark').baseUrl), 'openai_compatible');
  assert.equal(ms.resolveBackendChannelProtocol('ark', 'video', ms.getModelPreset('ark').baseUrl), 'ark_video');
  assert.equal(ms.resolveBackendChannelProtocol('custom', 'video', 'https://ark.cn-beijing.volces.com/api/v3'), 'ark_video');
});

test('capability blueprint grants image tokens + sizes and routeId matching route_classification lookup', () => {
  const bp = ms.buildCapabilityBlueprint('doubao-seedream-4-5-251128', 'https://ark.cn-beijing.volces.com/api/v3', '2026-12-31T00:00:00.000Z');
  assert.equal(bp.operation, 'image.generate');
  assert.equal(bp.status, 'enabled');
  assert.ok(bp.passedTests.includes('text_to_image'));
  assert.ok(bp.passedTests.includes('param:size'));
  assert.ok(Array.isArray(bp.limits.sizes) && bp.limits.sizes.length > 0);
  assert.equal(bp.routeId, 'doubao-seedream-4-5-251128:default:image.generate');
  assert.equal(bp.family, 'image');

  const vid = ms.buildCapabilityBlueprint('doubao-seedance-1-5-pro-251215', 'https://ark.cn-beijing.volces.com/api/v3');
  assert.equal(vid.operation, 'video.generate');
  assert.equal(vid.family, 'video');
});

test('model name family classification avoids misclassifying wan image or H3 image as video', () => {
  assert.equal(ms.isVideoModelName('wan2.6-t2i'), false);
  assert.equal(ms.isVideoModelName('MiniMax-H3-Image'), false);
  assert.equal(ms.isVideoModelName('doubao-seedance-1-5-pro'), true);
  assert.equal(ms.isVideoModelName('grok-imagine-video'), true);
});

test('classifyPulledModels separates LLM chat models from embeddings/others and honors blueprint family override for ep- ids', () => {
  const g = ms.classifyPulledModels([
    { id: 'doubao-seedream-4-5-251128', family: 'image' },
    { id: 'doubao-seedance-1-5-pro', family: 'video' },
    { id: 'deepseek-v3-2', family: 'text' },
    { id: 'doubao-pro-32k', family: 'text' },
    { id: 'text-embedding-3-large', family: 'text' },
  ]);
  assert.deepEqual(g.image, ['doubao-seedream-4-5-251128']);
  assert.deepEqual(g.video, ['doubao-seedance-1-5-pro']);
  assert.ok(g.text.includes('deepseek-v3-2'));
  assert.ok(g.other.includes('text-embedding-3-large'));
  assert.equal(ms.isTextModelName('gpt-4o'), true);
  assert.equal(ms.isTextModelName('qwen-image'), false);
  const epVid = ms.buildCapabilityBlueprint('ep-20251201000000-abcd', 'https://ark.cn-beijing.volces.com/api/v3', '2026-12-31T00:00:00.000Z', 'video');
  assert.equal(epVid.operation, 'video.generate');
  assert.equal(epVid.family, 'video');
});

test('text models build text.chat blueprint + image/video auxiliary blueprints cover skill reference & first-frame tools', () => {
  const txt = ms.buildCapabilityBlueprint('deepseek-chat', 'https://api.deepseek.com/v1', '2026-12-31T00:00:00.000Z', 'text');
  assert.equal(txt.operation, 'text.chat');
  assert.equal(txt.family, 'text');
  assert.equal(txt.rateUnit, 'token');
  assert.equal(txt.routeId, 'deepseek-chat:default:text.chat');
  assert.equal(ms.buildAuxiliaryBlueprints(txt, 'https://api.deepseek.com/v1').length, 0);

  const img = ms.buildCapabilityBlueprint('doubao-seedream-4-5-251128', 'https://ark.cn-beijing.volces.com/api/v3', '2026-12-31T00:00:00.000Z', 'image');
  const imgAux = ms.buildAuxiliaryBlueprints(img, 'https://ark.cn-beijing.volces.com/api/v3');
  assert.equal(imgAux.length, 1);
  assert.equal(imgAux[0].operation, 'image.reference');
  assert.ok(imgAux[0].passedTests.includes('image_to_image'));
  assert.ok(imgAux[0].passedTests.includes('param:references'));

  const vid = ms.buildCapabilityBlueprint('doubao-seedance-1-5-pro', 'https://ark.cn-beijing.volces.com/api/v3', '2026-12-31T00:00:00.000Z', 'video');
  const vidAux = ms.buildAuxiliaryBlueprints(vid, 'https://ark.cn-beijing.volces.com/api/v3');
  assert.equal(vidAux.length, 1);
  assert.equal(vidAux[0].operation, 'video.firstFrame');
});
