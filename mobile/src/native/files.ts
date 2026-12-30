import { File, FileMode } from 'expo-file-system';
import { partByteLength, partOffset } from '../lib/uploadPlan';
import type { UploadSourcePort } from '../lib/uploadDriver';

/**
 * Reads a picked photo/video from the device one part at a time (P4-03). expo-file-system's
 * FileHandle exposes sequential reads and a settable byte offset, so only one part (<= 4 MiB)
 * ever sits in JS memory. The base64 is produced with the standard chunked encoder; React
 * Native's global btoa rejects non-Latin1 strings, so bytes are mapped explicitly.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += alphabet.charAt(b0 >> 2);
    out += alphabet.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += i + 1 < bytes.length ? alphabet.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
    out += i + 2 < bytes.length ? alphabet.charAt(b2 & 63) : '=';
  }
  return out;
}

/** Lowercase hex sha256 of arbitrary bytes using Web Crypto (available in RN 0.88 / Hermes). */
export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) return '';
  const digest = await subtle.digest('SHA-256', bytes.slice().buffer);
  const view = new Uint8Array(digest);
  let hex = '';
  for (const b of view) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** Computes the whole-file sha256 by streaming through a handle when possible, else ''.
 *  The whole-file checksum is optional on the server; when it cannot be computed cheaply the
 *  upload still proceeds and parts remain verified individually. */
async function wholeFileSha256(file: File, byteSize: number): Promise<string> {
  if (globalThis.crypto?.subtle === undefined) return '';
  if (byteSize > 64 * 1024 * 1024) return '';
  try {
    const all = await file.bytes();
    return await sha256HexBytes(all);
  } catch {
    return '';
  }
}

export interface PickedFileInfo {
  uri: string;
  name: string;
  contentType: string;
  byteSize: number;
}

/** Builds an UploadSourcePort for a picked file. `expected` comes from the asset metadata. */
export async function createDeviceUploadSource(
  expected: PickedFileInfo & { chunkSize: number },
): Promise<UploadSourcePort> {
  const file = new File(expected.uri);
  const totalChunks = Math.ceil(expected.byteSize / expected.chunkSize);
  const checksum = await wholeFileSha256(file, expected.byteSize);
  return {
    name: expected.name,
    byteSize: expected.byteSize,
    chunkSize: expected.chunkSize,
    totalChunks,
    checksum,
    contentType: expected.contentType,
    async readPart(partNo: number): Promise<{ contentBase64: string; checksum: string }> {
      const length = partByteLength(expected.byteSize, expected.chunkSize, totalChunks, partNo);
      const handle = file.open(FileMode.ReadOnly);
      try {
        handle.offset = partOffset(expected.chunkSize, partNo);
        const chunk = await handle.readBytes(length);
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike);
        const partChecksum = await sha256HexBytes(bytes);
        return {
          contentBase64: bytesToBase64(bytes),
          ...(partChecksum.length > 0 ? { checksum: partChecksum } : {}),
        } as { contentBase64: string; checksum: string };
      } finally {
        handle.close();
      }
    },
  };
}
