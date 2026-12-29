import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, getApiBaseUrl, resolveApiUrl, setApiBaseUrl } from '../lib/api';
import {
  cacheClear, cacheStats, desktopAvailable, desktopErrorText, grantsSnapshot,
  instanceGet, instanceSet, listGrantedDirectory, pickGrantDirectory, pickGrantFile, planGrantedUpload,
  readGrantedFile, readGrantedUploadPart, revokeGrant, writeGrantedFile,
  type DesktopCacheStats, type DesktopImportedFile, type DesktopListing, type DesktopUploadPlan, type DesktopExportedFile,
} from '../lib/desktop';
import { bytesToBase64, formatBytes } from '../lib/bytes';
import { UploadCancelledError, runResumableUpload, type UploadProgress } from '../lib/uploadDriver';
import { baseName, contentTypeForName } from '../lib/uploadPlan';
import { mediaCache } from '../lib/mediaCache';
import { useStudio } from '../state/store';

/**
 * P4-02 desktop panel: instance address, native directory/file grants, resumable large-file
 * upload driven by the Rust bridge, editing handoff export from render outputs, and the bounded
 * local disk cache. Only mounted when `desktopAvailable()` is true (the Tauri shell); the normal
 * browser build never renders this panel.
 */

function errorLine(error: unknown): string {
  if (error instanceof UploadCancelledError) return error.message;
  if (error instanceof ApiError) return error.message + (error.requestId.length > 0 ? '（请求 ' + error.requestId.slice(0, 8) + '）' : '');
  return desktopErrorText(error);
}

