/**
 * Mobile online update service: fetches the signed manifest hosted on GitHub Pages, verifies the
 * detached minisign signature with the compile-time pinned public key, downloads the APK with
 * progress reporting (official URL first, optional mirror fallback), hashes it in streamed chunks,
 * and launches the native system installer via our local FileProvider.
 *
 * Security & lifecycle invariants:
 * - Manifest URL and verification public key are fixed; mirrors are untrusted transport only.
 * - Cancelling a download never falls through to another mirror.
 * - Only an APK downloaded and SHA-256-verified in this session can be installed; startMobileApkInstall
 *   re-verifies size and streamed SHA-256 immediately before launching the system package installer.
 */
import { blake2b } from '@noble/hashes/blake2';
import { sha256 } from '@noble/hashes/sha2';
import { ed25519 } from '@noble/curves/ed25519';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import Constants from 'expo-constants';
import { APP_VERSION } from './appUpdate';
import { isReleaseNewer, verifySignedManifest } from './minisign';
import { canRequestPackageInstalls, launchApkInstaller, nativeInstallerAvailable, openInstallPermissionSettings } from '../native/installer';

/** Pinned minisign public key (matches GitHub variable ACME_UPDATE_PUBLIC_KEY). Never fetched over network. */
export const MOBILE_UPDATE_PUBLIC_KEY = 'RURSvqblzksAfDdZIfGGVtFPaEitB+4JsTkYgYKcxcjTfbGvPnphfJ5y';

const FALLBACK_VERSION_CODE = 21;
const configAndroidVersionCode = Constants.expoConfig?.android?.versionCode;
export const MOBILE_VERSION_CODE: number =
  typeof configAndroidVersionCode === 'number' && Number.isSafeInteger(configAndroidVersionCode) && configAndroidVersionCode > 0
    ? configAndroidVersionCode
    : FALLBACK_VERSION_CODE;

const configReleaseTag = (Constants.expoConfig?.extra as { acmeReleaseTag?: unknown } | undefined)?.acmeReleaseTag;
/** Build-time release tag injected via app.config.js (e.g. v0.2.5-preview.2); null on plain local dev builds. */
export const MOBILE_RELEASE_TAG: string | null =
  typeof configReleaseTag === 'string' && configReleaseTag.trim().length > 0 ? configReleaseTag.trim() : null;

export const MOBILE_MANIFEST_URLS = [
  'https://chuqicloud.github.io/Acme-Ai-Studio/latest/update-manifest.json',
] as const;

const nobleCrypto = {
  blake2b64(data: Uint8Array): Uint8Array {
    return blake2b(data, { dkLen: 64 });
  },
  ed25519Verify(sig: Uint8Array, message: Uint8Array, publicKeyRaw: Uint8Array): boolean {
    return ed25519.verify(sig, message, publicKeyRaw, { zip215: false });
  },
};

export interface MobileUpdateCandidate {
  version: string;
  releaseTag: string | null;
  notes: string;
  pubDate: string | null;
  size: number;
  sha256: string;
  versionCode: number;
  url: string;
  updateAvailable: boolean;
}

export interface MobileUpdateCheckResult {
  currentVersion: string;
  currentVersionCode: number;
  currentReleaseTag: string | null;
  candidate: MobileUpdateCandidate;
}

export type MobileDownloadPhase = 'idle' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';

export interface MobileDownloadState {
  phase: MobileDownloadPhase;
  bytesWritten: number;
  totalBytes: number;
  message: string | null;
  localFileUri: string | null;
}

function cacheBust(url: string): string {
  return url + (url.includes('?') ? '&' : '?') + '_cb=' + Date.now();
}

