import { deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * P3-09 minimal ZIP writer/reader for project packages.
 *
 * Packages use the ZIP "store" method (no compression): media files are already compressed
 * images, and stored entries keep the format small enough to implement without third-party
 * dependencies. Every entry records its CRC-32 and, alongside in the manifest, a SHA-256.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipInputEntry {
  name: string;
  bytes: Uint8Array;
}

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
  crc32: number;
  compressedSize: number;
  method: number;
}

export class ZipError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    time: ((date.getUTCHours() & 0x1f) << 11) | ((date.getUTCMinutes() & 0x3f) << 5) | ((Math.floor(date.getUTCSeconds() / 2)) & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | (((date.getUTCMonth() + 1) & 0x0f) << 5) | (date.getUTCDate() & 0x1f),
  };
}

/** Writes a deterministic ZIP archive (stored entries, UTF-8 names). */
export function writeZip(entries: ZipInputEntry[], when: Date = new Date()): Uint8Array {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.name.length === 0 || entry.name.startsWith('/') || entry.name.includes('\\') || entry.name.split('/').includes('..')) {
      throw new ZipError('ZIP_INVALID_NAME', 'invalid zip entry name: ' + entry.name);
    }
    if (seen.has(entry.name)) throw new ZipError('ZIP_DUPLICATE_NAME', 'duplicate zip entry: ' + entry.name);
    seen.add(entry.name);
  }
  const stamp = dosDateTime(when);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.bytes);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

/** Reads a ZIP archive (stored or deflated entries), validating sizes, CRC-32 and paths. */
export function readZip(bytes: Uint8Array): ZipEntry[] {
  const buf = Buffer.from(bytes);
  if (buf.length < 22) throw new ZipError('ZIP_INVALID', 'zip archive is too short');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError('ZIP_INVALID', 'zip end-of-central-directory record is missing');
  const count = buf.readUInt16LE(eocd + 10);
  const centralSize = buf.readUInt32LE(eocd + 12);
  const centralOffset = buf.readUInt32LE(eocd + 16);
  if (centralOffset + centralSize > buf.length) throw new ZipError('ZIP_INVALID', 'zip central directory is out of bounds');
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let p = centralOffset;
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ZipError('ZIP_INVALID', 'zip central directory entry is corrupt');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if ((flags & 0x0001) !== 0) throw new ZipError('ZIP_ENCRYPTED', 'encrypted zip entries are not supported');
    if (name.length === 0 || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) {
      throw new ZipError('ZIP_INVALID_NAME', 'invalid zip entry name: ' + name);
    }
    if (seen.has(name)) throw new ZipError('ZIP_DUPLICATE_NAME', 'duplicate zip entry: ' + name);
    seen.add(name);
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw new ZipError('ZIP_INVALID', 'zip local header is corrupt for ' + name);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) throw new ZipError('ZIP_INVALID', 'zip entry data is out of bounds for ' + name);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw); } catch { throw new ZipError('ZIP_INVALID', 'deflated entry cannot be inflated: ' + name); }
    } else throw new ZipError('ZIP_UNSUPPORTED_METHOD', 'unsupported zip compression method for ' + name);
    if (data.length !== uncompSize) throw new ZipError('ZIP_SIZE_MISMATCH', 'zip entry size mismatch for ' + name);
    if (crc32(data) !== crc) throw new ZipError('ZIP_CRC_MISMATCH', 'zip entry CRC-32 mismatch for ' + name);
    entries.push({ name, bytes: new Uint8Array(data), crc32: crc, compressedSize: compSize, method });
  }
  return entries;
}

export function zipBytesEntry(name: string, text: string): ZipInputEntry {
  return { name, bytes: new Uint8Array(Buffer.from(text, 'utf8')) };
}

export { deflateRawSync };
