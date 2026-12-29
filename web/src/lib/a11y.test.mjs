import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'a11y.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'a11y-test-'));
const modulePath = join(dir, 'a11y.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const a11y = await import(pathToFileURL(modulePath).href);

test('P4-01 roving tablist navigation wraps and supports Home/End', () => {
  assert.equal(a11y.nextRovingIndex(0, 6, 'ArrowRight', 'horizontal'), 1);
  assert.equal(a11y.nextRovingIndex(5, 6, 'ArrowRight', 'horizontal'), 0);
  assert.equal(a11y.nextRovingIndex(0, 6, 'ArrowLeft', 'horizontal'), 5);
  assert.equal(a11y.nextRovingIndex(3, 6, 'Home'), 0);
  assert.equal(a11y.nextRovingIndex(3, 6, 'End'), 5);
  assert.equal(a11y.nextRovingIndex(1, 3, 'ArrowDown', 'vertical'), 2);
  assert.equal(a11y.nextRovingIndex(2, 3, 'ArrowUp', 'vertical'), 1);
  assert.equal(a11y.nextRovingIndex(1, 3, 'ArrowDown', 'horizontal'), null, 'wrong axis does not move');
  assert.equal(a11y.nextRovingIndex(1, 3, 'Enter'), null);
  assert.equal(a11y.nextRovingIndex(0, 0, 'ArrowRight'), null);
  assert.equal(a11y.nextRovingIndex(-1, 4, 'ArrowRight'), 0);
});

test('P4-01 focus trap arithmetic stays inside the focusable list', () => {
  assert.equal(a11y.trapTabIndex(0, 3, 1), 1);
  assert.equal(a11y.trapTabIndex(2, 3, 1), 0, 'Tab on the last element wraps to the first');
  assert.equal(a11y.trapTabIndex(0, 3, -1), 2, 'Shift+Tab on the first element wraps to the last');
  assert.equal(a11y.trapTabIndex(-1, 0, 1), 0);
});

test('P4-01 typing surfaces suppress single-key shortcuts', () => {
  assert.equal(a11y.isTypingTarget({ tagName: 'textarea' }), true);
  assert.equal(a11y.isTypingTarget({ tagName: 'INPUT' }), true);
  assert.equal(a11y.isTypingTarget({ tagName: 'select' }), true);
  assert.equal(a11y.isTypingTarget({ tagName: 'div', isContentEditable: true }), true);
  assert.equal(a11y.isTypingTarget({ tagName: 'button' }), false);
  assert.equal(a11y.isTypingTarget(null), false);
});