export async function checkMobileOnlineUpdate(): Promise<MobileUpdateCheckResult> {
  let lastError = '暂时无法连接更新服务器';
  for (const manifestUrl of MOBILE_MANIFEST_URLS) {
    const sigUrl = manifestUrl + '.minisig';
    try {
      const [mRes, sRes] = await Promise.all([
        fetch(cacheBust(manifestUrl)),
        fetch(cacheBust(sigUrl)),
      ]);
      if (!mRes.ok || !sRes.ok) {
        lastError = '更新服务器返回状态 ' + mRes.status + ' / ' + sRes.status;
        continue;
      }
      const [mText, sText] = await Promise.all([mRes.text(), sRes.text()]);
      const verified = verifySignedManifest(mText, sText, MOBILE_UPDATE_PUBLIC_KEY, nobleCrypto);
      if (!verified.ok) {
        throw new Error('签名验证失败：' + verified.message + '（' + verified.code + '）');
      }
      const apk = verified.manifest.platforms['mobile-android'];
      if (!apk) {
        lastError = '更新清单暂未包含安卓安装包';
        continue;
      }
      const vc = apk.versionCode ?? verified.manifest.versionCode ?? MOBILE_VERSION_CODE;
      const available = isReleaseNewer(
        APP_VERSION,
        MOBILE_RELEASE_TAG,
        MOBILE_VERSION_CODE,
        verified.manifest.version,
        verified.manifest.releaseTag,
        vc,
      );
      return {
        currentVersion: APP_VERSION,
        currentVersionCode: MOBILE_VERSION_CODE,
        currentReleaseTag: MOBILE_RELEASE_TAG,
        candidate: {
          version: verified.manifest.version,
          releaseTag: verified.manifest.releaseTag,
          notes: verified.manifest.notes,
          pubDate: verified.manifest.pubDate,
          size: apk.size,
          sha256: apk.sha256,
          versionCode: vc,
          url: apk.url,
          updateAvailable: available,
        },
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      // Signature failures on a reachable server must surface immediately rather than retrying.
      if (lastError.startsWith('签名验证失败')) throw err;
    }
  }
  throw new Error(lastError);
}

/** Public GitHub release accelerators; untrusted transport only, SHA-256 must match. */
export function buildMobileMirrorUrls(officialUrl: string): string[] {
  return [
    officialUrl,
    'https://ghfast.top/' + officialUrl,
    'https://gh-proxy.com/' + officialUrl,
  ];
}

function updatesDir(): Directory {
  const dir = new Directory(Paths.cache, 'updates');
  dir.create({ intermediates: true, idempotent: true });
  return dir;
}

async function sha256FileHex(file: File): Promise<string> {
  const hasher = sha256.create();
  const handle = file.open(FileMode.ReadOnly);
  try {
    for (;;) {
      const chunk = await handle.readBytes(1024 * 1024);
      if (!chunk || chunk.byteLength === 0) break;
      hasher.update(chunk);
    }
  } finally {
    handle.close();
  }
  const digest = hasher.digest();
  let hex = '';
  for (let i = 0; i < digest.length; i += 1) {
    hex += (digest[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

function normalizeUriKey(uri: string): string {
  return uri.replace(/^file:\/\//, '');
}

/** Registry of APK files verified in this process, keyed by local path without file:// scheme. */
const sessionVerifiedApks = new Map<string, { candidate: MobileUpdateCandidate; localFileUri: string }>();

class DownloadCancelledError extends Error {
  constructor() {
    super('下载已取消');
    this.name = 'DownloadCancelledError';
  }
}

let activeDownload: { cancelAsync: () => Promise<void> } | null = null;
let downloadEpoch = 0;

export function cancelMobileApkDownload(): void {
  downloadEpoch += 1; // invalidates in-flight loop and suppresses mirror fallback retries
  if (activeDownload) {
    void activeDownload.cancelAsync().catch(() => undefined);
    activeDownload = null;
  }
}

function rememberVerified(file: File, candidate: MobileUpdateCandidate): void {
  // Forget any older APKs so the user only ever installs the current verified build.
  sessionVerifiedApks.clear();
  sessionVerifiedApks.set(normalizeUriKey(file.uri), { candidate, localFileUri: file.uri });
}

export async function downloadAndVerifyMobileApk(
  candidate: MobileUpdateCandidate,
  onProgress: (state: MobileDownloadState) => void,
  preferMirrors: boolean,
): Promise<MobileDownloadState> {
  if (!candidate.updateAvailable) {
    throw new Error('当前候选版本不是更新版本，已拒绝下载');
  }
  const myEpoch = ++downloadEpoch;
  const isCancelled = (): boolean => myEpoch !== downloadEpoch;
  const dir = updatesDir();
  const tagSuffix = candidate.releaseTag && candidate.releaseTag.includes('-preview.')
    ? candidate.releaseTag.slice(candidate.releaseTag.indexOf('-preview.'))
    : '';
  const destName = 'AcmeAIStudio_' + candidate.version + tagSuffix + '_android.apk';
  const dest = new File(dir, destName);
  const mirrorUrls = buildMobileMirrorUrls(candidate.url);
  // Official first unless user explicitly picked mirror-priority; mirrors appended only for transport failure.
  const primaryUrl = mirrorUrls[0] ?? candidate.url;
  const urls = preferMirrors ? [...mirrorUrls.slice(1), primaryUrl] : [primaryUrl, ...mirrorUrls.slice(1)];

  // If we already downloaded and verified this exact APK earlier, reuse it after hash check.
  if (dest.exists && dest.size === candidate.size) {
    onProgress({ phase: 'verifying', bytesWritten: dest.size, totalBytes: candidate.size, message: '正在校验已下载的安装包…', localFileUri: null });
    const cachedHash = await sha256FileHex(dest);
    if (isCancelled()) {
      const cancelled: MobileDownloadState = { phase: 'idle', bytesWritten: 0, totalBytes: candidate.size, message: '已取消下载', localFileUri: null };
      onProgress(cancelled);
      return cancelled;
    }
    if (cachedHash === candidate.sha256.toLowerCase()) {
      rememberVerified(dest, candidate);
      const state: MobileDownloadState = { phase: 'ready', bytesWritten: dest.size, totalBytes: candidate.size, message: '安装包已就绪，已通过 SHA-256 校验', localFileUri: dest.uri };
      onProgress(state);
      return state;
    }
    try { dest.delete(); } catch { /* ignore */ }
  }

  let lastError = '下载失败，请检查网络后重试';
  for (const url of urls) {
    if (isCancelled()) break;
    if (dest.exists) { try { dest.delete(); } catch { /* ignore */ } }
    try {
      onProgress({ phase: 'downloading', bytesWritten: 0, totalBytes: candidate.size, message: null, localFileUri: null });
      if (activeDownload) {
        const prev = activeDownload;
        activeDownload = null;
        void prev.cancelAsync().catch(() => undefined);
      }
      const task = FileSystemLegacy.createDownloadResumable(
        url,
        dest.uri,
        { cache: false },
        (p) => {
          if (isCancelled()) return;
          onProgress({
            phase: 'downloading',
            bytesWritten: p.totalBytesWritten,
            totalBytes: p.totalBytesExpectedToWrite > 0 ? p.totalBytesExpectedToWrite : candidate.size,
            message: null,
            localFileUri: null,
          });
        },
      );
      activeDownload = task;
      let res: { status: number; uri: string } | undefined;
      try {
        res = await task.downloadAsync();
      } finally {
        if (activeDownload === task) activeDownload = null;
      }
      if (isCancelled() || !res) throw new DownloadCancelledError();
      if (res.status < 200 || res.status >= 300) {
        throw new Error('HTTP ' + res.status);
      }
      onProgress({ phase: 'verifying', bytesWritten: candidate.size, totalBytes: candidate.size, message: '正在计算 SHA-256 并核对签名清单…', localFileUri: null });
      const downloaded = new File(res.uri);
      const actualSize = downloaded.size;
      const hash = await sha256FileHex(downloaded);
      if (isCancelled()) {
        try { downloaded.delete(); } catch { /* ignore */ }
        throw new DownloadCancelledError();
      }
      if (hash !== candidate.sha256.toLowerCase()) {
        try { downloaded.delete(); } catch { /* ignore */ }
        lastError = '安装包哈希校验未通过（已删除损坏文件）';
        continue;
      }
      if (actualSize !== candidate.size) {
        try { downloaded.delete(); } catch { /* ignore */ }
        lastError = '安装包大小与签名清单不符（已删除文件）';
        continue;
      }
      rememberVerified(downloaded, candidate);
      const state: MobileDownloadState = { phase: 'ready', bytesWritten: candidate.size, totalBytes: candidate.size, message: '下载完成，SHA-256 与签名清单一致', localFileUri: downloaded.uri };
      onProgress(state);
      return state;
    } catch (err) {
      if (isCancelled() || err instanceof DownloadCancelledError) break;
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  if (isCancelled()) {
    const cancelled: MobileDownloadState = { phase: 'idle', bytesWritten: 0, totalBytes: candidate.size, message: '已取消下载', localFileUri: null };
    onProgress(cancelled);
    return cancelled;
  }
  const fail: MobileDownloadState = { phase: 'error', bytesWritten: 0, totalBytes: candidate.size, message: lastError, localFileUri: null };
  onProgress(fail);
  throw new Error(lastError);
}

/**
 * Re-verifies the session-bound APK on disk immediately before launching the native installer,
 * then hands off to the FileProvider system installer. Requires install permission or opens settings.
 */
export async function startMobileApkInstall(localFileUri: string): Promise<{ launched: boolean; message: string }> {
  if (!nativeInstallerAvailable()) {
    return { launched: false, message: '当前应用未包含原生安装模块，请前往官网下载页面安装' };
  }
  const entry = sessionVerifiedApks.get(normalizeUriKey(localFileUri));
  if (!entry || entry.localFileUri !== localFileUri) {
    throw new Error('安全保护：只允许安装本次会话内下载并通过签名清单校验的安装包，请重新点击下载');
  }
  const file = new File(localFileUri);
  if (!file.exists || file.size !== entry.candidate.size) {
    sessionVerifiedApks.delete(normalizeUriKey(localFileUri));
    throw new Error('安装包不存在或大小已变化，请重新下载');
  }
  const hash = await sha256FileHex(file);
  if (hash !== entry.candidate.sha256.toLowerCase()) {
    try { file.delete(); } catch { /* ignore */ }
    sessionVerifiedApks.delete(normalizeUriKey(localFileUri));
    throw new Error('安装前安全校验未通过（文件哈希与签名清单不符，已删除），请重新下载');
  }
  if (!canRequestPackageInstalls()) {
    await openInstallPermissionSettings();
    return {
      launched: false,
      message: '请在刚打开的系统设置中允许「安装未知应用」，然后返回本 App 再点一次「立即安装」即可（无需重新下载）。',
    };
  }
  await launchApkInstaller(localFileUri);
  return { launched: true, message: '已调起系统安装界面，请在弹窗中点击「安装」完成覆盖升级（Android 系统安全要求，需手动确认一次）' };
}
