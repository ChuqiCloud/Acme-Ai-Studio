/*
 * Self-contained browser minisign verifier (BLAKE2b-512 + Ed25519 via BigInt) + tiny QR Code encoder.
 * Zero external network requests, zero third-party scripts, runs offline and in strict CSP.
 */
(function (global) {
  'use strict';

  // ---------- BLAKE2b (64-bit words represented as BigInt) ----------
  const MASK64 = (1n << 64n) - 1n;
  function rotr64(x, n) {
    const shift = BigInt(n);
    return ((x >> shift) | (x << (64n - shift))) & MASK64;
  }
  const IV = [
    0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
    0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
  ];
  const BSIGMA = [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3,11,8,12,0,5,2,15,13,10,14,3,6,7,1,9,4,7,9,3,1,13,12,11,14,2,6,5,10,4,0,15,8,9,0,5,7,2,4,10,15,14,1,11,12,6,8,3,13,2,12,6,10,0,11,8,3,4,13,7,5,15,14,1,9,12,5,1,15,14,13,4,10,0,7,6,3,9,2,8,11,13,11,7,14,12,1,3,9,5,0,15,4,8,6,2,10,6,15,14,9,11,3,0,8,12,2,13,7,1,4,10,5,10,2,8,4,7,6,1,5,15,11,9,14,3,12,13,0,0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3];
  function blake2b512(input) {
    const bytes = (input && typeof input.length === "number" && typeof input !== "string") ? input : new TextEncoder().encode(input);
    const h = IV.slice();
    h[0] ^= 0x01010040n;
    const totalLen = bytes.length;
    const blocks = Math.max(1, Math.ceil(totalLen / 128));
    for (let b = 0; b < blocks; b++) {
      const block = new Uint8Array(128);
      const start = b * 128;
      const end = Math.min(start + 128, totalLen);
      if (start < totalLen) block.set(bytes.subarray(start, end));
      const isLast = b === blocks - 1;
      const v = h.concat(IV);
      v[12] = (v[12] ^ BigInt(end)) & MASK64;
      if (isLast) v[14] = (~v[14]) & MASK64;
      const m = new Array(16);
      for (let i = 0; i < 16; i++) {
        let x = 0n;
        for (let j = 7; j >= 0; j--) x = (x << 8n) | BigInt(block[i * 8 + j]);
        m[i] = x;
      }
      const G = (a, bb, c, d, mx, my) => {
        v[a] = (v[a] + v[bb] + mx) & MASK64;
        v[d] = rotr64(v[d] ^ v[a], 32);
        v[c] = (v[c] + v[d]) & MASK64;
        v[bb] = rotr64(v[bb] ^ v[c], 24);
        v[a] = (v[a] + v[bb] + my) & MASK64;
        v[d] = rotr64(v[d] ^ v[a], 16);
        v[c] = (v[c] + v[d]) & MASK64;
        v[bb] = rotr64(v[bb] ^ v[c], 63);
      };
      for (let r = 0; r < 12; r++) {
        const s = r * 16;
        G(0, 4, 8, 12, m[BSIGMA[s]], m[BSIGMA[s + 1]]);
        G(1, 5, 9, 13, m[BSIGMA[s + 2]], m[BSIGMA[s + 3]]);
        G(2, 6, 10, 14, m[BSIGMA[s + 4]], m[BSIGMA[s + 5]]);
        G(3, 7, 11, 15, m[BSIGMA[s + 6]], m[BSIGMA[s + 7]]);
        G(0, 5, 10, 15, m[BSIGMA[s + 8]], m[BSIGMA[s + 9]]);
        G(1, 6, 11, 12, m[BSIGMA[s + 10]], m[BSIGMA[s + 11]]);
        G(2, 7, 8, 13, m[BSIGMA[s + 12]], m[BSIGMA[s + 13]]);
        G(3, 4, 9, 14, m[BSIGMA[s + 14]], m[BSIGMA[s + 15]]);
      }
      for (let i = 0; i < 8; i++) h[i] = (h[i] ^ v[i] ^ v[i + 8]) & MASK64;
    }
    const out = new Uint8Array(64);
    for (let i = 0; i < 8; i++) {
      let x = h[i];
      for (let j = 0; j < 8; j++) { out[i * 8 + j] = Number(x & 0xffn); x >>= 8n; }
    }
    return out;
  }
  // ---------- Ed25519 verify over BigInt prime field ----------
  const P = (1n << 255n) - 19n;
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  function mod(a) { const r = a % P; return r >= 0n ? r : r + P; }
  function powMod(a, e, m) {
    let base = mod(a);
    let exp = e;
    let result = 1n;
    while (exp > 0n) {
      if (exp & 1n) result = (result * base) % m;
      base = (base * base) % m;
      exp >>= 1n;
    }
    return result;
  }
  const D = mod((-121665n) * powMod(121666n, P - 2n, P));
  const I = powMod(2n, (P - 1n) / 4n, P);

  function leBytesToBig(bytes) {
    let x = 0n;
    for (let i = bytes.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(bytes[i]);
    return x;
  }

  function recoverPoint(encoded) {
    const y = leBytesToBig(encoded) & ((1n << 255n) - 1n);
    const sign = (encoded[31] >> 7) & 1;
    if (y >= P) return null;
    // x^2 = (y^2 - 1) / (d*y^2 + 1)
    const y2 = mod(y * y);
    const x2 = mod((y2 - 1n) * powMod(mod(D * y2 + 1n), P - 2n, P));
    let x = powMod(x2, (P + 3n) / 8n, P);
    if (mod(x * x - x2) !== 0n) {
      x = mod(x * I);
    }
    if (mod(x * x - x2) !== 0n) return null;
    if (Number(x & 1n) !== sign) x = P - x;
    return { x: x, y: y, z: 1n, t: mod(x * y) };
  }

  const BASE_G = (function () {
    const By = mod(4n * powMod(5n, P - 2n, P));
    const gBytes = new Uint8Array(32);
    let tmp = By;
    for (let i = 0; i < 32; i++) { gBytes[i] = Number(tmp & 0xffn); tmp >>= 8n; }
    return recoverPoint(gBytes);
  })();

  function edAdd(p, q) {
    const A = mod((p.y - p.x) * (q.y - q.x));
    const B = mod((p.y + p.x) * (q.y + q.x));
    const C = mod(2n * D * p.t * q.t);
    const Dv = mod(2n * p.z * q.z);
    const E = mod(B - A);
    const F = mod(Dv - C);
    const G = mod(Dv + C);
    const H = mod(B + A);
    return { x: mod(E * F), y: mod(G * H), t: mod(E * H), z: mod(F * G) };
  }

  function edScalarMul(pt, k) {
    let result = { x: 0n, y: 1n, z: 1n, t: 0n };
    let cur = { x: pt.x, y: pt.y, z: pt.z, t: pt.t };
    let scalar = k;
    while (scalar > 0n) {
      if (scalar & 1n) result = edAdd(result, cur);
      cur = edAdd(cur, cur);
      scalar >>= 1n;
    }
    return result;
  }

  function pointEquals(p, q) {
    return mod(p.x * q.z - q.x * p.z) === 0n && mod(p.y * q.z - q.y * p.z) === 0n;
  }

  // ---------- Compact pure JS SHA-512 (needed for Ed25519 challenge hash k = H(R || A || M)) ----------
  const K512 = [
    '428a2f98d728ae22','7137449123ef65cd','b5c0fbcfec4d3b2f','e9b5dba58189dbbc','3956c25bf348b538','59f111f1b605d019','923f82a4af194f9b','ab1c5ed5da6d8118',
    'd807aa98a3030242','12835b0145706fbe','243185be4ee4b28c','550c7dc3d5ffb4e2','72be5d74f27b896f','80deb1fe3b1696b1','9bdc06a725c71235','c19bf174cf692694',
    'e49b69c19ef14ad2','efbe4786384f25e3','0fc19dc68b8cd5b5','240ca1cc77ac9c65','2de92c6f592b0275','4a7484aa6ea6e483','5cb0a9dcbd41fbd4','76f988da831153b5',
    '983e5152ee66dfab','a831c66d2db43210','b00327c898fb213f','bf597fc7beef0ee4','c6e00bf33da88fc2','d5a79147930aa725','06ca6351e003826f','142929670a0e6e70',
    '27b70a8546d22ffc','2e1b21385c26c926','4d2c6dfc5ac42aed','53380d139d95b3df','650a73548baf63de','766a0abb3c77b2a8','81c2c92e47edaee6','92722c851482353b',
    'a2bfe8a14cf10364','a81a664bbc423001','c24b8b70d0f89791','c76c51a30654be30','d192e819d6ef5218','d69906245565a910','f40e35855771202a','106aa07032bbd1b8',
    '19a4c116b8d2d0c8','1e376c085141ab53','2748774cdf8eeb99','34b0bcb5e19b48a8','391c0cb3c5c95a63','4ed8aa4ae3418acb','5b9cca4f7763e373','682e6ff3d6b2b8a3',
    '748f82ee5defb2fc','78a5636f43172f60','84c87814a1f0ab72','8cc702081a6439ec','90befffa23631e28','a4506cebde82bde9','bef9a3f7b2c67915','c67178f2e372532b',
    'ca273eceea26619c','d186b8c721c0c207','eada7dd6cde0eb1e','f57d4f7fee6ed178','06f067aa72176fba','0a637dc5a2c898a6','113f9804bef90dae','1b710b35131c471b',
    '28db77f523047d84','32caab7b40c72493','3c9ebe0a15c9bebc','431d67c49c100d4c','4cc5d4becb3e42b6','597f299cfc657e2a','5fcb6fab3ad6faec','6c44198c4a475817',
  ].map(h => BigInt('0x' + h));
  const H512_INIT = [
    '6a09e667f3bcc908','bb67ae8584caa73b','3c6ef372fe94f82b','a54ff53a5f1d36f1',
    '510e527fade682d1','9b05688c2b3e6c1f','1f83d9abfb41bd6b','5be0cd19137e2179',
  ].map(h => BigInt('0x' + h));

  function sha512Bytes(input) {
    const bytes = (input && typeof input.length === "number" && typeof input !== "string") ? input : new TextEncoder().encode(input);
    const h = H512_INIT.slice();
    const bitLen = BigInt(bytes.length) * 8n;
    const totalBlocks = Math.ceil((bytes.length + 17) / 128);
    const padded = new Uint8Array(totalBlocks * 128);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    for (let i = 0; i < 16; i++) {
      padded[padded.length - 16 + i] = Number((bitLen >> BigInt((15 - i) * 8)) & 0xffn);
    }
    for (let b = 0; b < totalBlocks; b++) {
      const w = new Array(80).fill(0n);
      const base = b * 128;
      for (let i = 0; i < 16; i++) {
        let val = 0n;
        for (let j = 0; j < 8; j++) val = (val << 8n) | BigInt(padded[base + i * 8 + j]);
        w[i] = val;
      }
      for (let i = 16; i < 80; i++) {
        const s0 = rotr64(w[i - 15], 1) ^ rotr64(w[i - 15], 8) ^ (w[i - 15] >> 7n);
        const s1 = rotr64(w[i - 2], 19) ^ rotr64(w[i - 2], 61) ^ (w[i - 2] >> 6n);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & MASK64;
      }
      let [a, b2, c, d, e, f, g, hh] = h;
      for (let i = 0; i < 80; i++) {
        const S1 = rotr64(e, 14) ^ rotr64(e, 18) ^ rotr64(e, 41);
        const ch = (e & f) ^ ((~e) & g);
        const t1 = (hh + S1 + ch + K512[i] + w[i]) & MASK64;
        const S0 = rotr64(a, 28) ^ rotr64(a, 34) ^ rotr64(a, 39);
        const maj = (a & b2) ^ (a & c) ^ (b2 & c);
        const t2 = (S0 + maj) & MASK64;
        hh = g; g = f; f = e; e = (d + t1) & MASK64;
        d = c; c = b2; b2 = a; a = (t1 + t2) & MASK64;
      }
      const vals = [a, b2, c, d, e, f, g, hh];
      for (let i = 0; i < 8; i++) h[i] = (h[i] + vals[i]) & MASK64;
    }
    const out = new Uint8Array(64);
    for (let i = 0; i < 8; i++) {
      let x = h[i];
      for (let j = 7; j >= 0; j--) { out[i * 8 + j] = Number(x & 0xffn); x >>= 8n; }
    }
    return out;
  }

  function verifyEd25519(sig64, message, rawPub32) {
    if (sig64.length !== 64 || rawPub32.length !== 32) return false;
    const A = recoverPoint(rawPub32);
    const R = recoverPoint(sig64.subarray(0, 32));
    if (!A || !R) return false;
    const s = leBytesToBig(sig64.subarray(32));
    if (s >= L) return false;
    const msg = (message && typeof message.length === "number" && typeof message !== "string") ? message : new TextEncoder().encode(message);
    const kInput = new Uint8Array(64 + msg.length);
    kInput.set(sig64.subarray(0, 32), 0);
    kInput.set(rawPub32, 32);
    kInput.set(msg, 64);
    const k = leBytesToBig(sha512Bytes(kInput)) % L;
    const left = edScalarMul(BASE_G, s);
    const right = edAdd(R, edScalarMul(A, k));
    return pointEquals(left, right);
  }

  function base64Decode(input) {
    const s = String(input || '').trim();
    if (!s || s.length % 4 === 1) return null;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const out = [];
    let buffer = 0, bits = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s.charAt(i);
      if (ch === '=') break;
      const val = alphabet.indexOf(ch);
      if (val < 0) return null;
      buffer = (buffer << 6) | val;
      bits += 6;
      if (bits >= 8) { bits -= 8; out.push((buffer >> bits) & 0xff); }
    }
    return new Uint8Array(out);
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function verifyMinisign(manifestText, signatureText, publicKeyBase64) {
    try {
      const pubBin = base64Decode(publicKeyBase64);
      if (!pubBin || pubBin.length !== 42 || pubBin[0] !== 0x45 || pubBin[1] !== 0x44) {
        return { ok: false, code: 'BAD_PUBLIC_KEY', message: '内置公钥格式无效' };
      }
      const lines = String(signatureText || '').trim().split(/\r?\n/);
      if (lines.length < 4) return { ok: false, code: 'BAD_SIG_FORMAT', message: '签名文件行数不足' };
      const sigBin = base64Decode(lines[1]);
      const globalSig = base64Decode(lines[3]);
      if (!sigBin || sigBin.length !== 74 || !globalSig || globalSig.length !== 64) {
        return { ok: false, code: 'BAD_SIG_ENCODING', message: '签名编码无效' };
      }
      if (!bytesEqual(sigBin.subarray(2, 10), pubBin.subarray(2, 10))) {
        return { ok: false, code: 'KEY_MISMATCH', message: '签名密钥 ID 与官方公钥不匹配' };
      }
      const sig64 = sigBin.subarray(10);
      const rawPub = pubBin.subarray(10);
      const manifestBytes = new TextEncoder().encode(manifestText);
      let sigOk = false;
      if (sigBin[1] === 0x44) {
        // Prehashed 'ED': Ed25519 over BLAKE2b-512(manifest)
        const digest = blake2b512(manifestBytes);
        sigOk = verifyEd25519(sig64, digest, rawPub);
      } else if (sigBin[1] === 0x64) {
        // Legacy 'Ed': Ed25519 directly over message
        sigOk = verifyEd25519(sig64, manifestBytes, rawPub);
      } else {
        return { ok: false, code: 'UNKNOWN_ALG', message: '未知的签名算法标识' };
      }
      if (!sigOk) return { ok: false, code: 'INVALID_SIGNATURE', message: 'Ed25519 签名验证未通过' };
      const trustedLine = lines[2] || '';
      if (!trustedLine.startsWith('trusted comment: ')) return { ok: false, code: 'BAD_COMMENT', message: '缺少 trusted comment' };
      const trustedBody = new TextEncoder().encode(trustedLine.slice(17));
      const combined = new Uint8Array(sig64.length + trustedBody.length);
      combined.set(sig64, 0);
      combined.set(trustedBody, sig64.length);
      if (!verifyEd25519(globalSig, combined, rawPub)) {
        return { ok: false, code: 'INVALID_GLOBAL_SIG', message: '全局签名验证未通过' };
      }
      const parsed = JSON.parse(manifestText);
      if (!parsed || typeof parsed.version !== 'string' || !parsed.platforms) {
        return { ok: false, code: 'BAD_MANIFEST', message: '清单字段不完整' };
      }
      return { ok: true, manifest: parsed };
    } catch (err) {
      return { ok: false, code: 'EXCEPTION', message: err && err.message ? err.message : String(err) };
    }
  }

  // ---------- Minimal SHA-256 hex for helper UI ----------
  async function sha256File(file, onProgress) {
    if (global.crypto && global.crypto.subtle && file.arrayBuffer) {
      // Stream via ReadableStream chunks into incremental pure JS SHA-256 so large APKs never load all at once
    }
    return sha256StreamFile(file, onProgress);
  }
  // Streaming pure JS SHA-256 (4MiB chunks via Blob.slice, constant memory)
  const K256 = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
  ];
  function rotr32(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
  function makeSha256() {
    let H0=0x6a09e667, H1=0xbb67ae85, H2=0x3c6ef372, H3=0xa54ff53a, H4=0x510e527f, H5=0x9b05688c, H6=0x1f83d9ab, H7=0x5be0cd19;
    const buf = new Uint8Array(64);
    let bufLen = 0;
    let totalBytes = 0;
    function compress(block) {
      const w = new Uint32Array(64);
      for (let i = 0; i < 16; i++) w[i] = (block[i*4] << 24) | (block[i*4+1] << 16) | (block[i*4+2] << 8) | block[i*4+3];
      for (let i = 16; i < 64; i++) {
        const s0 = rotr32(w[i-15], 7) ^ rotr32(w[i-15], 18) ^ (w[i-15] >>> 3);
        const s1 = rotr32(w[i-2], 17) ^ rotr32(w[i-2], 19) ^ (w[i-2] >>> 10);
        w[i] = (w[i-16] + s0 + w[i-7] + s1) >>> 0;
      }
      let a=H0, b=H1, c=H2, d=H3, e=H4, f=H5, g=H6, h=H7;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
        const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h=g; g=f; f=e; e=(d + t1)>>>0; d=c; c=b; b=a; a=(t1 + t2)>>>0;
      }
      H0=(H0+a)>>>0; H1=(H1+b)>>>0; H2=(H2+c)>>>0; H3=(H3+d)>>>0;
      H4=(H4+e)>>>0; H5=(H5+f)>>>0; H6=(H6+g)>>>0; H7=(H7+h)>>>0;
    }
    return {
      update(data) {
        totalBytes += data.length;
        let offset = 0;
        while (offset < data.length) {
          const take = Math.min(64 - bufLen, data.length - offset);
          buf.set(data.subarray(offset, offset + take), bufLen);
          bufLen += take;
          offset += take;
          if (bufLen === 64) { compress(buf); bufLen = 0; }
        }
      },
      hex() {
        const bitHi = Math.floor((totalBytes * 8) / 4294967296);
        const bitLo = (totalBytes * 8) >>> 0;
        const pad = new Uint8Array(bufLen < 56 ? 64 - bufLen : 128 - bufLen);
        pad[0] = 0x80;
        pad[pad.length - 8] = (bitHi >>> 24) & 0xff;
        pad[pad.length - 7] = (bitHi >>> 16) & 0xff;
        pad[pad.length - 6] = (bitHi >>> 8) & 0xff;
        pad[pad.length - 5] = bitHi & 0xff;
        pad[pad.length - 4] = (bitLo >>> 24) & 0xff;
        pad[pad.length - 3] = (bitLo >>> 16) & 0xff;
        pad[pad.length - 2] = (bitLo >>> 8) & 0xff;
        pad[pad.length - 1] = bitLo & 0xff;
        this.update(pad);
        const words = [H0, H1, H2, H3, H4, H5, H6, H7];
        return words.map(x => x.toString(16).padStart(8, '0')).join('');
      },
    };
  }
  async function sha256StreamFile(file, onProgress) {
    const hasher = makeSha256();
    const chunkSize = 4 * 1024 * 1024;
    for (let start = 0; start < file.size; start += chunkSize) {
      const slice = file.slice(start, Math.min(start + chunkSize, file.size));
      const bytes = new Uint8Array(await slice.arrayBuffer());
      hasher.update(bytes);
      if (typeof onProgress === 'function') onProgress(Math.min(1, (start + bytes.length) / Math.max(1, file.size)));
      // Yield to UI thread so animations stay silky smooth during hashing
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return hasher.hex();
  }

  global.AcmeMinisign = {
    verify: verifyMinisign,
    blake2b512: blake2b512,
    sha512: sha512Bytes,
    sha256StreamFile: sha256StreamFile,
  };
})(typeof window !== 'undefined' ? window : globalThis);
