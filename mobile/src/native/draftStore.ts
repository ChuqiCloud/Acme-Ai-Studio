import { Directory, File, Paths } from 'expo-file-system';
import type { DraftQueueStorage } from '../lib/draftQueue';
import { decodeDrafts, encodeDrafts, type ReviewDraft } from '../lib/offlineDrafts';

/**
 * On-device storage for offline review drafts (P4-04).
 *
 * Drafts live in the app's document directory (not the cache: the OS may evict caches while the
 * reviewer is offline). They contain comment text and are scoped per signed-in user so a shared
 * device never mixes one reviewer's drafts into another's review. Nothing here logs them.
 */

const DRAFT_DIR = 'acme-review-drafts';

function safeUserKey(userId: string): string {
  const cleaned = userId.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'anonymous';
}

function draftsFile(userId: string): File {
  const dir = new Directory(Paths.document, DRAFT_DIR);
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return new File(dir, 'drafts-' + safeUserKey(userId) + '.json');
}

export function nativeDraftStoreFor(userId: string): DraftQueueStorage {
  return {
    async load(): Promise<ReviewDraft[]> {
      try {
        const file = draftsFile(userId);
        if (!file.exists) return [];
        return decodeDrafts(await file.text());
      } catch {
        return [];
      }
    },
    async save(drafts: ReviewDraft[]): Promise<void> {
      try {
        const file = draftsFile(userId);
        if (!file.exists) file.create({ intermediates: true, overwrite: true });
        await file.write(encodeDrafts(drafts));
      } catch {
        // Persisting is best-effort; the in-memory queue still holds the drafts for this session.
      }
    },
  };
}
