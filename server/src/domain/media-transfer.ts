import { createHash } from 'node:crypto';
import type { DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { DomainError } from './errors.js';
import { resolveCharacterVoiceMediaIds } from './audio-track.js';
import { resolveModelProfile } from './model-profiles.js';
import { resolveVideoRatio } from './video-ratio.js';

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
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) return 'audio/wav';
  if (bytes.byteLength >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'audio/mpeg';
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
  const mime = mimeType.startsWith('image/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/') ? mimeType : mimeFromBytes(bytes);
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
  const isRealVideoProtocol = channelProtocol === 'xai_video' || channelProtocol === 'ark_video';
  const isVideoOp = typeof payload.operation === 'string' ? payload.operation.startsWith('video.') : (job.payload.kind === 'video');
  if (!isRealVideoProtocol) return payload;

  // Guarantee structured ratio on every job reaching a real video adapter (including legacy jobs
  // enqueued before ratio was persisted and plain text-to-video jobs that skip media resolution).
  let projectAspect: string | null = null;
  if (payload.ratio === undefined && payload.aspectRatio === undefined && payload.aspect_ratio === undefined) {
    const ar = await db.query<{ aspect: string | null }>(
      'SELECT p.aspect AS aspect FROM job j JOIN project p ON p.id = j.project_id WHERE j.id = ?',
      [job.id],
    ).catch(() => ({ rows: [] as Array<{ aspect: string | null }> }));
    projectAspect = ar.rows[0]?.aspect ?? null;
  }
  const effectiveRatio = resolveVideoRatio(payload.ratio ?? payload.aspectRatio ?? payload.aspect_ratio, projectAspect);

  if (!needsFirstFrame && !needsLastFrame && !(isVideoOp && (payload.shotId || payload.characterAssetIds || payload.voiceMediaObjectIds || payload.modelProfile || payload.modelKind))) {
    return { ...payload, ratio: effectiveRatio };
  }

  const projRow = (await db.query<{ project_id: string }>('SELECT project_id FROM job WHERE id = ?', [job.id])).rows[0];
  const projectId = projRow?.project_id ?? '';
  await assertMediaEgressAllowed(db, projectId, job.channelId);

  let channelZone: string | null = null;
  let channelDataPolicy: Record<string, unknown> | null = null;
  let capabilityLimits: Record<string, unknown> | null = null;
  if (job.channelId !== null) {
    const ch = await db.query<{ zone: string; data_policy: unknown }>('SELECT zone, data_policy FROM provider_channel WHERE id = ?', [job.channelId]);
    channelZone = ch.rows[0]?.zone ?? null;
    const rawPolicy = ch.rows[0]?.data_policy;
    if (typeof rawPolicy === 'string') { try { channelDataPolicy = JSON.parse(rawPolicy) as Record<string, unknown>; } catch { channelDataPolicy = {}; } }
    else channelDataPolicy = (rawPolicy as Record<string, unknown>) ?? {};

    // Best-effort capability-level model profile (limits.modelProfile) for this model+operation
    const modelIdRaw = String(payload.model ?? '');
    if (modelIdRaw.length > 0) {
      const capRows = await db.query<{ limits: unknown }>(
        'SELECT limits FROM route_capability WHERE channel_id = ? AND model_id = ? ORDER BY updated_at DESC LIMIT 1',
        [job.channelId, modelIdRaw],
      ).catch(() => ({ rows: [] as Array<{ limits: unknown }> }));
      const rawLimits = capRows.rows[0]?.limits;
      if (typeof rawLimits === 'string') { try { capabilityLimits = JSON.parse(rawLimits) as Record<string, unknown>; } catch { capabilityLimits = null; } }
      else capabilityLimits = (rawLimits as Record<string, unknown>) ?? null;
    }
  }

  // Resolve character reference voices (shot-bound revision -> voice media object) when voice generation is on.
  const voiceEnabled = payload.generateAudio !== false && payload.generate_audio !== false;
  const voiceRefs = isVideoOp && voiceEnabled
    ? await resolveCharacterVoiceMediaIds(db, projectId, payload, channelZone)
    : [];
  const out: Record<string, unknown> = { ...payload, ratio: effectiveRatio };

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

  if (voiceRefs.length > 0) {
    const profile = resolveModelProfile({
      modelId: String(payload.model ?? ''),
      ...(typeof payload.operation === 'string' ? { operation: payload.operation } : {}),
      channelProtocol,
      ...(payload.modelProfile !== undefined ? { payloadProfile: payload.modelProfile } : payload.modelKind !== undefined ? { payloadProfile: payload.modelKind } : {}),
      capabilityLimits,
      channelDataPolicy,
    });
    if (profile.voiceReferenceMode === 'none') {
      throw new DomainError('VALIDATION_FAILED', 'model profile (' + profile.label + ') does not support reference voice cloning; override the model type if this model actually supports it', {
        code: 'VOICE_REFERENCE_UNSUPPORTED', model: payload.model, modelProfile: profile,
      });
    }
    // Asset-id-only voice profiles (e.g. H3) reject local audio bytes upstream ('Invalid H3 project asset ID').
    // When a character has BOTH a local voice and an upstream platform voice asset id, select automatically by target model.
    if (profile.voiceReferenceMode === 'asset_id' && voiceRefs.some((v) => typeof v.upstreamVoiceAssetId !== 'string' || v.upstreamVoiceAssetId.length === 0)) {
      throw new DomainError('VALIDATION_FAILED', 'model profile (' + profile.label + ') accepts only platform voice asset IDs (not local audio samples); enter a platform voice asset ID on the character or override the model type', {
        code: 'H3_VOICE_ASSET_ID_REQUIRED', model: payload.model, modelProfile: profile,
      });
    }
    const audioUrls: string[] = [];
    for (const vr of voiceRefs) {
      if (profile.voiceReferenceMode === 'asset_id' && typeof vr.upstreamVoiceAssetId === 'string' && vr.upstreamVoiceAssetId.length > 0) {
        audioUrls.push(vr.upstreamVoiceAssetId);
        continue;
      }
      if (vr.voiceMediaObjectId.length > 0) {
        // prefer local audio for audio_file profiles even when upstreamVoiceAssetId is also present
      } else if (typeof vr.upstreamVoiceAssetId === 'string' && vr.upstreamVoiceAssetId.length > 0) {
        audioUrls.push(vr.upstreamVoiceAssetId);
        continue;
      }
      const resolved = await resolveVendorMediaUrl(db, mediaStore, vr.voiceMediaObjectId, {
        maxBytes: 15 * 1024 * 1024,
        label: 'character reference voice (' + (vr.assetName || vr.voiceMediaObjectId) + ')',
      });
      // Upstream reference audio budget: <=15MB per segment, WAV or MP3.
      audioUrls.push(resolved.url);
    }
    out.referenceAudioUrls = audioUrls;
    out.generateAudio = true;

    // Ark / Seedance rule: reference_audio cannot be combined with first/last frame mode alone;
    // when referenceImages are provided pass them along, and also pair a reference image for Seedance.
    const refImages: string[] = [];
    if (Array.isArray(payload.referenceImageIds)) {
      for (const ref of payload.referenceImageIds) {
        if (typeof ref === 'string' && ref.length > 0) {
          const r = await resolveVendorMediaUrl(db, mediaStore, ref, { label: 'voice-paired reference image' });
          refImages.push(r.url);
        }
      }
    }
    if (refImages.length === 0) {
      // Pull character image media linked on the resolved voice/character revision(s) so look + voice stay paired.
      const revIds = voiceRefs.map((v) => v.assetRevisionId).filter((id) => id.length > 0);
      if (revIds.length > 0) {
        const placeholders = revIds.map(() => '?').join(', ');
        const imgs = await db.query<{ media_object_id: string }>(
          'SELECT m.media_object_id FROM asset_revision_media m JOIN media_object mo ON mo.id = m.media_object_id WHERE m.asset_revision_id IN (' + placeholders + ') AND mo.content_type LIKE ? ORDER BY m.sort_order ASC LIMIT 6',
          [...revIds, 'image/%'],
        );
        for (const row of imgs.rows) {
          const rImg = await resolveVendorMediaUrl(db, mediaStore, row.media_object_id, { label: 'character reference image' });
          refImages.push(rImg.url);
        }
      }
    }
    if (refImages.length === 0 && typeof out.resolvedFirstFrameUrl === 'string') {
      refImages.push(out.resolvedFirstFrameUrl);
    }
    if (refImages.length > 0) {
      out.referenceImageUrls = refImages;
      // Seedance/Ark rule: reference_audio pairs with reference_image, NOT first_frame/last_frame.
      // Re-express firstFrameRef as a reference_image for this multimodal generation instead of
      // leaving a mutually-exclusive 'image' key on /v1/videos/generations.
      delete out.image;
      delete out.firstFrameUrl;
      delete out.firstFrameRef;
      delete out.resolvedFirstFrameUrl;
      delete out.lastFrameRef;
      delete out.resolvedLastFrameUrl;
    }
  }
  return out;
}
