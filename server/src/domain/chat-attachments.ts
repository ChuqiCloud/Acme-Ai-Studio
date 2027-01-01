import { createHash } from 'node:crypto';
import type { Database } from '../db/database.js';
import { getProjectFileContent, requireProjectPermission } from './projects.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';

/**
 * Chat composer attachments (pasted or picked images & files).
 *
 * Flow:
 *  1. Browser uploads bytes via POST /v1/projects/:projectId/files (base64 JSON) and sends
 *     { fileId, name, contentType, byteSize, kind } in POST /messages attachments.
 *  2. Server validates every file belongs to the conversation's project, keeps metadata in
 *     conversation_turn.attachments_json, and copies it into the user message contentJson.attachments.
 *  3. On runPlanningTurn, text attachments are decoded inline into prompt context; image attachments
 *     are attached as vision ImageContent[] for vision-capable models, or converted into a
 *     reference block carrying mediaObjectId/fileId so image/video generation tools can use them
 *     even when the brain model is text-only (e.g. deepseek-flash).
 */

export interface ChatAttachmentInput {
  fileId: string;
  name: string;
  contentType: string;
  byteSize: number;
  kind: 'image' | 'file';
}

export const MAX_ATTACHMENTS_PER_TURN = 10;
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024; // matches uploadFile's 4 MB limit
export const MAX_ATTACHMENT_TEXT_CHARS = 16000;

export function normalizeAttachmentsInput(raw: unknown): ChatAttachmentInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new DomainError('VALIDATION_FAILED', 'attachments 必须是数组');
  if (raw.length > MAX_ATTACHMENTS_PER_TURN) {
    throw new DomainError('VALIDATION_FAILED', '单条消息最多附带 ' + String(MAX_ATTACHMENTS_PER_TURN) + ' 个附件');
  }
  const seen = new Set<string>();
  const out: ChatAttachmentInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainError('VALIDATION_FAILED', 'attachments[' + i + '] 格式无效');
    }
    const rec = item as Record<string, unknown>;
    const fileId = typeof rec.fileId === 'string' ? rec.fileId.trim() : '';
    if (!fileId || fileId.length > 120) throw new DomainError('VALIDATION_FAILED', 'attachments[' + i + '].fileId 无效');
    if (seen.has(fileId)) continue;
    seen.add(fileId);
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 200) : ('附件-' + String(i + 1));
    const contentType = typeof rec.contentType === 'string' && rec.contentType.trim() ? rec.contentType.trim().slice(0, 120) : 'application/octet-stream';
    const byteSize = typeof rec.byteSize === 'number' && Number.isSafeInteger(rec.byteSize) && rec.byteSize >= 0 ? rec.byteSize : 0;
    if (byteSize > MAX_ATTACHMENT_BYTES) throw new DomainError('VALIDATION_FAILED', '附件「' + name + '」超过 4 MB 大小上限');
    const kind: 'image' | 'file' = contentType.startsWith('image/') || rec.kind === 'image' ? 'image' : 'file';
    out.push({ fileId, name, contentType: kind === 'image' && !contentType.startsWith('image/') ? 'image/png' : contentType, byteSize, kind });
  }
  return out;
}

export function parseStoredAttachments(raw: unknown): ChatAttachmentInput[] {
  let v: unknown = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return []; }
  }
  if (!Array.isArray(v)) return [];
  const out: ChatAttachmentInput[] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.fileId !== 'string' || !r.fileId) continue;
    const contentType = typeof r.contentType === 'string' ? r.contentType : 'application/octet-stream';
    out.push({
      fileId: r.fileId,
      name: typeof r.name === 'string' && r.name ? r.name : '附件',
      contentType,
      byteSize: typeof r.byteSize === 'number' && Number.isFinite(r.byteSize) ? r.byteSize : 0,
      kind: r.kind === 'image' || contentType.startsWith('image/') ? 'image' : 'file',
    });
  }
  return out;
}

