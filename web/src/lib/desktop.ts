/**
 * P4-02 Tauri desktop bridge (web side).
 *
 * The desktop shell runs the built bundle inside a Tauri WebView and exposes our Rust commands at
 * `window.__TAURI_INTERNALS__.invoke`. In a normal browser nothing here activates: every helper
 * reports `desktopAvailable() === false` and the existing same-origin web flows keep working.
 *
 * Trust boundary: the WebView never passes a raw path to be authorized. Folder and file grants
 * are created by Rust commands that open the native OS picker themselves (`pick_grant_directory`
 * / `pick_grant_file`); everything else only accepts paths that came back from those pickers.
 */
export interface DesktopGrantEntry {
  name: string;
  is_dir: boolean;
  byte_size: number;
}

/** Mirrors the Rust `UploadPlanResponse` (snake_case fields cross the IPC boundary verbatim). */
export interface DesktopUploadPlan {
  name: string;
  byte_size: number;
  chunk_size: number;
  total_chunks: number;
  checksum: string;
}

/** Mirrors `UploadPartResponse`. */
export interface DesktopUploadPart {
  part_no: number;
  byte_size: number;
  checksum: string;
  content_base64: string;
}

export interface DesktopExportedFile {
  path: string;
  byte_size: number;
  checksum: string;
}

export interface DesktopImportedFile {
  name: string;
  byte_size: number;
  checksum: string;
  looks_like_zip: boolean;
}

export interface DesktopCacheStats {
  entries: number;
  bytes: number;
  max_entries: number;
  max_bytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface DesktopGrants {
  directories: string[];
  files: string[];
}

export interface DesktopListing {
  path: string;
  entries: DesktopGrantEntry[];
}

/** P4-05: desktop shell version and update target reported by the Rust command `app_version`. */
export interface DesktopAppVersion {
  version: string;
  target: string;
  platform: string;
  release_tag?: string | null;
}

/** Mirrors `VerifiedUpdate` from `acme_desktop_core::update` (snake_case fields cross IPC verbatim). */
export interface DesktopUpdateVerification {
  current_version: string;
  target: string;
  version: string;
  notes: string;
  pub_date: string | null;
  update_available: boolean;
  url: string;
  sha256: string;
  size: number;
}

export interface DesktopVerifiedArtifact {
  sha256: string;
  size: number;
}

/** Stable error thrown by bridge commands and by the upload driver. */
export class DesktopBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DesktopBridgeError';
    this.code = code;
  }
}

