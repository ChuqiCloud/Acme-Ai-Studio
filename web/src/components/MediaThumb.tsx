import { useEffect, useState, type JSX } from 'react';
import { api } from '../lib/api';
import { base64ToBytes, bytesToBase64 } from '../lib/bytes';
import { cacheGet, cachePut, desktopAvailable } from '../lib/desktop';
import { mediaCache } from '../lib/mediaCache';

/** Largest image the desktop disk cache accepts from the preview path (bigger files stay memory-only). */
const DESKTOP_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** Shared preview loader: disk cache (desktop) → authenticated fetch → cache write. */
export async function loadPreviewBlob(projectId: string, fileId: string): Promise<Blob> {
  const key = projectId + ':' + fileId;
  // In the desktop shell the bounded on-disk cache (Rust) sits in front of the network: a hit
  // survives restarts and a corrupted entry is dropped by the bridge's checksum verification.
  if (desktopAvailable()) {
    try {
      const cached = await cacheGet(key, null);
      if (cached !== null) return new Blob([base64ToBytes(cached)]);
    } catch {
      // Cache is best-effort: a bridge or disk error falls back to the authenticated fetch.
    }
  }
  const blob = await api.fileBlob(projectId, fileId);
  if (desktopAvailable() && blob.size <= DESKTOP_CACHE_MAX_BYTES) {
    try {
      await cachePut(key, bytesToBase64(new Uint8Array(await blob.arrayBuffer())));
    } catch {
      // Best-effort write; the memory cache still holds the blob for this session.
    }
  }
  return blob;
}

/**
 * Authenticated media preview (task P4-01). Files are fetched with the bearer token through the
 * bounded LRU cache, so remounting or showing the same picture twice never re-downloads it.
 */
export function useMediaUrl(projectId: string, fileId: string | null): { url: string | null; failed: boolean } {
  const [state, setState] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  useEffect(() => {
    if (fileId === null) {
      setState({ url: null, failed: false });
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    setState({ url: null, failed: false });
    mediaCache.load(projectId + ':' + fileId, () => loadPreviewBlob(projectId, fileId))
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ url: objectUrl, failed: false });
      })
      .catch(() => {
        if (!alive) return;
        setState({ url: null, failed: true });
      });
    return () => {
      alive = false;
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [projectId, fileId]);
  return state;
}

export function MediaThumb({ projectId, fileId, alt }: { projectId: string; fileId: string | null; alt: string }): JSX.Element {
  const media = useMediaUrl(projectId, fileId);
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [fileId]);
  if (fileId === null) return <span className="thumbbox muted">{alt}：无预览</span>;
  if (media.failed) return <span className="thumbbox muted">{alt}：读取失败</span>;
  if (broken) return <span className="thumbbox muted">{alt}：无法解码</span>;
  if (media.url === null) return <span className="thumbbox muted">正在载入 {alt} …</span>;
  return <img className="thumbimg" src={media.url} alt={alt} onError={() => setBroken(true)} />;
}
