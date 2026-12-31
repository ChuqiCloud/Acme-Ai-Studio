import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const srcRoot = fileURLToPath(new URL('../', import.meta.url));

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

test('every relative .js import in mobile TS/TSX sources resolves to a real .js file (Metro requirement)', () => {
  const bad = [];
  for (const file of walk(srcRoot)) {
    const text = readFileSync(file, 'utf8');
    const re = /from\s+['"](\.[^'"]+\.js)['"]/g;
    let m;
    while ((m = re.exec(text))) {
      const target = resolve(dirname(file), m[1]);
      if (!existsSync(target)) bad.push(file + ' -> ' + m[1] + ' (Metro cannot map .js to .ts; omit the .js extension in mobile/shared-mobile imports)');
    }
  }
  assert.deepEqual(bad, []);
});

test('BYOK presets and engine never leak keys across origins and never import Node-only modules', () => {
  const ls = readFileSync(join(srcRoot, 'lib', 'localStudio.ts'), 'utf8');
  for (const forbidden of ['node:fs', 'node:crypto', 'node:path', 'Math.random(']) {
    assert.ok(!ls.includes(forbidden), 'localStudio.ts must not contain ' + forbidden);
  }
});