interface TauriInternals {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

function bridge(): TauriInternals | null {
  const internals = (globalThis as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  if (internals === undefined || internals === null || typeof internals.invoke !== 'function') return null;
  return internals;
}

export function desktopAvailable(): boolean {
  return bridge() !== null;
}

/**
 * Maps Rust CommandError payloads to DesktopBridgeError. Tauri rejects `invoke` with whatever the
 * command returned as Err: our commands serialize `{ code, message }`; a panic or permission
 * refusal arrives as a plain string, which becomes DESKTOP_ERROR so callers still get a message.
 */
function toBridgeError(cause: unknown): unknown {
  if (cause instanceof DesktopBridgeError) return cause;
  if (typeof cause === 'object' && cause !== null) {
    const shaped = cause as { code?: unknown; message?: unknown };
    if (typeof shaped.code === 'string') {
      return new DesktopBridgeError(shaped.code, typeof shaped.message === 'string' && shaped.message.length > 0 ? shaped.message : shaped.code);
    }
  }
  if (typeof cause === 'string' && cause.length > 0) return new DesktopBridgeError('DESKTOP_ERROR', cause);
  return new DesktopBridgeError('DESKTOP_ERROR', cause instanceof Error ? cause.message : String(cause));
}

async function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const active = bridge();
  if (active === null) throw new DesktopBridgeError('DESKTOP_UNAVAILABLE', '当前不在桌面客户端内');
  try {
    return await active.invoke<T>(command, args);
  } catch (cause) {
    throw toBridgeError(cause);
  }
}

/** Human message for a bridge error code (shown next to the action that failed). */
export function desktopErrorText(error: unknown): string {
  if (error instanceof DesktopBridgeError) {
    switch (error.code) {
      case 'DESKTOP_UNAVAILABLE': return '当前不在桌面客户端内，目录授权只在桌面版可用。';
      case 'NOT_GRANTED': return '还没有授权这个目录或文件，请先用“选择目录 / 选择文件”授权。';
      case 'ESCAPES_GRANT': return '路径不在已授权的目录或文件里，已拒绝访问。';
      case 'SYMLINK_REFUSED': return '目标是符号链接，出于安全考虑拒绝读写。';
      case 'NOT_A_DIRECTORY': return '所选路径不是目录。';
      case 'ALREADY_EXISTS': return '目标位置已有同名文件，勾选“覆盖”后才会替换。';
      case 'INVALID_NAME': return '文件名不合法（不能包含路径分隔符或 ..）。';
      case 'TOO_LARGE': return '文件超过大小上限（上传 512 MB，导入 64 MB）。';
      case 'INVALID_URL': return '实例地址需以 http:// 或 https:// 开头，且不能带查询参数。';
      case 'CHECKSUM_MISMATCH': return '校验值不一致，文件可能已损坏或被改动，已中止。';
      case 'WRITE_VERIFICATION_FAILED': return '写入后回读的校验值不一致，导出结果不可信。';
      case 'INVALID_BASE64': return '内容不是有效的 base64。';
      case 'CANCELLED': return '已取消。';
      case 'UPDATE_KEY_MISSING': return '桌面端构建时未固定更新公钥（ACME_UPDATE_PUBLIC_KEY），无法验证更新清单。';
      case 'UPDATE_KEY_INVALID': return '更新公钥格式无效。';
      case 'UPDATE_KEY_MISMATCH': return '更新清单签名来自其他密钥，已拒绝。';
      case 'UPDATE_SIGNATURE_INVALID': return '更新清单签名无效，文件可能已被篡改。';
      case 'UPDATE_MANIFEST_INVALID': return '更新清单格式无效。';
      case 'UPDATE_MANIFEST_TOO_LARGE': return '更新清单文件过大。';
      case 'UPDATE_VERSION_INVALID': return '更新清单里的版本号无效。';
      case 'UPDATE_PLATFORM_UNSUPPORTED': return '更新清单没有适用于当前平台的安装包。';
      case 'UPDATE_ARTIFACT_INVALID': return '安装包声明的大小或校验值无效。';
      case 'UPDATE_ARTIFACT_TOO_LARGE': return '安装包超过允许的大小上限。';
      case 'UPDATE_ARTIFACT_SIZE_MISMATCH': return '安装包大小与已签名清单不一致，已拒绝。';
      case 'UPDATE_ARTIFACT_HASH_MISMATCH': return '安装包 SHA-256 与已签名清单不一致，已拒绝。';
      case 'UPDATE_IO': return '无法读取安装包文件。';
      default: return error.message;
    }
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

// ---- instance base URL (desktop WebView talks cross-origin to the private API) ----

export function instanceGet(): Promise<string> {
  return call<string>('instance_get');
}

export function instanceSet(url: string): Promise<string> {
  return call<string>('instance_set', { url });
}

// ---- native grants ----

/** Opens the OS folder picker and grants the chosen directory; null when the user cancels. */
export function pickGrantDirectory(): Promise<string | null> {
  return call<string | null>('pick_grant_directory');
}

/** Opens the OS file picker and grants read access to that single file; null on cancel. */
export function pickGrantFile(): Promise<string | null> {
  return call<string | null>('pick_grant_file');
}

export function listGrants(): Promise<string[]> {
  return call<string[]>('list_grants');
}

export function listGrantedFiles(): Promise<string[]> {
  return call<string[]>('list_granted_files');
}

export function revokeGrant(root: string): Promise<string[]> {
  return call<string[]>('revoke_grant', { root });
}

export async function grantsSnapshot(): Promise<DesktopGrants> {
  const [directories, files] = await Promise.all([listGrants(), listGrantedFiles()]);
  return { directories, files };
}

export function listGrantedDirectory(path: string): Promise<DesktopListing> {
  return call<DesktopListing>('list_granted_directory', { path });
}

// ---- resumable upload bridge ----

export function planGrantedUpload(path: string): Promise<DesktopUploadPlan> {
  return call<DesktopUploadPlan>('plan_granted_upload', { path });
}

export function readGrantedUploadPart(path: string, partNo: number, chunkSize: number, totalChunks: number): Promise<DesktopUploadPart> {
  return call<DesktopUploadPart>('read_granted_upload_part', { path, partNo, chunkSize, totalChunks });
}

// ---- editing handoff ----

export function writeGrantedFile(
  dir: string,
  name: string,
  contentBase64: string,
  expectedChecksum: string | null,
  overwrite: boolean,
): Promise<DesktopExportedFile> {
  return call<DesktopExportedFile>('write_granted_file', { dir, name, contentBase64, expectedChecksum, overwrite });
}

export function readGrantedFile(path: string): Promise<DesktopImportedFile> {
  return call<DesktopImportedFile>('read_granted_file', { path });
}

export function readGrantedFileBase64(path: string): Promise<string> {
  return call<string>('read_granted_file_base64', { path });
}

// ---- bounded local disk cache ----

export function cacheGet(key: string, expectedChecksum: string | null): Promise<string | null> {
  return call<string | null>('cache_get', { key, expectedChecksum });
}

export function cachePut(key: string, contentBase64: string): Promise<string> {
  return call<string>('cache_put', { key, contentBase64 });
}

export function cacheStats(): Promise<DesktopCacheStats> {
  return call<DesktopCacheStats>('cache_stats');
}

export function cacheClear(): Promise<void> {
  return call<void>('cache_clear');
}

// ---- version and signed updates (P4-05) ----

export function appVersion(): Promise<DesktopAppVersion> {
  return call<DesktopAppVersion>('app_version');
}

/**
 * Verifies a detached minisign signature over an update manifest using the public key pinned in
 * the Rust build, then resolves the installer entry for this desktop target.
 */
export function verifyUpdateManifest(manifest: string, signature: string): Promise<DesktopUpdateVerification> {
  return call<DesktopUpdateVerification>('verify_update_manifest', { manifest, signature });
}

/** Streams a granted installer file through SHA-256 and checks it against the signed manifest. */
export function verifyGrantedUpdateArtifact(path: string, expectedSha256: string, expectedSize: number): Promise<DesktopVerifiedArtifact> {
  return call<DesktopVerifiedArtifact>('verify_granted_update_artifact', { path, expectedSha256, expectedSize });
}

// ---- Online signed auto-update (GitHub Pages signed feed + NSIS in-place upgrade) ----

export interface DesktopOnlineUpdateInfo {
  version: string;
  release_tag: string | null;
  notes: string;
  pub_date: string | null;
  update_available: boolean;
  size: number;
  sha256: string;
}

export interface DesktopUpdateProgress {
  phase: 'idle' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'installing' | 'error' | string;
  downloadedBytes: number;
  totalBytes: number;
  speedBps: number;
  error: string | null;
  readyToInstall: boolean;
}

export function checkOnlineUpdate(source?: string): Promise<DesktopOnlineUpdateInfo> {
  return call<DesktopOnlineUpdateInfo>('desktop_check_update', source ? { source } : {});
}

export function startOnlineUpdateDownload(preferMirrors = false): Promise<void> {
  return call<void>('desktop_start_update_download', { preferMirrors });
}

export function onlineUpdateProgress(): Promise<DesktopUpdateProgress> {
  return call<DesktopUpdateProgress>('desktop_update_progress');
}

export function cancelOnlineUpdateDownload(): Promise<void> {
  return call<void>('desktop_cancel_update_download');
}

export function installOnlineUpdateNow(): Promise<void> {
  return call<void>('desktop_install_update');
}

// ---- embedded local server & connection mode ----

export interface LocalServerStatusPayload {
  running: boolean;
  loopback_url: string | null;
  port: number | null;
  lan_urls: string[];
  link_secret: string | null;
  external_url: string;
  error: string | null;
}

export interface LocalServerSessionPayload {
  token: string;
  csrfToken?: string;
  expiresAt: string;
  user: { id: string; username: string; displayName: string; instanceRole: 'admin' | 'member' };
  session: { id: string };
  instanceUrl: string;
  linkSecret?: string;
  mode?: 'local';
}

export interface SelectDesktopModeResult {
  mode: 'local' | 'external';
  instanceUrl: string;
  token?: string;
  csrfToken?: string;
  expiresAt?: string;
  user?: { id: string; username: string; displayName: string; instanceRole: 'admin' | 'member' };
  session?: { id: string };
  linkSecret?: string;
}

export interface DesktopModePreference {
  mode: string;
  external_url: string;
}

export function localServerStatus(): Promise<LocalServerStatusPayload> {
  return call<LocalServerStatusPayload>('local_server_status');
}

export function localServerSession(): Promise<LocalServerSessionPayload> {
  return call<LocalServerSessionPayload>('local_server_session');
}

export function selectDesktopMode(mode: 'local' | 'external', externalUrl?: string): Promise<SelectDesktopModeResult> {
  return call<SelectDesktopModeResult>('select_desktop_mode', { mode, externalUrl: externalUrl ?? null });
}

export function desktopModeGet(): Promise<DesktopModePreference> {
  return call<DesktopModePreference>('desktop_mode_get');
}
