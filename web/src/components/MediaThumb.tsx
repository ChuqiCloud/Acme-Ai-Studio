import { useEffect, useState, type JSX } from 'react';
import { api } from '../lib/api';
import { mediaCache } from '../lib/mediaCache';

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
    mediaCache.load(projectId + ':' + fileId, () => api.fileBlob(projectId, fileId))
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
