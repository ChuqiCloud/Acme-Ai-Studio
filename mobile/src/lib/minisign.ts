/**
 * Pure TypeScript minisign detached signature verifier (prehashed Ed25519 over BLAKE2b-512)
 * and signed update manifest parser shared by mobile online updates.
 *
 * Zero top-level runtime imports so the exact parser can be unit-tested in Node with native
 * `node:crypto`, while the React Native app injects `@noble/hashes` and `@noble/curves`.
 */

export interface MinisignCryptoImpl {
  blake2b64(data: Uint8Array): Uint8Array;
  ed25519Verify(sig: Uint8Array, message: Uint8Array, publicKeyRaw: Uint8Array): boolean;
}

export interface SignedArtifactEntry {
  url: string;
  sha256: string;
  size: number;
  versionCode: number | null;
}

export interface SignedUpdateManifest {
  version: string;
  releaseTag: string | null;
  versionCode: number | null;
  channel: string | null;
  notes: string;
  pubDate: string | null;
  platforms: Record<string, SignedArtifactEntry>;
}

export type MinisignVerifyResult =
  | { ok: true; manifest: SignedUpdateManifest }
  | { ok: false; code: string; message: string };

function base64Decode(input: string): Uint8Array | null {
  const s = input.trim();
  if (s.length === 0 || s.length % 4 === 1) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charAt(i);
    if (ch === '=') break;
    const val = alphabet.indexOf(ch);
    if (val < 0) return null;
    buffer = (buffer << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function utf8Encode(input: string): Uint8Array {
  return new TextEncoder().encode(input);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isHex64(s: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(s);
}

function isPositiveInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

export function isValidSemver(v: string): boolean {
  return /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(v) && v.length <= 64;
}

function parseTag(tag: string): { base: string; isPreview: boolean; seq: number } | null {
  const clean = tag.trim().replace(/^v/, '');
  if (clean.includes('-preview.')) {
    const idx = clean.indexOf('-preview.');
    const base = clean.slice(0, idx);
    const seqStr = clean.slice(idx + '-preview.'.length);
    if (!/^\d+$/.test(seqStr)) return null;
    return { base, isPreview: true, seq: Number(seqStr) };
  }
  if (!/^\d+\.\d+\.\d+$/.test(clean)) return null;
  return { base: clean, isPreview: false, seq: Number.MAX_SAFE_INTEGER };
}

function parseSemverParts(v: string): [number, number, number] | null {
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemverCore(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * True only when candidate is strictly newer (supports preview sequence and Android versionCode
 * when native versions match). Never allows a versionCode downgrade, even when tag strings differ.
 */
export function isReleaseNewer(
  currentVersion: string,
  currentTag: string | null,
  currentVersionCode: number | null,
  latestVersion: string,
  latestTag: string | null,
  latestVersionCode: number | null,
): boolean {
  const core = compareSemverCore(latestVersion, currentVersion);
  if (core !== 0) return core > 0;
  // Android versionCode: strictly greater wins, strictly lower always refuses (anti-downgrade).
  if (currentVersionCode !== null && latestVersionCode !== null) {
    if (latestVersionCode < currentVersionCode) return false;
    if (latestVersionCode > currentVersionCode) return true;
  }
  if (currentTag && latestTag) {
    const ct = parseTag(currentTag);
    const lt = parseTag(latestTag);
    if (ct && lt && ct.base === lt.base && ct.base === latestVersion) {
      if (ct.isPreview !== lt.isPreview) return ct.isPreview; // preview < stable
      if (ct.isPreview && lt.isPreview) return ct.seq < lt.seq;
      return false;
    }
  }
  // Same native version and no higher versionCode to prove this is a newer build -> refuse.
  return false;
}

export function verifySignedManifest(
  manifestText: string,
  signatureText: string,
  publicKeyBase64: string,
  crypto: MinisignCryptoImpl,
): MinisignVerifyResult {
  if (new TextEncoder().encode(manifestText).length > 256 * 1024) {
    return { ok: false, code: 'MANIFEST_TOO_LARGE', message: '更新清单超过大小上限' };
  }
  const pubBin = base64Decode(publicKeyBase64);
  if (!pubBin || pubBin.length !== 42 || pubBin[0] !== 0x45 || pubBin[1] !== 0x44) {
    return { ok: false, code: 'BAD_PUBLIC_KEY', message: '内置更新公钥无效' };
  }
  const lines = signatureText.trim().split(/\r?\n/);
  if (lines.length < 4) {
    return { ok: false, code: 'BAD_SIGNATURE_FORMAT', message: '更新签名格式不完整' };
  }
  const l1 = lines[1] ?? '';
  const l2 = lines[2] ?? '';
  const l3 = lines[3] ?? '';
  if (!l2.startsWith('trusted comment: ')) {
    return { ok: false, code: 'BAD_SIGNATURE_FORMAT', message: '更新签名缺少可信注释行' };
  }
  const sigBin = base64Decode(l1);
  const globalSig = base64Decode(l3);
  if (!sigBin || sigBin.length !== 74 || sigBin[0] !== 0x45) {
    return { ok: false, code: 'BAD_SIGNATURE_FORMAT', message: '更新签名编码无效' };
  }
  if (sigBin[1] !== 0x44) {
    return { ok: false, code: 'UNSUPPORTED_SIGNATURE_ALG', message: '仅支持预哈希签名（ED）' };
  }
  if (!globalSig || globalSig.length !== 64) {
    return { ok: false, code: 'BAD_SIGNATURE_FORMAT', message: '更新全局签名无效' };
  }
  const keyId = pubBin.subarray(2, 10);
  if (!bytesEqual(sigBin.subarray(2, 10), keyId)) {
    return { ok: false, code: 'KEY_MISMATCH', message: '更新签名来自不同的密钥' };
  }
  const sig64 = sigBin.subarray(10);
  const rawPub = pubBin.subarray(10);
  const digest = crypto.blake2b64(utf8Encode(manifestText));
  let sigOk = false;
  let globalOk = false;
  try {
    sigOk = crypto.ed25519Verify(sig64, digest, rawPub);
    const trustedBody = utf8Encode(l2.slice('trusted comment: '.length));
    const combined = new Uint8Array(sig64.length + trustedBody.length);
    combined.set(sig64, 0);
    combined.set(trustedBody, sig64.length);
    globalOk = crypto.ed25519Verify(globalSig, combined, rawPub);
  } catch {
    return { ok: false, code: 'VERIFY_EXCEPTION', message: '更新签名验证异常' };
  }
  if (!sigOk || !globalOk) {
    return { ok: false, code: 'INVALID_SIGNATURE', message: '更新清单签名验证失败，已拒绝使用' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText);
  } catch {
    return { ok: false, code: 'BAD_JSON', message: '更新清单 JSON 格式无效' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, code: 'BAD_JSON', message: '更新清单不是对象' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.version !== 'string' || !isValidSemver(obj.version)) {
    return { ok: false, code: 'BAD_VERSION', message: '更新清单版本号无效' };
  }
  if (!obj.platforms || typeof obj.platforms !== 'object') {
    return { ok: false, code: 'BAD_PLATFORMS', message: '更新清单缺少平台信息' };
  }
  const platforms: Record<string, SignedArtifactEntry> = {};
  for (const [target, value] of Object.entries(obj.platforms as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const p = value as Record<string, unknown>;
    if (typeof p.url !== 'string' || !p.url.startsWith('https://')) continue;
    if (typeof p.sha256 !== 'string' || !isHex64(p.sha256)) continue;
    if (typeof p.size !== 'number' || !Number.isSafeInteger(p.size) || p.size <= 0) continue;
    const vc = isPositiveInt(p.version_code) ? p.version_code : null;
    platforms[target] = { url: p.url, sha256: p.sha256.toLowerCase(), size: p.size, versionCode: vc };
  }
  if (Object.keys(platforms).length === 0) {
    return { ok: false, code: 'EMPTY_PLATFORMS', message: '更新清单没有可用平台条目' };
  }
  const manifest: SignedUpdateManifest = {
    version: obj.version,
    releaseTag: typeof obj.release_tag === 'string' ? obj.release_tag : null,
    versionCode: isPositiveInt(obj.version_code) ? obj.version_code : null,
    channel: typeof obj.channel === 'string' ? obj.channel : null,
    notes: typeof obj.notes === 'string' ? obj.notes : '',
    pubDate: typeof obj.pub_date === 'string' ? obj.pub_date : null,
    platforms,
  };
  return { ok: true, manifest };
}
