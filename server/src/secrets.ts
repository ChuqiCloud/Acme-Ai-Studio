import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * P1-05 credential encryption.
 *
 * Channel credentials are encrypted at rest with AES-256-GCM using a 256-bit master key
 * supplied by ACME_SECRET_KEY or, for local development, a generated key file
 * (SECRET_KEY_FILE, default .studio/master.key). Only the execution path calls decrypt;
 * admin APIs and logs see key metadata and a masked hint only.
 */

export interface SecretBox {
  encrypt(plaintext: string, aad: string): string;
  decrypt(token: string, aad: string): string;
}

export class SecretDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretDecryptError';
  }
}

export const DEFAULT_SECRET_KEY_FILE = '.studio/master.key';
export const SECRET_CIPHERTEXT_PREFIX = 'v1';

function parseKeyMaterial(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  try {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === 32) return decoded;
  } catch {
    // not base64
  }
  return null;
}

export function createSecretBox(key: Uint8Array): SecretBox {
  if (key.length !== 32) throw new Error('secret box key must be exactly 32 bytes');
  const keyBuf = Buffer.from(key);
  return {
    encrypt(plaintext: string, aad: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
      cipher.setAAD(Buffer.from(aad, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [SECRET_CIPHERTEXT_PREFIX, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
    },
    decrypt(token: string, aad: string): string {
      const parts = token.split('.');
      if (parts.length !== 4 || parts[0] !== SECRET_CIPHERTEXT_PREFIX) {
        throw new SecretDecryptError('unsupported ciphertext format');
      }
      const iv = Buffer.from(parts[1] as string, 'base64url');
      const tag = Buffer.from(parts[2] as string, 'base64url');
      const ciphertext = Buffer.from(parts[3] as string, 'base64url');
      if (iv.length !== 12 || tag.length !== 16) throw new SecretDecryptError('corrupt ciphertext envelope');
      try {
        const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
        decipher.setAAD(Buffer.from(aad, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        throw new SecretDecryptError('credential could not be decrypted with the configured master key');
      }
    },
  };
}

/** 64-bit zero padding keeps the mask independent of the raw secret length. */
export function maskSecret(secret: string): string {
  const prefix = secret.slice(0, 3);
  const suffix = secret.slice(-4);
  return prefix.length > 0 && suffix.length > 0 && secret.length >= 8 ? prefix + '...' + suffix : '****';
}

export interface MasterKeyOptions {
  env?: NodeJS.ProcessEnv;
  /** Local key file used when ACME_SECRET_KEY is unset. */
  keyFile?: string;
  /** Test hook: deterministic key instead of env/keyFile. */
  key?: Uint8Array;
}

/**
 * Resolves the process master key: explicit key option > ACME_SECRET_KEY > generated key file.
 * A malformed key never silently falls back to a new key.
 */
export function createSecretBoxFromEnv(options: MasterKeyOptions = {}): SecretBox {
  if (options.key) return createSecretBox(options.key);
  const env = options.env ?? process.env;
  const raw = env.ACME_SECRET_KEY;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = parseKeyMaterial(raw);
    if (!parsed) throw new Error('ACME_SECRET_KEY must be 32 bytes encoded as 64 hex chars or base64');
    return createSecretBox(parsed);
  }
  const keyFile = options.keyFile ?? ((env.SECRET_KEY_FILE?.trim() || DEFAULT_SECRET_KEY_FILE));
  if (existsSync(keyFile)) {
    const existing = parseKeyMaterial(readFileSync(keyFile, 'utf8'));
    if (!existing) throw new Error('master key file ' + keyFile + ' is malformed');
    return createSecretBox(existing);
  }
  const generated = randomBytes(32);
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  return createSecretBox(generated);
}