/** Verifies every attachment belongs to projectId and exists; throws NOT_FOUND otherwise. */
export async function assertAttachmentsInProject(db: Database, actor: Actor, projectId: string, attachments: ChatAttachmentInput[]): Promise<void> {
  if (attachments.length === 0) return;
  await requireProjectPermission(db, actor, projectId, 'read');
  for (const att of attachments) {
    const row = await db.query<{ id: string; byte_size: number | string }>(
      'SELECT id, byte_size FROM project_file WHERE id = ? AND project_id = ? LIMIT 1',
      [att.fileId, projectId],
    );
    if (!row.rows[0]) {
      throw new DomainError('VALIDATION_FAILED', '附件「' + att.name + '」不属于当前项目或不存在', { code: 'ATTACHMENT_PROJECT_MISMATCH' });
    }
    const sz = Number(row.rows[0].byte_size ?? 0);
    if (sz > MAX_ATTACHMENT_BYTES) throw new DomainError('VALIDATION_FAILED', '附件「' + att.name + '」超过 4 MB 大小上限');
  }
}

const TEXT_MIME_RE = /^(text\/|application\/(json|xml|javascript|x-javascript|yaml|x-yaml|csv|sql|markdown|rtf))/i;
const TEXT_EXT_RE = /\.(txt|md|markdown|json|jsonc|csv|tsv|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|cs|sql|html|htm|css|scss|xml|yaml|yml|toml|ini|cfg|conf|sh|bash|ps1|bat|log|env)$/i;

export function isTextLikeAttachment(att: ChatAttachmentInput): boolean {
  return TEXT_MIME_RE.test(att.contentType) || TEXT_EXT_RE.test(att.name);
}

/** Finds or creates a media_object for an image attachment so tools (image.reference etc.) can reference it. */
export async function ensureMediaObjectForFile(db: Database, projectId: string, fileId: string, actorUserId: string | null, nowIso: string): Promise<string | null> {
  const existing = await db.query<{ id: string }>('SELECT id FROM media_object WHERE project_id = ? AND file_id = ? LIMIT 1', [projectId, fileId]);
  if (existing.rows[0]) return existing.rows[0].id;
  const f = await db.query<{ content_type: string; byte_size: number | string; checksum: string }>(
    'SELECT content_type, byte_size, checksum FROM project_file WHERE id = ? AND project_id = ? LIMIT 1',
    [fileId, projectId],
  );
  const fr = f.rows[0];
  if (!fr) return null;
  const id = (await import('node:crypto')).randomUUID();
  try {
    await db.query(
      'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, projectId, fileId, 'original', fr.content_type.startsWith('image/') ? 'image' : 'document', fr.content_type, Number(fr.byte_size), fr.checksum, actorUserId, nowIso],
    );
    return id;
  } catch {
    const again = await db.query<{ id: string }>('SELECT id FROM media_object WHERE project_id = ? AND file_id = ? LIMIT 1', [projectId, fileId]);
    return again.rows[0]?.id ?? null;
  }
}

export interface BuiltAttachmentPrompt {
  /** Text appended to the user prompt (text file contents + references to images/files). */
  contextBlock: string;
  /** Image blocks ready for Pi agent.prompt(text, images). */
  images: Array<{ type: 'image'; data: string; mimeType: string }>;
  /** True when the model got actual vision blocks rather than text-only references. */
  sentAsVision: boolean;
  /** Summary persisted on user message contentJson (for UI badges). */
  summary: Array<{ fileId: string; name: string; contentType: string; byteSize: number; kind: 'image' | 'file'; mediaObjectId?: string | null }>;
}

