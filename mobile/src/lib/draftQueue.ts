import {
  type ReviewDraft,
  decodeDrafts, encodeDrafts, draftsForShot, upsertDraft, removeDraft, repinDraft,
} from './offlineDrafts';
import { syncDrafts, type DraftSyncApiPort, type DraftSyncSummary } from './draftSync';

/**
 * In-memory + on-device queue of offline review drafts (P4-04).
 *
 * The queue is the single owner of the device's drafts: screens enqueue, re-confirm or discard
 * drafts through it and subscribe for re-renders; syncing walks pending drafts against the
 * server's version guards. Storage is an injected port so this runs under node --test.
 */
export interface DraftQueueStorage {
  load(): Promise<ReviewDraft[]>;
  save(drafts: ReviewDraft[]): Promise<void>;
}

export class DraftQueue {
  private storage: DraftQueueStorage;
  private drafts: ReviewDraft[] = [];
  private loaded = false;
  private loading: Promise<ReviewDraft[]> | null = null;
  private readonly listeners = new Set<(drafts: ReviewDraft[]) => void>();
  private saving: Promise<void> = Promise.resolve();

  constructor(storage: DraftQueueStorage) {
    this.storage = storage;
  }

  /**
   * Binds the queue to a user's storage (sign-in). In-memory drafts of a previous user are
   * dropped first so they can never leak across accounts on a shared device.
   */
  async attach(storage: DraftQueueStorage): Promise<ReviewDraft[]> {
    this.storage = storage;
    this.drafts = [];
    this.loaded = false;
    this.loading = null;
    this.emit();
    return this.ensureLoaded();
  }

  /** Drops the in-memory queue (sign-out); it is reloaded from storage on the next sign-in. */
  detach(): void {
    this.drafts = [];
    this.loaded = false;
    this.loading = null;
    this.emit();
  }

  async ensureLoaded(): Promise<ReviewDraft[]> {
    if (this.loaded) return this.drafts;
    if (this.loading !== null) return this.loading;
    this.loading = (async () => {
      try {
        const stored = await this.storage.load();
        // Keep anything enqueued while loading was in flight after the stored queue.
        const merged = [...stored];
        for (const d of this.drafts) {
          if (!merged.some((m) => m.kind === d.kind && m.id === d.id)) merged.push(d);
        }
        this.drafts = merged;
      } finally {
        this.loaded = true;
        this.loading = null;
      }
      return this.drafts;
    })();
    return this.loading;
  }

  list(): ReviewDraft[] {
    return this.drafts.slice();
  }

  forShot(projectId: string, shotId: string): ReviewDraft[] {
    return draftsForShot(this.drafts, projectId, shotId);
  }

  subscribe(listener: (drafts: ReviewDraft[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    const snapshot = this.drafts.slice();
    for (const listener of this.listeners) listener(snapshot);
  }

  private persist(): Promise<void> {
    const payload = this.drafts.slice();
    this.saving = this.saving.then(() => this.storage.save(payload)).catch(() => undefined);
    return this.saving;
  }

  async enqueue(draft: ReviewDraft): Promise<ReviewDraft[]> {
    this.drafts = upsertDraft(this.drafts, draft);
    this.emit();
    await this.persist();
    return this.drafts;
  }

  async discard(kind: ReviewDraft['kind'], id: string): Promise<ReviewDraft[]> {
    this.drafts = removeDraft(this.drafts, kind, id);
    this.emit();
    await this.persist();
    return this.drafts;
  }

  async clear(): Promise<void> {
    this.drafts = [];
    this.loaded = true;
    this.emit();
    await this.persist();
  }

  /** Re-pins a conflicted draft to the fresh state after the reviewer confirmed it. */
  async reconfirm(kind: ReviewDraft['kind'], id: string, fresh: { latestCandidateVersion: number; adoptionId: string | null }): Promise<ReviewDraft | null> {
    const found = this.drafts.find((d) => d.kind === kind && d.id === id);
    if (found === undefined) return null;
    const repinned = repinDraft(found, fresh);
    this.drafts = upsertDraft(this.drafts, repinned);
    this.emit();
    await this.persist();
    return repinned;
  }

  /** Retries a failed draft by moving it back to pending (same idempotency key). */
  async retry(kind: ReviewDraft['kind'], id: string): Promise<ReviewDraft | null> {
    const found = this.drafts.find((d) => d.kind === kind && d.id === id);
    if (found === undefined) return null;
    const next: ReviewDraft = { ...found, status: 'pending', conflict: null, lastError: null };
    this.drafts = upsertDraft(this.drafts, next);
    this.emit();
    await this.persist();
    return next;
  }

  encode(): string {
    return encodeDrafts(this.drafts);
  }

  /** Accepts an encoded queue (e.g. restored by the caller before the first ensureLoaded). */
  hydrate(raw: string | null): void {
    this.drafts = decodeDrafts(raw);
    this.loaded = true;
    this.emit();
  }

  /**
   * Submits every pending draft (optionally one project) against the fresh state. Never throws
   * for per-draft failures: they end up as conflict/failed/pending in the returned summary.
   */
  async sync(api: DraftSyncApiPort, options: { projectId?: string } = {}): Promise<DraftSyncSummary> {
    await this.ensureLoaded();
    const summary = await syncDrafts(this.drafts, api, options);
    this.drafts = summary.drafts;
    this.emit();
    await this.persist();
    return summary;
  }
}
