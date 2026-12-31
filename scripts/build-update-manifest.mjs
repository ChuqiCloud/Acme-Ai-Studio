#!/usr/bin/env node
/**
 * Builds and minisign-signs an update manifest (compatible with desktop/core/src/update.rs
 * and minisign-verify 0.3.2: prehashed Ed25519 over BLAKE2b-512(message)).
 *
 * Usage:
 *   node scripts/build-update-manifest.mjs \
 *     --version 0.2.0 --repo ChuqiCloud/Acme-Ai-Studio --tag v0.2.0-preview.1 \
 *     --artifact-dir dist-release --platforms windows-x86_64=.exe,mobile-android=.apk \
 *     --key-file <path-to-base64-seed> --out-dir dist-manifest
 *
 * The secret is never passed on argv: it comes from --key-file or ACME_UPDATE_SIGNING_KEY_FILE
 * (a file containing base64 of the 32-byte Ed25519 seed, optionally surrounded by whitespace).
 */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function loadKeyPair(seedBase64) {
  const seed = Buffer.from(String(seedBase64).trim(), 'base64');
  if (seed.length !== 32) throw new Error('Update signing key seed must decode to exactly 32 bytes');
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = spki.subarray(spki.length - 32);
  const keyId = createHash('sha256').update(seed).digest().subarray(0, 8);
  const encoded = Buffer.concat([Buffer.from('ED'), keyId, publicKey]).toString('base64');
  return { privateKey, publicKey, keyId, encoded };
}

export function signMinisignPrehashed(data, kp, comment) {
  const digest = createHash('blake2b512').update(data).digest();
  const sig = sign(null, digest, kp.privateKey);
  const trustedCommentBody = comment;
  const globalSig = sign(null, Buffer.concat([sig, Buffer.from(trustedCommentBody, 'utf8')]), kp.privateKey);
  return [
    'untrusted comment: signature from Acme AI Studio update key',
    Buffer.concat([Buffer.from('ED'), kp.keyId, sig]).toString('base64'),
    'trusted comment: ' + trustedCommentBody,
    globalSig.toString('base64'),
  ].join('\n') + '\n';
}

export function buildManifest({ version, notes = '', pubDate, artifacts, releaseTag, versionCode, channel }) {
  if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Invalid semver: ' + version);
  const platforms = {};
  for (const [target, info] of Object.entries(artifacts)) {
    if (!info.url || !/^https?:\/\//.test(info.url)) throw new Error('Invalid URL for ' + target);
    if (!info.sha256 || info.sha256.length !== 64) throw new Error('Invalid sha256 for ' + target);
    if (!Number.isSafeInteger(info.size) || info.size <= 0) throw new Error('Invalid size for ' + target);
    platforms[target] = { url: info.url, sha256: info.sha256.toLowerCase(), size: info.size };
    if (target === 'mobile-android' && Number.isSafeInteger(versionCode) && versionCode > 0) {
      platforms[target].version_code = versionCode;
    }
  }
  if (Object.keys(platforms).length === 0) throw new Error('No platform artifacts supplied');
  const manifest = {
    version,
    ...(releaseTag ? { release_tag: String(releaseTag) } : {}),
    ...(Number.isSafeInteger(versionCode) && versionCode > 0 ? { version_code: versionCode } : {}),
    ...(channel ? { channel: String(channel) } : {}),
    notes,
    pub_date: pubDate ?? new Date().toISOString(),
    platforms,
  };
  return JSON.stringify(manifest, null, 2) + '\n';
}

export function parsePlatformsSpec(spec) {
  // e.g. "windows-x86_64=.exe,linux-x86_64=.AppImage" -> map target to file extension filter
  const out = {};
  for (const part of String(spec).split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq <= 0) throw new Error('Invalid --platforms entry: ' + part);
    out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

export function findArtifactForTarget(dir, suffix) {
  const candidates = readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(suffix.toLowerCase()) && statSync(join(dir, name)).isFile())
    .sort();
  if (candidates.length !== 1) {
    throw new Error('Expected exactly one artifact matching suffix ' + suffix + ' in ' + dir + ', found: ' + candidates.join(', '));
  }
  return join(dir, candidates[0]);
}

export function generateSha256Sums(files) {
  return files.map((f) => sha256Hex(readFileSync(f.path)) + '  ' + basename(f.path)).join('\n') + '\n';
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = argValue('--version');
  const repo = argValue('--repo');
  const tag = argValue('--tag');
  const artifactDir = resolve(argValue('--artifact-dir') ?? 'dist-release');
  const outDir = resolve(argValue('--out-dir') ?? 'dist-manifest');
  const platformsSpec = parsePlatformsSpec(argValue('--platforms') ?? 'windows-x86_64=.exe,mobile-android=.apk');
  const versionCodeArg = argValue('--version-code');
  const versionCode = versionCodeArg !== undefined ? Number(versionCodeArg) : undefined;
  const releaseTag = argValue('--release-tag') ?? tag;
  const keyFile = argValue('--key-file') ?? process.env.ACME_UPDATE_SIGNING_KEY_FILE;
  const seedBase64 = keyFile ? readFileSync(keyFile, 'utf8') : process.env.ACME_UPDATE_SIGNING_KEY;
  if (!version || !repo || !tag || !seedBase64) {
    console.error('Usage: node scripts/build-update-manifest.mjs --version X.Y.Z --repo OWNER/REPO --tag TAG --artifact-dir DIR --platforms target=.ext,... [--version-code N] (--key-file FILE | env ACME_UPDATE_SIGNING_KEY)');
    process.exit(1);
  }
  if (versionCode !== undefined && (!Number.isSafeInteger(versionCode) || versionCode <= 0)) {
    throw new Error('Invalid --version-code: ' + versionCodeArg);
  }
  const kp = loadKeyPair(seedBase64);
  const artifacts = {};
  for (const [target, suffix] of Object.entries(platformsSpec)) {
    const p = findArtifactForTarget(artifactDir, suffix);
    const name = basename(p);
    artifacts[target] = {
      url: 'https://github.com/' + repo + '/releases/download/' + encodeURIComponent(tag) + '/' + encodeURIComponent(name),
      sha256: sha256Hex(readFileSync(p)),
      size: statSync(p).size,
    };
  }
  const manifestJson = buildManifest({
    version,
    releaseTag,
    ...(versionCode !== undefined ? { versionCode } : {}),
    channel: tag.includes('-') ? 'preview' : 'stable',
    notes: 'Acme AI Studio ' + tag + ' signed release manifest',
    pubDate: new Date().toISOString(),
    artifacts,
  });
  const minisig = signMinisignPrehashed(Buffer.from(manifestJson, 'utf8'), kp, 'timestamp:' + Math.floor(Date.now() / 1000) + '\tfile:update-manifest.json');
  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, 'update-manifest.json');
  const sigPath = join(outDir, 'update-manifest.json.minisig');
  writeFileSync(manifestPath, manifestJson, 'utf8');
  writeFileSync(sigPath, minisig, 'utf8');
  console.log(JSON.stringify({ manifest: manifestPath, signature: sigPath, publicKey: kp.encoded, targets: Object.keys(artifacts) }, null, 2));
}
