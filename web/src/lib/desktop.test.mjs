import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Desktop bridge (task P4-02): a plain browser has no bridge, Rust command errors keep their code,
 * and command arguments cross the IPC boundary under the exact camelCase names Rust expects.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'desktop.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'desktop-test-'));
const modulePath = join(dir, 'desktop.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => {
  delete globalThis.__TAURI_INTERNALS__;
  rmSync(dir, { recursive: true, force: true });
});
const desktop = await import(pathToFileURL(modulePath).href);

test('P4-02 desktop bridge: unavailable in a plain browser and fails closed', async () => {
  delete globalThis.__TAURI_INTERNALS__;
  assert.equal(desktop.desktopAvailable(), false);
  await assert.rejects(
    () => desktop.instanceGet(),
    (error) => error instanceof desktop.DesktopBridgeError && error.code === 'DESKTOP_UNAVAILABLE',
  );
  await assert.rejects(() => desktop.pickGrantDirectory(), (e) => e.code === 'DESKTOP_UNAVAILABLE');
  assert.match(desktop.desktopErrorText(new desktop.DesktopBridgeError('DESKTOP_UNAVAILABLE', 'x')), /桌面/);
});

test('P4-02 desktop bridge: maps command errors and passes arguments verbatim', async () => {
  const log = [];
  let next;
  globalThis.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      log.push({ command, args });
      if (typeof next === 'function') return next(command, args);
      return undefined;
    },
  };
  assert.equal(desktop.desktopAvailable(), true);

  next = () => ({ path: 'C:\\out', entries: [] });
  const listing = await desktop.listGrantedDirectory('C:\\out');
  assert.deepEqual(listing, { path: 'C:\\out', entries: [] });
  assert.deepEqual(log.at(-1), { command: 'list_granted_directory', args: { path: 'C:\\out' } });

  next = () => ({ part_no: 2, byte_size: 4, checksum: 'cc', content_base64: 'AAAA' });
  await desktop.readGrantedUploadPart('C:\\in.mp4', 2, 4194304, 3);
  assert.deepEqual(log.at(-1).args, { path: 'C:\\in.mp4', partNo: 2, chunkSize: 4194304, totalChunks: 3 });

  await desktop.writeGrantedFile('C:\\out', 'a.mp4', 'AAAA', null, true);
  assert.deepEqual(log.at(-1), { command: 'write_granted_file', args: { dir: 'C:\\out', name: 'a.mp4', contentBase64: 'AAAA', expectedChecksum: null, overwrite: true } });

  await desktop.cacheGet('p:f', null);
  assert.deepEqual(log.at(-1), { command: 'cache_get', args: { key: 'p:f', expectedChecksum: null } });

  next = async () => { throw { code: 'ESCAPES_GRANT', message: 'outside' }; };
  await assert.rejects(
    () => desktop.readGrantedFile('C:\\x'),
    (error) => error instanceof desktop.DesktopBridgeError && error.code === 'ESCAPES_GRANT' && error.message === 'outside',
  );
  assert.match(desktop.desktopErrorText(new desktop.DesktopBridgeError('ESCAPES_GRANT', 'outside')), /不在已授权/);

  next = async () => { throw { code: 'ALREADY_EXISTS' }; };
  await assert.rejects(() => desktop.writeGrantedFile('C:\\out', 'a.mp4', 'AAAA', null, false), (e) => e.code === 'ALREADY_EXISTS' && e.message === 'ALREADY_EXISTS');

  next = async () => { throw 'permission denied by host'; };
  await assert.rejects(() => desktop.listGrants(), (e) => e instanceof desktop.DesktopBridgeError && e.code === 'DESKTOP_ERROR' && /permission denied/.test(e.message));

  assert.equal(desktop.desktopErrorText(new desktop.DesktopBridgeError('ALREADY_EXISTS', 'm')).includes('覆盖'), true);
  assert.equal(desktop.desktopErrorText(new desktop.DesktopBridgeError('SOMETHING_ELSE', 'raw detail')), 'raw detail');
  assert.equal(desktop.desktopErrorText(new Error('boom')), 'boom');
  assert.equal(desktop.desktopErrorText('plain'), 'plain');

  next = undefined;
  let grant = null;
  next = (command) => { if (command === 'pick_grant_directory') return null; return ['C:\\a']; };
  grant = await desktop.pickGrantDirectory();
  assert.equal(grant, null, 'cancelling the native picker resolves to null');
  const snap = await desktop.grantsSnapshot();
  assert.deepEqual(snap, { directories: ['C:\\a'], files: ['C:\\a'] });
});

test('P4-05 desktop bridge: version, update manifest verification and artifact check cross IPC verbatim', async () => {
  const log = [];
  let next;
  globalThis.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      log.push({ command, args });
      return next(command, args);
    },
  };
  next = () => ({ version: '0.1.0', target: 'windows-x86_64', platform: 'windows' });
  assert.deepEqual(await desktop.appVersion(), { version: '0.1.0', target: 'windows-x86_64', platform: 'windows' });
  assert.deepEqual(log.at(-1), { command: 'app_version', args: {} });

  const sha = 'a'.repeat(64);
  next = () => ({ current_version: '0.1.0', target: 'windows-x86_64', version: '0.2.0', notes: 'n', pub_date: null, update_available: true, url: 'https://x.test/a.exe', sha256: sha, size: 20 });
  const verified = await desktop.verifyUpdateManifest('{"version":"0.2.0"}', 'sig-text');
  assert.equal(verified.update_available, true);
  assert.deepEqual(log.at(-1), { command: 'verify_update_manifest', args: { manifest: '{"version":"0.2.0"}', signature: 'sig-text' } });

  next = () => ({ sha256: sha, size: 20 });
  const artifact = await desktop.verifyGrantedUpdateArtifact('C:\\dl\\a.exe', sha, 20);
  assert.deepEqual(artifact, { sha256: sha, size: 20 });
  assert.deepEqual(log.at(-1), { command: 'verify_granted_update_artifact', args: { path: 'C:\\dl\\a.exe', expectedSha256: sha, expectedSize: 20 } });

  next = async () => { throw { code: 'UPDATE_KEY_MISMATCH', message: 'wrong key' }; };
  await assert.rejects(() => desktop.verifyUpdateManifest('m', 's'), (e) => e instanceof desktop.DesktopBridgeError && e.code === 'UPDATE_KEY_MISMATCH');
  assert.match(desktop.desktopErrorText(new desktop.DesktopBridgeError('UPDATE_KEY_MISMATCH', 'x')), /其他密钥/);
  assert.match(desktop.desktopErrorText(new desktop.DesktopBridgeError('UPDATE_ARTIFACT_HASH_MISMATCH', 'x')), /SHA-256/);
  assert.match(desktop.desktopErrorText(new desktop.DesktopBridgeError('UPDATE_KEY_MISSING', 'x')), /公钥/);
});