export function DesktopPanel({ projectId }: { projectId: string }): JSX.Element {
  const setNotice = useStudio((state) => state.setNotice);
  const notice = useStudio((state) => state.notice);

  // ---- instance address ----
  const [instance, setInstance] = useState<string>(() => getApiBaseUrl());
  const [instanceMsg, setInstanceMsg] = useState<string | null>(null);
  const [instanceError, setInstanceError] = useState<string | null>(null);
  const [instanceBusy, setInstanceBusy] = useState(false);

  async function testInstance(): Promise<void> {
    setInstanceBusy(true);
    setInstanceError(null);
    setInstanceMsg(null);
    const base = instance.trim().replace(/\/+$/, '');
    try {
      if (base.length > 0) {
        const saved = await instanceSet(base);
        setApiBaseUrl(saved);
        setInstance(saved);
      }
      const response = await fetch(base + '/health/live');
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const body = await response.json() as { status?: string };
      setInstanceMsg('连接成功：' + (body.status ?? 'ok'));
    } catch (error) {
      setInstanceError('无法连接实例：' + (error instanceof Error ? error.message : String(error)));
    } finally {
      setInstanceBusy(false);
    }
  }

  // ---- grants ----
  const [dirs, setDirs] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [grantBusy, setGrantBusy] = useState(false);
  const [listing, setListing] = useState<DesktopListing | null>(null);

  const refreshGrants = useCallback(async (): Promise<void> => {
    try {
      const snapshot = await grantsSnapshot();
      setDirs(snapshot.directories);
      setFiles(snapshot.files);
    } catch (error) {
      setGrantError(errorLine(error));
    }
  }, []);

  useEffect(() => {
    void refreshGrants();
  }, [refreshGrants]);

  async function chooseDirectory(): Promise<void> {
    setGrantBusy(true);
    setGrantError(null);
    try {
      const picked = await pickGrantDirectory();
      await refreshGrants();
      if (picked !== null) setGrantError(null);
    } catch (error) {
      setGrantError(errorLine(error));
    } finally {
      setGrantBusy(false);
    }
  }

  async function chooseFile(): Promise<void> {
    setGrantBusy(true);
    setGrantError(null);
    try {
      const picked = await pickGrantFile();
      await refreshGrants();
      if (picked !== null) {
        setUploadPath(picked);
        setPlan(null);
        setImported(null);
        setPlanError(null);
      }
    } catch (error) {
      setGrantError(errorLine(error));
    } finally {
      setGrantBusy(false);
    }
  }

  async function revoke(path: string): Promise<void> {
    setGrantError(null);
    try {
      await revokeGrant(path);
      await refreshGrants();
      if (uploadPath === path) { setUploadPath(''); setPlan(null); }
      if (listing?.path === path) setListing(null);
    } catch (error) {
      setGrantError(errorLine(error));
    }
  }

  async function browse(path: string): Promise<void> {
    setGrantError(null);
    try {
      const result = await listGrantedDirectory(path);
      setListing(result);
    } catch (error) {
      setListing(null);
      setGrantError(errorLine(error));
    }
  }

  // ---- resumable upload ----
  const [uploadPath, setUploadPath] = useState('');
  const [plan, setPlan] = useState<DesktopUploadPlan | null>(null);
  const [imported, setImported] = useState<DesktopImportedFile | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadResult, setUploadResult] = useState<{ fileId: string; mediaObjectId: string; checksum: string; byteSize: number; replayed: boolean } | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => { controllerRef.current?.abort(); }, []);

  async function makePlan(): Promise<void> {
    if (uploadPath === '') return;
    setPlanBusy(true);
    setPlanError(null);
    setImported(null);
    setUploadResult(null);
    setUploadError(null);
    setProgress(null);
    try {
      // Import metadata first: verifies the granted file is inside the grant and detects a
      // dropped project package (zip magic) before any bytes leave the machine.
      setImported(await readGrantedFile(uploadPath));
      const next = await planGrantedUpload(uploadPath);
      setPlan(next);
    } catch (error) {
      setPlan(null);
      setPlanError(errorLine(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function upload(): Promise<void> {
    if (plan === null || uploading) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setUploading(true);
    setUploadError(null);
    setUploadResult(null);
    setProgress(null);
    try {
      const sourcePath = uploadPath;
      const result = await runResumableUpload({
        projectId,
        api,
        signal: controller.signal,
        source: {
          name: plan.name,
          byteSize: plan.byte_size,
          chunkSize: plan.chunk_size,
          totalChunks: plan.total_chunks,
          checksum: plan.checksum,
          contentType: contentTypeForName(plan.name),
          readPart: async (partNo) => {
            const part = await readGrantedUploadPart(sourcePath, partNo, plan.chunk_size, plan.total_chunks);
            return { content_base64: part.content_base64, checksum: part.checksum };
          },
        },
        onProgress: (next) => setProgress(next),
      });
      setUploadResult({ fileId: result.fileId, mediaObjectId: result.mediaObjectId, checksum: result.checksum, byteSize: result.byteSize, replayed: result.replayed });
      setNotice('「' + plan.name + '」已上传完成，文件 ID ' + result.fileId.slice(0, 8));
    } catch (error) {
      setUploadError(errorLine(error));
    } finally {
      controllerRef.current = null;
      setUploading(false);
    }
  }

  function cancelUpload(): void {
    controllerRef.current?.abort();
  }

  // ---- editing handoff export ----
  const renders = useQuery({ queryKey: ['renders', projectId], queryFn: async () => api.renders(projectId) });
  const [renderId, setRenderId] = useState('');
  const renderDetail = useQuery({
    queryKey: ['render', projectId, renderId],
    queryFn: async () => api.render(projectId, renderId),
    enabled: renderId !== '',
  });
  const [outputId, setOutputId] = useState('');
  const [exportDir, setExportDir] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exported, setExported] = useState<DesktopExportedFile | null>(null);

  const outputs = renderDetail.data?.outputs ?? [];
  const selectedOutput = outputs.find((item) => item.id === outputId) ?? outputs[0] ?? null;

  useEffect(() => {
    if (exportDir === '' && dirs.length > 0) setExportDir(dirs[0]!);
  }, [dirs, exportDir]);

  async function exportOutput(): Promise<void> {
    if (selectedOutput === null || exportDir === '') return;
    setExporting(true);
    setExportError(null);
    setExported(null);
    try {
      const blob = await api.renderOutputBlob(projectId, selectedOutput.renderId, selectedOutput.id);
      const base64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
      const written = await writeGrantedFile(exportDir, selectedOutput.name, base64, selectedOutput.checksum, overwrite);
      setExported(written);
      setNotice('已导出「' + selectedOutput.name + '」到本地，校验值一致');
    } catch (error) {
      setExportError(errorLine(error));
    } finally {
      setExporting(false);
    }
  }

  // ---- disk cache ----
  const [stats, setStats] = useState<DesktopCacheStats | null>(null);
  const [cacheError, setCacheError] = useState<string | null>(null);

  const refreshCache = useCallback(async (): Promise<void> => {
    try {
      setStats(await cacheStats());
      setCacheError(null);
    } catch (error) {
      setCacheError(errorLine(error));
    }
  }, []);

  useEffect(() => {
    void refreshCache();
  }, [refreshCache]);

  async function clearCache(): Promise<void> {
    try {
      await cacheClear();
      mediaCache.clear();
      await refreshCache();
    } catch (error) {
      setCacheError(errorLine(error));
    }
  }

  // The desktop bridge keeps the API base in Rust; read it once on mount in case an earlier
  // screen changed it while this panel was unmounted.
  useEffect(() => {
    void instanceGet().then((value) => setInstance(value)).catch(() => undefined);
  }, []);

  // A successful upload invalidates project file lists in other panels.
  const uploadReady = plan !== null && !uploading;

  if (!desktopAvailable()) {
    return <div className="desktoppanel"><p className="empty">当前不在桌面客户端内，桌面桥不可用。</p></div>;
  }

  return (
    <div className="desktoppanel">
      <header className="schead">
        <div>
          <h2>桌面客户端 <small>实例地址 · 目录授权 · 断点续传 · 剪辑交接 · 本地缓存</small></h2>
          <p className="hint">桌面版只读写经原生选择器授权的目录与单个文件；大文件分块读取，不整文件载入窗口。</p>
        </div>
      </header>
      {notice === null ? null : (
        <p className="notice" role="status">
          {notice}
          <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
        </p>
      )}

      <section className="deskcard" aria-label="实例地址">
        <header className="problockhead"><b>实例地址</b><small>当前：{resolveApiUrl('/') === '/' ? '未设置' : getApiBaseUrl()}</small></header>
        <div className="deskrow">
          <label className="deskfield grown">
            <span>服务端基址</span>
            <input value={instance} onChange={(e) => setInstance(e.target.value)} placeholder="例如 http://127.0.0.1:8787" aria-label="实例地址" />
          </label>
          <button type="button" className="solid" disabled={instanceBusy} onClick={() => void testInstance()}>{instanceBusy ? '正在测试…' : '保存并测试连接'}</button>
        </div>
        <p className="hint">桌面窗口从自身源加载，跨源访问私有实例；服务端只对桌面源回显跨域许可，普通网页仍走同源。</p>
        {instanceError === null ? null : <p className="error-inline" role="alert">{instanceError}</p>}
        {instanceMsg === null ? null : <p className="hint ok" role="status">{instanceMsg}</p>}
      </section>

      <section className="deskcard" aria-label="目录与文件授权">
        <header className="problockhead"><b>目录与文件授权</b><small>{dirs.length} 个目录 · {files.length} 个文件</small></header>
        <div className="deskrow">
          <button type="button" className="solid" disabled={grantBusy} onClick={() => void chooseDirectory()}>选择授权目录</button>
          <button type="button" className="flat" disabled={grantBusy} onClick={() => void chooseFile()}>选择授权文件</button>
          <button type="button" className="flat" disabled={grantBusy} onClick={() => void refreshGrants()}>刷新</button>
        </div>
        <p className="hint">授权只能由系统选择器产生；授权单个文件只读，不会放开它所在的整个目录。</p>
        {grantError === null ? null : <p className="error-inline" role="alert">{grantError}</p>}
        <ul className="deskgrats">
          {dirs.map((dir) => (
            <li key={dir}>
              <span className="deskpath"><b>目录</b> {dir}</span>
              <span className="deskacts">
                <button type="button" className="flat" onClick={() => void browse(dir)}>浏览</button>
                <button type="button" className="flat" onClick={() => void revoke(dir)}>撤销</button>
              </span>
            </li>
          ))}
          {files.map((file) => (
            <li key={file}>
              <span className="deskpath"><b>文件</b> {file}</span>
              <span className="deskacts">
                <button type="button" className="flat" onClick={() => void revoke(file)}>撤销</button>
              </span>
            </li>
          ))}
          {dirs.length === 0 && files.length === 0 ? <li className="muted small">还没有授权任何目录或文件。</li> : null}
        </ul>
        {listing === null ? null : (
          <div className="desklisting" aria-label="目录内容">
            <header className="problockhead"><b>目录内容</b><small>{listing.path}</small></header>
            <ul className="deskfiles">
              {listing.entries.slice(0, 40).map((entry) => (
                <li key={entry.name}>
                  <span>{entry.is_dir ? '📁' : '📄'} {entry.name}</span>
                  <small>{entry.is_dir ? '目录' : formatBytes(entry.byte_size)}</small>
                </li>
              ))}
              {listing.entries.length === 0 ? <li className="muted small">空目录</li> : null}
            </ul>
            {listing.entries.length > 40 ? <p className="hint">仅显示前 40 项，共 {listing.entries.length} 项。</p> : null}
          </div>
        )}
      </section>

      <section className="deskcard" aria-label="断点续传上传">
        <header className="problockhead"><b>断点续传上传 / 交接导入</b><small>{uploading ? '上传中' : uploadReady ? '已就绪' : '选择已授权文件'}</small></header>
        <div className="deskrow">
          <label className="deskfield grown">
            <span>已授权文件</span>
            <select value={uploadPath} onChange={(e) => { setUploadPath(e.target.value); setPlan(null); setImported(null); setPlanError(null); setUploadResult(null); }} aria-label="选择已授权文件">
              <option value="">选择要上传的文件…</option>
              {files.map((file) => <option key={file} value={file}>{baseName(file)} — {file}</option>)}
            </select>
          </label>
          <button type="button" className="flat" disabled={uploadPath === '' || planBusy || uploading} onClick={() => void makePlan()}>{planBusy ? '读取中…' : '生成上传计划'}</button>
        </div>
        {files.length === 0 ? <p className="hint">先点上方“选择授权文件”选中一个本地文件。</p> : null}
        {planError === null ? null : <p className="error-inline" role="alert">{planError}</p>}
        {imported === null ? null : (
          <p className="hint" role="status">
            交接文件：{imported.name} · {formatBytes(imported.byte_size)} · SHA-256 {imported.checksum.slice(0, 16)}…
            {imported.looks_like_zip ? ' · 检测到工程包（zip）' : ''}
          </p>
        )}
        {plan === null ? null : (
          <div className="deskplan" aria-label="上传计划">
            <dl>
              <div><dt>文件</dt><dd>{plan.name}</dd></div>
              <div><dt>大小</dt><dd>{formatBytes(plan.byte_size)}（{plan.byte_size} 字节）</dd></div>
              <div><dt>分块</dt><dd>{formatBytes(plan.chunk_size)} × {plan.total_chunks} 块</dd></div>
              <div><dt>SHA-256</dt><dd className="checksum">{plan.checksum}</dd></div>
            </dl>
            <div className="deskrow">
              <button type="button" className="solid" disabled={uploading} onClick={() => void upload()}>{uploading ? '正在上传…' : progress === null ? '开始上传' : '继续上传'}</button>
              {uploading ? <button type="button" className="flat" onClick={cancelUpload}>取消（保留进度）</button> : null}
            </div>
          </div>
        )}
        {progress === null ? null : (
          <div className="progress" aria-label="上传进度">
            <div className="bar"><span style={{ width: progress.percent + '%' }} /></div>
            <p className="hint" role="status">
              {progress.phase === 'done' ? '已完成' : progress.phase === 'completing' ? '正在合并并校验…' : progress.resumed ? '已续传' : '上传中'}
              {' · '}第 {progress.uploadedParts.length}/{progress.totalChunks} 块 · {formatBytes(progress.receivedBytes)} / {formatBytes(progress.totalBytes)}（{progress.percent}%）
              {progress.uploadId !== null ? ' · 会话 ' + progress.uploadId.slice(0, 8) : ''}
            </p>
          </div>
        )}
        {uploadError === null ? null : <p className="error-inline" role="alert">{uploadError}</p>}
        {uploadResult === null ? null : (
          <p className="hint ok" role="status">上传完成：文件 ID {uploadResult.fileId} · 校验 {uploadResult.checksum.slice(0, 16)}… · {formatBytes(uploadResult.byteSize)}{uploadResult.replayed ? '（幂等重放）' : ''}</p>
        )}
      </section>

      <section className="deskcard" aria-label="剪辑交接导出">
        <header className="problockhead"><b>剪辑交接 · 导出渲染产物</b><small>写到已授权目录并回读校验</small></header>
        <div className="deskrow">
          <label className="deskfield">
            <span>渲染记录</span>
            <select value={renderId} onChange={(e) => { setRenderId(e.target.value); setOutputId(''); }} aria-label="选择渲染记录">
              <option value="">选择一次已完成的渲染…</option>
              {(renders.data?.renders ?? []).filter((item) => item.status === 'succeeded').map((item) => (
                <option key={item.id} value={item.id}>R{item.cutRevisionNo} · {item.format === 'mp4' ? 'MP4' : '工程包'} · {item.width}×{item.height}</option>
              ))}
            </select>
          </label>
          <label className="deskfield">
            <span>产物</span>
            <select value={selectedOutput?.id ?? ''} onChange={(e) => setOutputId(e.target.value)} aria-label="选择产物" disabled={outputs.length === 0}>
              {outputs.length === 0 ? <option value="">先选择渲染记录</option> : null}
              {outputs.map((item) => <option key={item.id} value={item.id}>{item.name}（{formatBytes(item.byteSize)}）</option>)}
            </select>
          </label>
        </div>
        <div className="deskrow">
          <label className="deskfield grown">
            <span>导出目录</span>
            <select value={exportDir} onChange={(e) => setExportDir(e.target.value)} aria-label="选择导出目录">
              <option value="">选择已授权目录…</option>
              {dirs.map((dir) => <option key={dir} value={dir}>{dir}</option>)}
            </select>
          </label>
          <label className="deskcheck"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />允许覆盖同名文件</label>
          <button type="button" className="solid" disabled={exporting || selectedOutput === null || exportDir === ''} onClick={() => void exportOutput()}>{exporting ? '正在导出…' : '导出到本地'}</button>
        </div>
        {dirs.length === 0 ? <p className="hint">先在上方“选择授权目录”添加一个导出目录。</p> : null}
        {exportError === null ? null : <p className="error-inline" role="alert">{exportError}</p>}
        {exported === null ? null : (
          <p className="hint ok" role="status">已写入 {exported.path} · {formatBytes(exported.byte_size)} · 校验 {exported.checksum.slice(0, 16)}…</p>
        )}
      </section>

      <section className="deskcard" aria-label="本地缓存">
        <header className="problockhead"><b>本地磁盘缓存</b><small>{stats === null ? '—' : formatBytes(stats.bytes) + ' / ' + formatBytes(stats.max_bytes)}</small></header>
        {stats === null ? null : (
          <dl className="deskcache">
            <div><dt>条目</dt><dd>{stats.entries} / {stats.max_entries}</dd></div>
            <div><dt>占用</dt><dd>{formatBytes(stats.bytes)} / {formatBytes(stats.max_bytes)}</dd></div>
            <div><dt>命中</dt><dd>{stats.hits}</dd></div>
            <div><dt>未命中</dt><dd>{stats.misses}</dd></div>
            <div><dt>淘汰</dt><dd>{stats.evictions}</dd></div>
          </dl>
        )}
        <div className="deskrow">
          <button type="button" className="flat" onClick={() => void refreshCache()}>刷新统计</button>
          <button type="button" className="flat" onClick={() => void clearCache()}>清空缓存</button>
        </div>
        <p className="hint">图片预览经桌面桥落盘缓存（有界，超出条目或容量时淘汰最久未用的条目），校验不符会自动丢弃。</p>
        {cacheError === null ? null : <p className="error-inline" role="alert">{cacheError}</p>}
      </section>
    </div>
  );
}
