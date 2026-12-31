import { useEffect, useState, type JSX } from 'react';
import { api } from '../lib/api';

/**
 * Loads an authenticated private project file as an object URL and revokes it on unmount.
 * File bytes never need a public URL; the bearer token is applied by api.fileBlob.
 */
export function useBlobUrl(projectId: string | undefined, fileId: string | null | undefined): { url: string | null; failed: boolean } {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setUrl(null);
    setFailed(false);
    if (!projectId || !fileId) return undefined;
    let alive = true;
    let objUrl: string | null = null;
    api.fileBlob(projectId, fileId)
      .then((blob) => {
        if (!alive) return;
        objUrl = URL.createObjectURL(blob);
        setUrl(objUrl);
      })
      .catch(() => { if (alive) setFailed(true); });
    return () => {
      alive = false;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [projectId, fileId]);
  return { url, failed };
}

export function MediaView({ projectId, fileId, kind, className, alt, posterFileId }: {
  projectId: string | undefined;
  fileId: string | null | undefined;
  kind: 'image' | 'video';
  className?: string;
  alt?: string;
  posterFileId?: string | null;
}): JSX.Element {
  const { url, failed } = useBlobUrl(projectId, fileId);
  const { url: posterUrl } = useBlobUrl(projectId, kind === 'video' ? posterFileId ?? null : null);
  if (!projectId || !fileId) return <div className={'md-media-placeholder' + (className ? ' ' + className : '')}>暂无媒体</div>;
  if (failed) return <div className={'md-media-placeholder' + (className ? ' ' + className : '')}>媒体加载失败</div>;
  if (!url) return <div className={'md-media-placeholder' + (className ? ' ' + className : '')}>正在加载…</div>;
  if (kind === 'video') {
    return <video className={className ? className : 'md-media-video'} src={url} {...(posterUrl ? { poster: posterUrl } : {})} controls playsInline preload="metadata" />;
  }
  return <img className={className ? className : 'md-media-img'} src={url} alt={alt ?? '生成图片'} loading="lazy" />;
}

export function useBlobUrls(projectId: string | undefined, items: Array<{ key: string; fileId: string | null }>): Record<string, string> {
  const [map, setMap] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!projectId) return undefined;
    let alive = true;
    const created: string[] = [];
    (async () => {
      const next: Record<string, string> = {};
      for (const it of items) {
        if (!it.fileId) continue;
        try {
          const blob = await api.fileBlob(projectId, it.fileId);
          if (!alive) return;
          const u = URL.createObjectURL(blob);
          created.push(u);
          next[it.key] = u;
        } catch { /* ignore single media failure */ }
      }
      if (alive) setMap(next);
    })();
    return () => {
      alive = false;
      for (const u of created) URL.revokeObjectURL(u);
    };
  }, [projectId, items.map((i) => i.key + ':' + (i.fileId ?? '')).join('|')]);
  return map;
}
