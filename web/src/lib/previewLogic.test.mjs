import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
async function loadTs(relPath, fileName) {
  const source = readFileSync(join(root, relPath), 'utf8');
  const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  const dir = join(root, 'src', 'lib');
  const url = pathToFileURL(join(dir, '.tmp-' + fileName + '-' + String(Math.random()).slice(2) + '.mjs')).href;
  const { writeFileSync, rmSync } = await import('node:fs');
  writeFileSync(new URL(url), transpiled.code, 'utf8');
  try { return await import(url); } finally { rmSync(new URL(url), { force: true }); }
}

test('P1-01 QuoteCard confirm key is per-quote: consecutive quotes get distinct keys, retries of the same quote reuse one', async () => {
  const m = await loadTs('src/lib/previewLogic.ts', 'previewLogic');
  const q1 = m.confirmKeyForQuote('quote-uuid-1');
  const q2 = m.confirmKeyForQuote('quote-uuid-2');
  assert.equal(q1, 'web-confirm-quote-uuid-1');
  assert.equal(m.confirmKeyForQuote('quote-uuid-1'), q1, 'same quote retry reuses key');
  assert.notEqual(q1, q2, 'new quote never reuses the first quote confirm key');
  // Verify QuoteCard.tsx uses confirmKeyForQuote (not shared store confirmKey)
  const cardSrc = readFileSync(join(root, 'src', 'components', 'QuoteCard.tsx'), 'utf8');
  assert.ok(cardSrc.includes('confirmKeyForQuote(target.id)'));
  assert.ok(!cardSrc.includes('confirmKey ??'));
});

test('P1-02 reference ordering, bounds, removal and per-operation payload rules', async () => {
  const m = await loadTs('src/lib/previewLogic.ts', 'previewLogic');
  let ids = ['a'];
  ids = m.toggleReferenceId(ids, 'b', 4);
  ids = m.toggleReferenceId(ids, 'c', 4);
  assert.deepEqual(ids, ['a', 'b', 'c']);
  // Re-adding an existing reference removes it (toggle); max cap respected.
  assert.deepEqual(m.toggleReferenceId(ids, 'd', 3), ids, 'cannot exceed maxReferences');
  assert.deepEqual(m.toggleReferenceId(ids, 'b', 4), ['a', 'c']);
  ids = ['a', 'b', 'c'];
  assert.deepEqual(m.moveReferenceId(ids, 0, 1), ['b', 'a', 'c']);
  assert.deepEqual(m.moveReferenceId(ids, 2, -1), ['a', 'c', 'b']);
  assert.deepEqual(m.moveReferenceId(ids, 0, -1), ids, 'top item stays in place');
  assert.deepEqual(m.moveReferenceId(ids, 2, 1), ids, 'bottom item stays in place');

  // image.generate never sends references; image.reference requires >=1 verified reference.
  assert.deepEqual(m.referencePayloadFor('image.generate', ['a']), {});
  assert.deepEqual(m.referencePayloadFor('image.reference', ['a', 'b']), { references: ['a', 'b'] });
  assert.equal(m.canSubmitImageOperation({ operation: 'image.reference', prompt: '夜', hasRoute: true, referenceIds: [], maxReferences: 4, routeSupportsReferences: true }), false);
  assert.equal(m.canSubmitImageOperation({ operation: 'image.reference', prompt: '夜', hasRoute: true, referenceIds: ['a'], maxReferences: 4, routeSupportsReferences: true }), true);
  assert.equal(m.canSubmitImageOperation({ operation: 'image.reference', prompt: '夜', hasRoute: true, referenceIds: ['a'], maxReferences: 4, routeSupportsReferences: false }), false);
});

test('model price form: yuanToMinor exact cents and mergeModelRateItems preserves other models and channel defaults', async () => {
  const m = await loadTs('src/lib/catalog.ts', 'catalog');
  assert.equal(m.yuanToMinor('0.20'), 20);
  assert.equal(m.yuanToMinor('1.5'), 150);
  assert.equal(m.yuanToMinor('0'), 0);
  assert.equal(m.yuanToMinor('-1'), null);
  assert.equal(m.yuanToMinor('0.123'), null);

  const existing = [
    { operation: 'image.generate', unit: 'image', variant: 'default', unitAmount: 20, minimumCharge: 0, spec: {} },
    { operation: 'image.generate', unit: 'image', variant: 'modelB', unitAmount: 35, minimumCharge: 40, spec: { modelId: 'modelB' } },
    { operation: 'video.generate', unit: 'second', variant: 'default', unitAmount: 80, minimumCharge: 100 },
  ];
  const merged = m.mergeModelRateItems(existing, { modelId: 'modelA', operation: 'image.generate', unit: 'image', unitAmount: 15, minimumCharge: 15 });
  // modelA added, modelB and default and video row all preserved (4 rows).
  assert.equal(merged.length, 4);
  assert.ok(merged.some((r) => r.variant === 'modelA' && r.unitAmount === 15 && r.minimumCharge === 15 && r.spec.modelId === 'modelA'));
  assert.ok(merged.some((r) => r.variant === 'modelB' && r.unitAmount === 35));
  assert.ok(merged.some((r) => r.variant === 'default' && r.unitAmount === 20));
  assert.ok(merged.some((r) => r.operation === 'video.generate' && r.unitAmount === 80));
});
