import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'tablist-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const out = await build({
  entryPoints: [join(root, 'src', 'lib', 'tablist.ts')],
  bundle: true, format: 'esm', platform: 'neutral', write: false, target: 'es2022',
});
const modulePath = join(dir, 'tablist.mjs');
writeFileSync(modulePath, out.outputFiles[0].text, 'utf8');
const { onTablistKeyDown } = await import(pathToFileURL(modulePath).href);

function fakeTab(label) {
  return {
    label, focused: false, clicked: 0,
    focus() { this.focused = true; globalThis.document.activeElement = this; },
    click() { this.clicked += 1; },
  };
}

test('P4-01 tablist keyboard handler moves focus and activates the next tab with wrap', () => {
  const tabs = [fakeTab('chat'), fakeTab('script'), fakeTab('assets')];
  const container = { getAttribute: () => null, querySelectorAll: () => tabs };
  globalThis.document = { activeElement: tabs[0] };
  tabs[0].focus();
  let prevented = 0;
  const event = { key: 'ArrowRight', currentTarget: container, altKey: false, ctrlKey: false, metaKey: false, preventDefault: () => { prevented += 1; }, shiftKey: false };
  onTablistKeyDown(event);
  assert.equal(tabs[1].focused, true);
  assert.equal(tabs[1].clicked, 1);
  assert.equal(prevented, 1);

  onTablistKeyDown({ ...event, key: 'End' });
  assert.equal(tabs[2].clicked, 1, 'End jumps to the last tab');
  onTablistKeyDown({ ...event, key: 'ArrowLeft' });
  assert.equal(tabs[1].clicked, 2, 'ArrowLeft moves back one tab');
  onTablistKeyDown({ ...event, key: 'ArrowRight' });
  assert.equal(tabs[2].clicked, 2, 'ArrowRight wraps from the last tab to the first');
  onTablistKeyDown({ ...event, key: 'Home' });
  assert.equal(tabs[0].clicked, 1, 'Home jumps to the first tab');
  onTablistKeyDown({ ...event, key: 'ArrowLeft' });
  assert.equal(tabs[2].clicked, 3, 'ArrowLeft from the first tab wraps to the last');

  // Non-navigation keys and modified shortcuts are left to the browser.
  const before = prevented;
  const clicksBefore = tabs.reduce((sum, tab) => sum + tab.clicked, 0);
  onTablistKeyDown({ ...event, key: 'Tab' });
  onTablistKeyDown({ ...event, key: 'ArrowRight', ctrlKey: true });
  assert.equal(prevented, before);
  assert.equal(tabs.reduce((sum, tab) => sum + tab.clicked, 0), clicksBefore);
  delete globalThis.document;
});
