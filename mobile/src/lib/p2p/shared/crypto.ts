import { p256 } from '@noble/curves/nist.js';
import { gcm } from '@noble/ciphers/aes.js';
import { sha256Bytes, sha256HexBytes } from './sha256';

/**
 * End-to-end encryption for the P2P / relay tunnel.
 * - Pre-handshake messages are encrypted with SHA-256(linkSecret) where linkSecret is only in
 *   the QR code shown on the PC screen.
 * - Session messages derive their key from ECDH P-256 ephemeral keys MIXED with linkSecret.
 *   A public MQTT broker cannot decrypt traffic or impersonate a peer without the QR linkSecret.
 *
 * Randomness rule: cryptographic randomness ONLY. On React Native/Hermes the host app must
 * register expo-crypto's native CSPRNG via setRandomBytesProvider() before any P2P operation;
 * there is never a Math.random() fallback.
 */

let registeredRng: ((length: number) => Uint8Array) | null = null;

export function setRandomBytesProvider(fn: (length: number) => Uint8Array): void {
  registeredRng = fn;
}

export function randomBytes(length: number): Uint8Array {
  if (registeredRng) {
    const out = registeredRng(length);
    if (out.length !== length) throw new Error('Randomness provider returned wrong length');
    return out;
  }
  const cryptoObj = (globalThis as unknown as { crypto?: { getRandomValues?(arr: Uint8Array): Uint8Array } }).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    return cryptoObj.getRandomValues(new Uint8Array(length));
  }
  throw new Error('No cryptographically secure random source available; register one via setRandomBytesProvider()');
}

export function randomHex(length: number): string {
  const bytes = randomBytes(Math.ceil(length / 2));
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i]!.toString(16).padStart(2, '0');
  return hex.slice(0, length);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function bytesToBase64(b: Uint8Array): string {
  const g = globalThis as unknown as { Buffer?: { from(a: Uint8Array): { toString(enc: string): string } } };
  if (g.Buffer) return g.Buffer.from(b).toString('base64');
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s);
}

export function base64ToBytes(s: string): Uint8Array {
  const g = globalThis as unknown as { Buffer?: { from(s: string, enc: string): Uint8Array } };
  if (g.Buffer) return new Uint8Array(g.Buffer.from(s, 'base64'));
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function sha256Hex(input: string): string {
  return sha256HexBytes(new TextEncoder().encode(input));
}

export function linkPreKey(linkSecret: string): Uint8Array {
  return sha256Bytes(new TextEncoder().encode('acme-prekey:' + linkSecret));
}

export interface TunnelKeyPair {
  secretKey: Uint8Array;
  publicKeyBase64: string;
}

export function generateTunnelKeyPair(): TunnelKeyPair {
  // Draw entropy from our own CSPRNG provider rather than @noble utils: @noble caches globalThis.crypto at load time,
  // which is undefined in React Native Hermes. Always draw from our explicit CSPRNG provider.
  let priv = randomBytes(32);
  while (!p256.utils.isValidSecretKey(priv)) priv = randomBytes(32);
  const pub = p256.getPublicKey(priv, false);
  return { secretKey: priv, publicKeyBase64: bytesToBase64(pub) };
}

export function deriveAuthenticatedSessionKey(mySecretKey: Uint8Array, peerPublicKeyBase64: string, linkSecret: string): Uint8Array {
  const peerPub = base64ToBytes(peerPublicKeyBase64);
  if (peerPub.length !== 65 || peerPub[0] !== 4) throw new Error('Invalid ECDH public key');
  const shared = p256.getSharedSecret(mySecretKey, peerPub, false);
  return sha256Bytes(concat(concat(shared.subarray(1), new TextEncoder().encode(':link:')), new TextEncoder().encode(linkSecret)));
}

export function encryptPacket(plaintext: Uint8Array, key: Uint8Array, aadText: string): Uint8Array {
  const nonce = randomBytes(12);
  const aad = new TextEncoder().encode(aadText);
  const ciphertext = gcm(key, nonce, aad).encrypt(plaintext);
  const out = new Uint8Array(nonce.length + ciphertext.length);
  out.set(nonce, 0);
  out.set(ciphertext, nonce.length);
  return out;
}

export function decryptPacket(packet: Uint8Array, key: Uint8Array, aadText: string): Uint8Array {
  if (packet.length < 13) throw new Error('Encrypted packet too short');
  const nonce = packet.subarray(0, 12);
  const ciphertext = packet.subarray(12);
  const aad = new TextEncoder().encode(aadText);
  return gcm(key, nonce, aad).decrypt(ciphertext);
}

export function encodeEncryptedEnvelope(obj: unknown, key: Uint8Array, aadText: string): string {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  return bytesToBase64(encryptPacket(raw, key, aadText));
}

export function decodeEncryptedEnvelope<T>(b64: string, key: Uint8Array, aadText: string): T {
  const bytes = decryptPacket(base64ToBytes(b64), key, aadText);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}
