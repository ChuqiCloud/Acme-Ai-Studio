import test from 'node:test';
import assert from 'node:assert/strict';
import { modelsEndpointForBaseUrl, discoverChannelModels } from '../dist/domain/model-discovery.js';

test('modelsEndpointForBaseUrl never duplicates /v1 and keeps vendor version roots', () => {
  assert.equal(modelsEndpointForBaseUrl('https://ark.cn-beijing.volces.com/api/v3'), 'https://ark.cn-beijing.volces.com/api/v3/models');
  assert.equal(modelsEndpointForBaseUrl('https://open.bigmodel.cn/api/paas/v4'), 'https://open.bigmodel.cn/api/paas/v4/models');
  assert.equal(modelsEndpointForBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'https://dashscope.aliyuncs.com/compatible-mode/v1/models');
  assert.equal(modelsEndpointForBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1/models');
  assert.equal(modelsEndpointForBaseUrl('https://api.openai.com'), 'https://api.openai.com/v1/models');
  assert.equal(modelsEndpointForBaseUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1/models');
});

test('discoverChannelModels uses Bearer auth, returns classified models, and never leaks the key in results or errors', async () => {
  const secretKey = 'sk-super-secret-abcdef1234567890';
  const fakeFetch = async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer ' + secretKey);
    return new Response(JSON.stringify({
      data: [{ id: 'gpt-4o' }, { id: 'doubao-seedream-4-5' }, { id: 'doubao-seedance-1-5-pro' }, { id: 'MiniMax-H3-Image' }],
    }), { status: 200 });
  };
  const res = await discoverChannelModels({}, {}, { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: secretKey, fetchImpl: fakeFetch });
  const familyById = Object.fromEntries(res.models.map((m) => [m.id, m.family]));
  assert.equal(familyById['doubao-seedream-4-5'], 'image');
  assert.equal(familyById['MiniMax-H3-Image'], 'image');
  assert.equal(familyById['doubao-seedance-1-5-pro'], 'video');
  assert.equal(res.imageCount, 2);
  assert.equal(res.videoCount, 1);
  assert.ok(res.models.some((m) => m.id === 'gpt-4o' && m.family === 'text'));
  assert.ok(!JSON.stringify(res).includes(secretKey));

  const failingFetch = async () => new Response(JSON.stringify({ error: { message: 'invalid key ' + secretKey } }), { status: 401 });
  await assert.rejects(
    () => discoverChannelModels({}, {}, { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: secretKey, fetchImpl: failingFetch }),
    (err) => {
      assert.ok(!err.message.includes(secretKey), 'upstream error must not reflect plaintext API key');
      return true;
    },
  );
});
