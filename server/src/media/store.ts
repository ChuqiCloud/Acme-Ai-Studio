import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, open, readFile, rm, stat, unlink } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

/**
 * Private media object store. Originals, upload parts and derivatives are written as immutable
 * objects: a key is written once and never overwritten in place. The local driver keeps files
 * under one directory; the interface is deliberately small so an S3-compatible driver can be
 * added later without changing the domain layer or the database schema.
 */

export interface AssembledObject {
  byteSize: number;
  checksum: string;
}

export interface AssembleExpectation {
  byteSize: number;
  /** When null, only the byte size is verified. */
  checksum: string | null;
}

export class ObjectIntegrityError extends Error {
  readonly expectedBytes: number;
  readonly actualBytes: number;
  readonly expectedChecksum: string | null;
  readonly actualChecksum: string;
  constructor(expected: AssembleExpectation, actual: { byteSize: number; checksum: string }) {
    super('assembled object failed integrity check');
    this.name = 'ObjectIntegrityError';
    this.expectedBytes = expected.byteSize;
    this.actualBytes = actual.byteSize;
    this.expectedChecksum = expected.checksum;
    this.actualChecksum = actual.checksum;
  }
}

export class ObjectExistsError extends Error {
  constructor(key: string) {
    super('object already exists: ' + key);
    this.name = 'ObjectExistsError';
  }
}

export interface MediaStore {
  readonly kind: string;
  /** Writes a new immutable object. Throws ObjectExistsError if the key already exists. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Returns object bytes, or null when the object does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  /** Opens a readable stream, or null when the object does not exist. */
  getStream(key: string): Promise<Readable | null>;
  /** Removes an object; missing objects are ignored. */
  delete(key: string): Promise<void>;
  /**
   * Concatenates part objects in order into targetKey, computing the sha256 and byte size.
   * The target is written only when the assembled object matches the expectation; a mismatch
   * removes the temporary output and throws ObjectIntegrityError so the caller can retry bad
   * parts.
   */
  assemble(partKeys: string[], targetKey: string, expected: AssembleExpectation): Promise<AssembledObject>;
}

function normalizeKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0 || key.includes('\\') || key.startsWith('/')) {
    throw new Error('invalid object key');
  }
  const parts = key.split('/');
  if (parts.some((p) => p.length === 0 || p === '.' || p === '..')) throw new Error('invalid object key');
  return key;
}

export function createLocalMediaStore(rootDir: string): MediaStore {
  const root = resolve(rootDir);
  const pathFor = (key: string): string => {
    const target = resolve(root, normalizeKey(key));
    if (target !== root && !target.startsWith(root + sep)) throw new Error('object key escapes the media directory');
    return target;
  };
  const commitTemp = async (target: string, tmpPath: string): Promise<void> => {
    try {
      await link(tmpPath, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new ObjectExistsError(target);
      if (code !== 'EPERM' && code !== 'ENOSYS' && code !== 'EXDEV') throw error;
      // Filesystems without hard links: exclusive copy (never overwrites).
      await copyFile(tmpPath, target, 1 /* COPYFILE_EXCL */);
    } finally {
      await unlink(tmpPath).catch(() => undefined);
    }
  };

  return {
    kind: 'local',
    async put(key, bytes) {
      if (!(bytes instanceof Uint8Array)) throw new Error('object bytes are required');
      const target = pathFor(key);
      await mkdir(dirname(target), { recursive: true });
      const tmpPath = target + '.tmp-' + randomUUID();
      const handle = await open(tmpPath, 'wx');
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      try {
        await commitTemp(target, tmpPath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }
    },
    async get(key) {
      const target = pathFor(key);
      try {
        return new Uint8Array(await readFile(target));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    async getStream(key) {
      const target = pathFor(key);
      try {
        await stat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      return createReadStream(target);
    },
    async delete(key) {
      await unlink(pathFor(key)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    },
    async assemble(partKeys, targetKey, expected) {
      const target = pathFor(targetKey);
      await mkdir(dirname(target), { recursive: true });
      const tmpPath = target + '.assemble-' + randomUUID();
      const hash = createHash('sha256');
      let byteSize = 0;
      const out = createWriteStream(tmpPath, { flags: 'wx' });
      try {
        const writeChunk = (chunk: Buffer): Promise<void> =>
          new Promise((resolveWrite, rejectWrite) => {
            out.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()));
          });
        for (const key of partKeys) {
          for await (const chunk of createReadStream(pathFor(key))) {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
            hash.update(buf);
            byteSize += buf.byteLength;
            await writeChunk(buf);
          }
        }
        await new Promise<void>((resolveDone, rejectDone) => {
          out.end((error?: Error | null) => (error ? rejectDone(error) : resolveDone()));
        });
        const checksum = hash.digest('hex');
        if (byteSize !== expected.byteSize || (expected.checksum !== null && expected.checksum !== checksum)) {
          await rm(tmpPath, { force: true });
          throw new ObjectIntegrityError(expected, { byteSize, checksum });
        }
        await commitTemp(target, tmpPath);
        return { byteSize, checksum };
      } catch (error) {
        out.destroy();
        await rm(tmpPath, { force: true });
        throw error;
      }
    },
  };
}
