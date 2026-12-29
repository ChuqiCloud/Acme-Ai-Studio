/**
 * Bounded media blob cache (task P4-01 "媒体请求有预算").
 *
 * Preview images are fetched with the bearer token, so they cannot go through <img src> directly.
 * This cache keeps a small LRU of recently loaded blobs (by entry count and total bytes) and
 * deduplicates concurrent requests for the same file, so a shot list with many candidates does
 * not re-download the same picture on every render or remount. Fetch stays outside the class so
 * the arithmetic can be tested without a network.
 */

export interface MediaEntry {
  blob: Blob;
  bytes: number;
  lastUsed: number;
}

export interface MediaCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  now?: () => number;
}

export const MEDIA_CACHE_MAX_ENTRIES = 24;
export const MEDIA_CACHE_MAX_BYTES = 24 * 1024 * 1024;

export class MediaCache {
  private readonly entries = new Map<string, MediaEntry>();
  private readonly inflight = new Map<string, Promise<Blob>>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: MediaCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? MEDIA_CACHE_MAX_ENTRIES);
    this.maxBytes = Math.max(1, options.maxBytes ?? MEDIA_CACHE_MAX_BYTES);
    this.now = options.now ?? (() => Date.now());
  }

  get count(): number { return this.entries.size; }
  get bytes(): number { return this.totalBytes; }
  get stats(): { count: number; bytes: number; hits: number; misses: number; evictions: number } {
    return { count: this.entries.size, bytes: this.totalBytes, hits: this.hits, misses: this.misses, evictions: this.evictions };
  }

  get(key: string): Blob | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    entry.lastUsed = this.now();
    // Re-insert to keep Map order equal to LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.blob;
  }

  peek(key: string): Blob | null {
    return this.entries.get(key)?.blob ?? null;
  }

  set(key: string, blob: Blob): void {
    const bytes = typeof blob.size === 'number' ? blob.size : 0;
    if (bytes > this.maxBytes) return;
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.totalBytes -= previous.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { blob, bytes, lastUsed: this.now() });
    this.totalBytes += bytes;
    this.evict();
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const entry = this.entries.get(oldest);
      this.entries.delete(oldest);
      this.totalBytes -= entry?.bytes ?? 0;
      this.evictions += 1;
    }
  }

  /** Cached blob, a shared in-flight load, or one new fetch. Concurrent callers share one request. */
  async load(key: string, fetcher: () => Promise<Blob>): Promise<Blob> {
    const cached = this.get(key);
    if (cached !== null) return cached;
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;
    this.misses += 1;
    const request = fetcher()
      .then((blob) => {
        this.set(key, blob);
        return blob;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, request);
    return request;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

/** One cache per browser session; keyed 'projectId:fileId'. */
export const mediaCache = new MediaCache();
