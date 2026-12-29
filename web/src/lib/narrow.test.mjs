import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * The narrowing arithmetic is the only money decision the browser makes, so it is tested against
 * the same TypeScript the app compiles: the source is transpiled with the esbuild copy Vite
 * already depends on, written to a temp module and imported. No second build step, no hand-copied
 * logic that could drift from what ships.
 */

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'narrow.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'narrow-test-'));
const modulePath = join(dir, 'narrow.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const narrow = await import(pathToFileURL(modulePath).href);

function item(nodeKey, amount, skillPackageId = 'builtin.board') {
  return { nodeKey, skillPackageId, operation: 'image.reference', route: 'route-1', amount };
}

test('an over-budget refusal proposes the fewest shots to defer', () => {
  const shots = ['s-shot-a', 's-shot-b', 's-shot-c'];
  const items = [
    item('character:look-a', 2000, 'builtin.character'),
    item('board:s-shot-a', 2000),
    item('board:s-shot-b', 2000),
    item('board:s-shot-c', 2000),
  ];
  const suggestion = narrow.suggestNarrowing({ totalAmount: 8000, reserveCeiling: 9000, available: 5000, items }, shots);
  assert.ok(suggestion !== null, 'a suggestion exists');
  assert.equal(suggestion.fixedAmount, 2000, 'the shared node is not charged to a shot');
  assert.equal(suggestion.saved, 4000, 'two shots are deferred');
  assert.equal(suggestion.remaining.length, 1);
  assert.equal(suggestion.deferred.length, 2);
  // Whatever is kept must fit once the buffer ratio of the refused quote is applied again.
  const keptItems = 2000 + suggestion.remaining.length * 2000;
  assert.ok(Math.ceil((keptItems * 9000) / 8000) <= 5000, 'the kept selection fits the budget');
});

test('a refusal whose fixed cost alone exceeds the budget proposes no narrowing', () => {
  const items = [
    item('character:look-a', 9000, 'builtin.character'),
    item('board:s-shot-a', 500),
    item('board:s-shot-b', 500),
  ];
  assert.equal(narrow.suggestNarrowing({ totalAmount: 10000, reserveCeiling: 10000, available: 3000, items }, ['s-shot-a', 's-shot-b']), null);
});

test('shared node keys are never attributed to a shot', () => {
  const { perShot, fixedAmount } = narrow.splitRefusalByShot(
    [item('board:a', 100), item('board:bb', 200), item('style:style|project', 700, 'builtin.style')],
    ['a', 'bb'],
  );
  assert.equal(perShot.size, 2);
  assert.equal(perShot.get('a'), 100);
  assert.equal(perShot.get('bb'), 200);
  assert.equal(fixedAmount, 700);
});

test('a shot id that is a suffix of another does not steal its item', () => {
  // 'shot-b' is a suffix of 'x-shot-b'; only the exact longest match owns the amount.
  const { perShot } = narrow.splitRefusalByShot([item('board:x-shot-b', 400)], ['shot-b', 'x-shot-b']);
  assert.equal(perShot.get('x-shot-b'), 400);
  assert.equal(perShot.get('shot-b'), undefined);
});
