#!/usr/bin/env node
/**
 * Downloads and verifies the desktop runtime prerequisites shipped inside the installer:
 * - Official Node.js win-x64 node.exe (pinned version + SHA-256)
 * - Static FFmpeg / FFprobe (gyan.dev release essentials, SHA-256 pinned in lock file)
 *
 * Outputs (all git-ignored):
 *   desktop/src-tauri/resources/runtime/node.exe
 *   desktop/src-tauri/resources/ffmpeg/{ffmpeg.exe,ffprobe.exe,LICENSE.txt}
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lockPath = join(root, 'scripts', 'desktop-runtime-lock.json');
const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
const resDir = join(root, 'desktop', 'src-tauri', 'resources');
const cacheDir = process.env.ACME_RUNTIME_CACHE || join(tmpdir(), 'acme-desktop-runtime-cache');
mkdirSync(cacheDir, { recursive: true });
mkdirSync(join(resDir, 'runtime'), { recursive: true });
mkdirSync(join(resDir, 'ffmpeg'), { recursive: true });

function sha256File(p) {
  const h = createHash('sha256');
  h.update(readFileSync(p));
  return h.digest('hex');
}

async function download(url, dest) {
  console.log('[runtime] downloading ' + url);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error('download failed ' + res.status + ' for ' + url);
  await new Promise((resolveP, rejectP) => {
    const ws = createWriteStream(dest);
    Readable.fromWeb(res.body).pipe(ws);
    ws.on('finish', () => resolveP());
    ws.on('error', rejectP);
  });
}

function extractZip(zipPath, destDir) {
  mkdirSync(destDir, { recursive: true });
  const r = spawnSync('tar', ['-xf', zipPath, '-C', destDir], { encoding: 'utf8' });
  if (r.status === 0) return;
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath ' + JSON.stringify(zipPath) + ' -DestinationPath ' + JSON.stringify(destDir) + ' -Force'], { encoding: 'utf8' });
  if (ps.status !== 0) throw new Error('zip extraction failed: ' + (r.stderr || '') + (ps.stderr || ''));
}

function findFileRecursive(dir, predicate) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      const found = findFileRecursive(full, predicate);
      if (found) return found;
    } else if (predicate(full, name)) {
      return full;
    }
  }
  return null;
}

// 1. Node runtime
const nodeDir = join(resDir, 'runtime');
if (!existsSync(join(nodeDir, 'node.exe')) || process.argv.includes('--force')) {
  const nodeZip = join(cacheDir, lock.node.file);
  if (!existsSync(nodeZip) || sha256File(nodeZip) !== lock.node.sha256) {
    await download(lock.node.url, nodeZip);
  }
  const gotNodeHash = sha256File(nodeZip);
  if (gotNodeHash !== lock.node.sha256) {
    throw new Error('Node archive SHA-256 mismatch: expected ' + lock.node.sha256 + ' got ' + gotNodeHash);
  }
  const extractDir = join(cacheDir, 'node-extract-' + Date.now());
  extractZip(nodeZip, extractDir);
  const nodeExe = findFileRecursive(extractDir, (_f, n) => n.toLowerCase() === 'node.exe');
  if (!nodeExe) throw new Error('node.exe not found in Node archive');
  copyFileSync(nodeExe, join(nodeDir, 'node.exe'));
  rmSync(extractDir, { recursive: true, force: true });
  console.log('[runtime] node.exe placed (verified sha256=' + gotNodeHash + ')');
} else {
  console.log('[runtime] node.exe already present');
}

// 2. FFmpeg / FFprobe static binaries
const ffmpegDir = join(resDir, 'ffmpeg');
if (!existsSync(join(ffmpegDir, 'ffmpeg.exe')) || !existsSync(join(ffmpegDir, 'ffprobe.exe')) || process.argv.includes('--force')) {
  const ffZip = join(cacheDir, lock.ffmpeg.file);
  if (!existsSync(ffZip) || sha256File(ffZip) !== lock.ffmpeg.sha256) {
    await download(lock.ffmpeg.url, ffZip);
  }
  const gotFfHash = sha256File(ffZip);
  if (gotFfHash !== lock.ffmpeg.sha256) {
    throw new Error('FFmpeg archive SHA-256 mismatch: expected ' + lock.ffmpeg.sha256 + ' got ' + gotFfHash);
  }
  const extractDir = join(cacheDir, 'ffmpeg-extract-' + Date.now());
  extractZip(ffZip, extractDir);
  for (const exe of ['ffmpeg.exe', 'ffprobe.exe']) {
    const found = findFileRecursive(extractDir, (_f, n) => n.toLowerCase() === exe);
    if (!found) throw new Error(exe + ' not found in FFmpeg archive');
    copyFileSync(found, join(ffmpegDir, exe));
  }
  const license = findFileRecursive(extractDir, (_f, n) => /^license/i.test(n));
  if (license) copyFileSync(license, join(ffmpegDir, 'LICENSE.txt'));
  rmSync(extractDir, { recursive: true, force: true });
  console.log('[runtime] ffmpeg.exe and ffprobe.exe placed (verified sha256=' + gotFfHash + ')');
} else {
  console.log('[runtime] ffmpeg binaries already present');
}

// Quick sanity check: run bundled node and ffmpeg versions
const nodeVer = spawnSync(join(nodeDir, 'node.exe'), ['--version'], { encoding: 'utf8' });
if (nodeVer.status !== 0) throw new Error('bundled node.exe failed to execute: ' + nodeVer.stderr);
const ffVer = spawnSync(join(ffmpegDir, 'ffmpeg.exe'), ['-version'], { encoding: 'utf8' });
if (ffVer.status !== 0) throw new Error('bundled ffmpeg.exe failed to execute (not standalone static build?): ' + ffVer.stderr);
const fpVer = spawnSync(join(ffmpegDir, 'ffprobe.exe'), ['-version'], { encoding: 'utf8' });
if (fpVer.status !== 0) throw new Error('bundled ffprobe.exe failed to execute: ' + fpVer.stderr);
console.log('[runtime] verified execution: node ' + nodeVer.stdout.trim() + '; ' + ffVer.stdout.split('\n')[0].trim());
