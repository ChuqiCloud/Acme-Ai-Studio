import { DraftQueue, type DraftQueueStorage } from '../lib/draftQueue';
import type { ReviewDraft } from '../lib/offlineDrafts';
import { nativeDraftStoreFor } from '../native/draftStore';

/**
 * Shared offline draft queue for the signed-in phone user (P4-04). The storage is attached on
 * sign-in (per-user file in the app document directory) and detached on sign-out so a shared
 * device never shows one reviewer's drafts to another.
 */

const memoryStorage: DraftQueueStorage = {
  async load(): Promise<ReviewDraft[]> { return []; },
  async save(): Promise<void> { /* no-op until a user is signed in */ },
};

export const draftQueue = new DraftQueue(memoryStorage);

/**
 * Re-binds the queue to a user's on-device storage (scoped by instance and user); loaded from
 * disk by the next ensureLoaded.
 */
export function attachDraftQueueForUser(userId: string, instanceUrl?: string): Promise<ReviewDraft[]> {
  return draftQueue.attach(nativeDraftStoreFor(userId, instanceUrl));
}

/** Drops the in-memory queue (sign-out); storage for the user stays on disk for next sign-in. */
export function detachDraftQueue(): void {
  draftQueue.detach();
}
