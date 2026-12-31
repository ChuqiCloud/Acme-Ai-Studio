#!/usr/bin/env node
/**
 * Copies pages/ into the target static output directory and verifies all referenced local assets exist.
 */
import { cpSync, mkdirSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.argv[2] || 'dist-pages');
const srcDir = join(root, 'pages');

mkdirSync(outDir, { recursive: true });
cpSync(srcDir, outDir, { recursive: true });

const html = readFileSync(join(outDir, 'index.html'), 'utf8');
const refRe = /(?:src|href)="\.\/([^"?#]+)"/g;
let match;
const missing = [];
while ((match = refRe.exec(html)) !== null) {
  const rel = match[1];
  if (rel.startsWith('latest/')) continue; // generated/served under latest/
  if (!existsSync(join(outDir, rel))) missing.push(rel);
}
if (missing.length > 0) {
  throw new Error('Missing local assets referenced by index.html: ' + missing.join(', '));
}
console.log(JSON.stringify({ outDir, files: readdirSync(outDir).sort() }, null, 2));
