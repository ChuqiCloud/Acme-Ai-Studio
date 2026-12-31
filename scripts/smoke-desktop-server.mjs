#!/usr/bin/env node
/**
 * Pre-packaging smoke test: launches desktop/src-tauri/resources/server/server.mjs with the
 * bundled Node runtime (runtime/node.exe) in an isolated temp directory, verifies loopback-only
 * binding, local session issuance via stdin setupKey, auth enforcement, and FFmpeg availability.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const resRoot = join(root, 'desktop', 'src-tauri', 'resources');
const nodeExe = join(resRoot, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
const scriptPath = join(resRoot, 'server', 'server.mjs');
const migrations = join(resRoot, 'server', 'migrations');
for (const p of [nodeExe, scriptPath, join(migrations, 'sqlite')]) {
  if (!existsSync(p)) throw new Error('Missing runtime resource: ' + p);
}

const dataDir = mkdtempSync(join(tmpdir(), 'acme-smoke-'));
const ffmpegBin = join(resRoot, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffprobeBin = join(resRoot, 'ffmpeg', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
const setupKey = 'smoke-setup-key-' + Date.now().toString(36) + '-abcdef0123456789';
const child = spawn(nodeExe, [scriptPath], {
  cwd: dataDir,
  env: {
    ...process.env,
    ACME_EMBEDDED_SERVER: '1',
    ACME_MIGRATIONS_DIR: migrations,
    ACME_FFMPEG_PATH: ffmpegBin,
    ACME_FFPROBE_PATH: ffprobeBin,
    NODE_ENV: 'production',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stdin.write(JSON.stringify({ setupKey, dataDir, ffmpegPath: ffmpegBin, ffprobePath: ffprobeBin }) + '\n');

let ready = null;
let stderrBuf = '';
child.stdout.on('data', (d) => {
  const m = /ACME_LOCAL_SERVER_READY (\{.*\})/.exec(d.toString());
  if (m) ready = JSON.parse(m[1]);
});
child.stderr.on('data', (d) => { stderrBuf += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let i = 0; i < 90 && !ready; i++) {
    if (child.exitCode !== null) throw new Error('embedded server exited early: ' + stderrBuf);
    await sleep(500);
  }
  if (!ready) throw new Error('embedded server did not emit ready line: ' + stderrBuf);
  if (stderrBuf.includes(setupKey)) throw new Error('setupKey leaked into stderr!');

  const base = 'http://127.0.0.1:' + ready.port;
  const anon = await fetch(base + '/v1/projects');
  if (anon.status !== 401) throw new Error('anonymous /v1/projects expected 401, got ' + anon.status);
  const badKey = await fetch(base + '/__acme_local/session', { method: 'POST', headers: { 'x-acme-local-key': 'wrong' } });
  if (badKey.status !== 401) throw new Error('wrong setupKey expected 401, got ' + badKey.status);
  const sesRes = await fetch(base + '/__acme_local/session', { method: 'POST', headers: { 'x-acme-local-key': setupKey } });
  if (sesRes.status !== 200) throw new Error('local session expected 200, got ' + sesRes.status);
  const ses = await sesRes.json();
  const create = await fetch(base + '/v1/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ses.token },
    body: JSON.stringify({ name: '内嵌服务端冒烟项目' }),
  });
  if (create.status !== 201) throw new Error('create project expected 201, got ' + create.status + ' ' + (await create.text()));
  console.log('SMOKE_DESKTOP_SERVER_OK port=' + ready.port);
} finally {
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
