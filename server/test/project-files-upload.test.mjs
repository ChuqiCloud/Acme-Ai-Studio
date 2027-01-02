import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp } from './helpers.mjs';

const FOUR_MIB = 4 * 1024 * 1024;

function pngSized(size, fillByte) {
  const buf = Buffer.alloc(size, fillByte);
  buf.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  return buf;
}

test('project file upload: pasted images between 768 KiB and 4 MiB succeed, limits return JSON errors', async () => {
  const { app, inject, cleanup } = await setupAuthedApp();
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '粘贴图片上限回归' } })).json();
    const base = '/v1/projects/' + project.id + '/files';

    // Regression: QQ _720.png previews around 1.06-1.18 MB (base64 ~1.35-1.50 MiB) used to hit
    // Fastify's 1 MiB default bodyLimit and drop the connection before the JSON body was read.
    for (const size of [1059779, 1180374]) {
      const bytes = pngSized(size, 0x61);
      const res = await inject({ method: 'POST', url: base, payload: { name: 'pasted-' + size + '_720.png', contentType: 'image/png', contentBase64: bytes.toString('base64') } });
      assert.equal(res.statusCode, 201, res.body);
      assert.equal(res.json().byteSize, size);

      const down = await inject({ method: 'GET', url: base + '/' + res.json().id + '/content' });
      assert.equal(down.statusCode, 200);
      assert.equal(Buffer.compare(Buffer.from(down.rawPayload), bytes), 0, 'downloaded bytes match uploaded image');
    }

    // Exact 4 MiB business limit still succeeds (wire body ~5.34 MiB fits within the 8 MiB route limit).
    const exact = pngSized(FOUR_MIB, 0x5a);
    const exactRes = await inject({ method: 'POST', url: base, payload: { name: 'exact-4mib.png', contentType: 'image/png', contentBase64: exact.toString('base64') } });
    assert.equal(exactRes.statusCode, 201, exactRes.body);
    assert.equal(exactRes.json().byteSize, FOUR_MIB);

    // One byte over 4 MiB reaches the domain check and gets a structured 400, not a dropped socket.
    const overBytes = pngSized(FOUR_MIB + 1, 0x5a);
    const over = await inject({ method: 'POST', url: base, payload: { name: 'over-4mib.png', contentType: 'image/png', contentBase64: overBytes.toString('base64') } });
    assert.equal(over.statusCode, 400, over.body);
    assert.equal(over.json().error.code, 'VALIDATION_FAILED');
    assert.equal(over.json().error.details.maxBytes, FOUR_MIB);

    // Payloads larger than the route body limit (8 MiB) get the shared 413 PAYLOAD_TOO_LARGE envelope.
    const hugeBase64 = 'A'.repeat(8 * 1024 * 1024 + 64);
    const huge = await inject({ method: 'POST', url: base, payload: { name: 'huge.png', contentType: 'image/png', contentBase64: hugeBase64 } });
    assert.equal(huge.statusCode, 413, huge.body.slice(0, 200));
    assert.equal(huge.json().error.code, 'PAYLOAD_TOO_LARGE');
  } finally {
    await cleanup();
  }
});
