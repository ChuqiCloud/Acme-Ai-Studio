#!/usr/bin/env node
/**
 * Bundles the embedded server (server/src/embedded-main.ts) into a self-contained ESM bundle
 * shipped inside the desktop installer, together with SQL migrations.
 *
 * Output: desktop/src-tauri/resources/server/{server.mjs, migrations/**}
 * Native/runtime-provided modules (node:* builtins) stay external; pure-JS dependencies are bundled.
 * The optional 'pg' package is bundled too so server/src/db/pool.ts resolves without external node_modules.
 */
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'desktop', 'src-tauri', 'resources', 'server');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [join(root, 'server', 'src', 'embedded-main.ts')],
  bundle: true,
  outfile: join(outDir, 'server.mjs'),
  format: 'esm',
  platform: 'node',
  target: 'node24',
  // pg optionally loads pg-native via dynamic require; mark it external so bundling never fails.
  external: ['pg-native', 'node:sqlite', 'node:*'],
  banner: {
    js: "import { createRequire as __acmeCreateRequire } from 'node:module';\nconst require = __acmeCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
  metafile: false,
});

cpSync(join(root, 'server', 'migrations'), join(outDir, 'migrations'), { recursive: true });
writeFileSync(join(outDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n', 'utf8');

if (!existsSync(join(outDir, 'migrations', 'sqlite'))) {
  throw new Error('Bundled SQLite migrations missing from ' + outDir);
}
console.log('Desktop embedded server bundle ready at ' + outDir);
