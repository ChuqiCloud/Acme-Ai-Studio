import { createHash } from 'node:crypto';
import type { DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { DomainError } from './errors.js';

/**
 * Vendor media transfer (P0-05 preview hardening).
 *
 * Grok (xAI) and Seedance (Ark) run outside this deployment and cannot read private:// storage
 * references. Before a job is submitted to a channel adapter, private first-frame / reference
 * references are resolved to verified bytes, checked against their frozen SHA-256 checksum and
 * the project/channel egress policy, and handed to the vendor as a self-contained data: URI.
 */

export interface ResolvedVendorMedia {
  url: string;
  mimeType: string;
  byteSize: number;
  checksum: string;
  origin: 'remote_url' | 'data_uri' | 'private_media';
}

function mimeFromBytes(bytes: Uint8Array): string {
  if (bytes.byteLength >= 12 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.byteLength >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'image/webp';
  if (bytes.byteLength >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'video/mp4';
  return 'application/octet-stream';
}

/** Asserts that sending media from this project to this channel does not violate egress policy. */
export async function assertMediaEgressAllowed(
  db: DbExecutor,
  projectId: string,
  channelId: string | null | undefined,
): Promise<void> {
  if (!channelId) {
    throw new DomainError('FORBIDDEN', 'vendor media transfer requires a bound channel', { code: 'EGRESS_BLOCKED' });
  }
  const proj = await db.query<{ egress_policy: string }>('SELECT egress_policy FROM project WHERE id = ?', [projectId]);
  const policy = proj.rows[0]?.egress_policy ?? 'external_allowed';
  const ch = await db.query<{ zone: string; status: string }>('SELECT zone, status FROM provider_channel WHERE id = ?', [channelId]);
  const channel = ch.rows[0];
  if (!channel || channel.status !== 'active') {
    throw new DomainError('FORBIDDEN', 'channel is missing or disabled for media transfer', { code: 'ROUTE_NOT_ALLOWED', channelId });
  }
  if (policy === 'internal_only') {
    const cls = await db.query<{ zone: string }>('SELECT zone FROM route_classification WHERE channel_id = ? LIMIT 1', [channelId]);
    const zone = cls.rows[0]?.zone ?? channel.zone;
    if (zone !== 'internal') {
      throw new DomainError('FORBIDDEN', 'project is internal_only; private media cannot be sent to an external route', {
        code: 'EGRESS_BLOCKED', channelId, zone,
      });
    }
  }
}

/**
 * Resolves a reference (https URL, data: URI, private://<key>, or media_object/project_file id)
 * into a vendor-readable URL (https or data:image/...;base64,...), verifying SHA-256 and size.
 */
export async function resolveVendorMediaUrl(
  db: DbExecutor,
  mediaStore: MediaStore | undefined,
  ref: string,
  options: { expectedChecksum?: string | null; maxBytes?: number; label?: string } = {},
): Promise<ResolvedVendorMedia> {
  const trimmed = ref.trim();
  const label = options.label ?? 'media';
  if (/^https:\/\//i.test(trimmed)) {
    // Public HTTPS URLs are directly fetchable by the vendor (never send private http links unverified).
    return { url: trimmed, mimeType: 'image/*', byteSize: 0, checksum: '', origin: 'remote_url' };
  }
  if (/^http:\/\//i.test(trimmed)) {
    throw new DomainError('VALIDATION_FAILED', label + ' external URL must use HTTPS', { code: 'MEDIA_URL_INSECURE' });
  }
  if (trimmed.startsWith('data:')) {
    const comma = trimmed.indexOf(',');
    if (comma < 0) throw new DomainError('VALIDATION_FAILED', label + ' data URI is malformed', { code: 'MEDIA_DATA_INVALID' });
    const bytes = Buffer.from(trimmed.slice(comma + 1), 'base64');
    if (bytes.byteLength === 0) throw new DomainError('VALIDATION_FAILED', label + ' data URI is empty', { code: 'MEDIA_DATA_INVALID' });
    const checksum = createHash('sha256').update(bytes).digest('hex');
    if (options.expectedChecksum && checksum.toLowerCase() !== options.expectedChecksum.toLowerCase()) {
      throw new DomainError('CONFLICT', label + ' SHA-256 checksum mismatch', { code: 'MEDIA_CHECKSUM_MISMATCH' });
    }
    const mime = trimmed.slice(5, trimmed.indexOf(';') > 0 ? trimmed.indexOf(';') : comma).trim() || mimeFromBytes(bytes);
    return { url: 'data:' + mime + ';base64,' + bytes.toString('base64'), mimeType: mime, byteSize: bytes.byteLength, checksum, origin: 'data_uri' };
  }

  let storageKey = '';
  let mimeType = '';
  let inlineBytes: Uint8Array | null = null;
  if (trimmed.startsWith('private://')) {
    storageKey = trimmed.slice('private://'.length);
  } else if (trimmed.length > 0) {
    const rows = await db.query<{ storage_key: string | null; content_type: string | null; inline_content?: unknown }>(
      'SELECT pf.storage_key AS storage_key, COALESCE(mo.content_type, pf.content_type) AS content_type, pf.content AS inline_content ' +
        'FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.id = ?',
      [trimmed],
    );
    const row = rows.rows[0];
    storageKey = row?.storage_key ?? '';
    mimeType = row?.content_type ?? '';
    if (!storageKey && row && row.inline_content !== undefined && row.inline_content !== null) {
      const raw = row.inline_content;
      inlineBytes = raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(Buffer.from(String(raw), 'base64'));
    }
  }
  if (!storageKey && inlineBytes === null) {
    throw new DomainError('VALIDATION_FAILED', label + ' private storage reference is invalid', { code: 'MEDIA_REF_INVALID' });
  }
  let bytes: Uint8Array | null = inlineBytes;
  if (bytes === null && storageKey && mediaStore !== undefined) {
    bytes = await mediaStore.get(storageKey).catch(() => null);
  }
  if (bytes === null || bytes.byteLength === 0) {
    throw new DomainError('CONFLICT', label + ' bytes are missing from private storage', { code: 'MEDIA_BYTES_MISSING', storageKey });
  }
  const maxBytes = options.maxBytes ?? 25 * 1024 * 1024;
  if (bytes.byteLength > maxBytes) {
    throw new DomainError('VALIDATION_FAILED', label + ' exceeds maximum transfer size', { code: 'MEDIA_TOO_LARGE', byteSize: bytes.byteLength, maxBytes });
  }
  const checksum = createHash('sha256').update(bytes).digest('hex');
  if (options.expectedChecksum && checksum.toLowerCase() !== options.expectedChecksum.toLowerCase()) {
    throw new DomainError('CONFLICT', label + ' SHA-256 checksum mismatch', {
      code: 'MEDIA_CHECKSUM_MISMATCH', expected: options.expectedChecksum, actual: checksum,
    });
  }
  const mime = mimeType.startsWith('image/') || mimeType.startsWith('video/') ? mimeType : mimeFromBytes(bytes);
  return {
    url: 'data:' + mime + ';base64,' + Buffer.from(bytes).toString('base64'),
    mimeType: mime,
    byteSize: bytes.byteLength,
    checksum,
    origin: 'private_media',
  };
}

/**
 * Prepares a job payload copy for a channel adapter: converts private firstFrameRef / lastFrameRef
 * into verified data: URIs without mutating the persisted payload JSON, and enforces egress policy.
 * Mock-vendor jobs keep firstFrameRef untouched (tests inspect private:// mapping on mock routes).
 */
export async function preparePayloadForChannelAdapter(
  db: DbExecutor,
  mediaStore: MediaStore | undefined,
  job: { id: string; channelId: string | null; payload: Record<string, unknown> },
  channelProtocol: string | null,
): Promise<Record<string, unknown>> {
  const payload = job.payload;
  const needsFirstFrame = typeof payload.firstFrameRef === 'string' && payload.firstFrameRef.length > 0;
  const needsLastFrame = typeof payload.lastFrameRef === 'string' && payload.lastFrameRef.length > 0;
  if (!needsFirstFrame && !needsLastFrame) return payload;
  // Only resolve for real external video protocols; mock_vendor receives private:// by design.
  const isRealVideoProtocol = channelProtocol === 'xai_video' || channelProtocol === 'ark_video';
  if (!isRealVideoProtocol) return payload;
  const projRow = (await db.query<{ project_id: string }>('SELECT project_id FROM job WHERE id = ?', [job.id])).rows[0];
  await assertMediaEgressAllowed(db, projRow?.project_id ?? '', job.channelId);
  const out: Record<string, unknown> = { ...payload };
  if (needsFirstFrame) {
    const resolved = await resolveVendorMediaUrl(db, mediaStore, String(payload.firstFrameRef), {
      expectedChecksum: typeof payload.firstFrameChecksum === 'string' ? payload.firstFrameChecksum : null,
      label: 'first frame',
    });
    out.resolvedFirstFrameUrl = resolved.url;
    out.firstFrameUrl = resolved.url;
  }
  if (needsLastFrame) {
    const resolved = await resolveVendorMediaUrl(db, mediaStore, String(payload.lastFrameRef), { label: 'last frame' });
    out.resolvedLastFrameUrl = resolved.url;
  }
  return out;
}