export async function buildAttachmentPrompt(
  db: Database,
  actor: Actor,
  projectId: string,
  attachments: ChatAttachmentInput[],
  modelSupportsImages: boolean,
): Promise<BuiltAttachmentPrompt> {
  if (attachments.length === 0) return { contextBlock: '', images: [], sentAsVision: false, summary: [] };
  await assertAttachmentsInProject(db, actor, projectId, attachments);
  const nowIso = new Date().toISOString();
  const lines: string[] = [];
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  const summary: BuiltAttachmentPrompt['summary'] = [];

  for (const att of attachments) {
    const mediaObjectId = await ensureMediaObjectForFile(db, projectId, att.fileId, actor.userId, nowIso);
    summary.push({ fileId: att.fileId, name: att.name, contentType: att.contentType, byteSize: att.byteSize, kind: att.kind, mediaObjectId });

    if (att.kind === 'image') {
      if (modelSupportsImages) {
        try {
          const f = await getProjectFileContent(db, projectId, att.fileId);
          images.push({ type: 'image', data: Buffer.from(f.content).toString('base64'), mimeType: att.contentType.startsWith('image/') ? att.contentType : 'image/png' });
          lines.push('用户上传了一张图片「' + att.name + '」：已作为图片直接附在本条消息中供你查看。fileId=' + att.fileId + (mediaObjectId ? '，mediaObjectId=' + mediaObjectId : '') + '。');
        } catch {
          lines.push('用户上传了图片「' + att.name + '」，但读取图片字节失败（fileId=' + att.fileId + '）。');
        }
      } else {
        lines.push(
          '用户上传了一张图片「' + att.name + '」（fileId=' + att.fileId + (mediaObjectId ? '，mediaObjectId=' + mediaObjectId : '') + '）。' +
          '当前对话大脑模型不直接接收图像像素，但你可以正常处理它：' +
          '1) 若用户想基于这张图改图/生成参考图，调用 generate_image 并把 referenceMediaIds 设为 ["' + (mediaObjectId ?? att.fileId) + '"]；' +
          '2) 若用户想让它动起来，调用 generate_video 并把 firstFrameMediaId 设为 "' + (mediaObjectId ?? att.fileId) + '"。',
        );
      }
    } else if (isTextLikeAttachment(att)) {
      try {
        const f = await getProjectFileContent(db, projectId, att.fileId);
        const text = Buffer.from(f.content).toString('utf8').slice(0, MAX_ATTACHMENT_TEXT_CHARS);
        lines.push('用户上传了文件「' + att.name + '」（fileId=' + att.fileId + '，' + String(att.byteSize) + ' 字节），内容如下：\n<<<FILE:' + att.name + '>>>\n' + text + '\n<<<END_FILE>>>');
      } catch {
        lines.push('用户上传了文件「' + att.name + '」（fileId=' + att.fileId + '），读取内容失败。');
      }
    } else {
      lines.push('用户上传了文件「' + att.name + '」（' + att.contentType + '，' + String(att.byteSize) + ' 字节，fileId=' + att.fileId + (mediaObjectId ? '，mediaObjectId=' + mediaObjectId : '') + '）。如需分析该文件内容，可说明需要把它转为文本或截图后查看。');
    }
  }

  void createHash;
  return {
    contextBlock: '\n\n【本次消息附带的附件】\n' + lines.join('\n\n'),
    images,
    sentAsVision: images.length > 0,
    summary,
  };
}

export function modelLikelySupportsVision(modelId: string): boolean {
  const m = (modelId || '').toLowerCase();
  if (!m) return false;
  // Known text-only families the user commonly uses on relays:
  if (/^deepseek[-_.]?(flash|chat|coder|reasoner|r1|v3)/.test(m)) return false;
  if (/^(glm-(4|5)(?!.*v))/.test(m)) return false;
  if (/minimax[-_.]?(m1|m2|m3|m4|text)/.test(m)) return false;
  return /(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|gpt-6|chatgpt-image|claude-3|claude-sonnet|claude-opus|claude-haiku|gemini|qwen-vl|qwen2-vl|qwen2\.5-vl|qwen3-vl|glm-4v|glm-4\.5v|glm-4\.6v|internvl|llava|vision|kimi-vl|doubao-vision)/.test(m);
}
