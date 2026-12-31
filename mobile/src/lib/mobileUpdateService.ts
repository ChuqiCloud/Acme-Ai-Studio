/**
 * Mobile online update service: fetches the signed manifest hosted on GitHub Pages, verifies the
 * detached minisign signature with the compile-time pinned public key, downloads the APK with
 * progress reporting (official URL first, optional mirror fallback), hashes it in streamed chunks,
 * and launches the native system installer via our local FileProvider.
 */
import { blake2b } from '@noble/hashes/blake2';
import { sha256 } from '@noble/hashes/sha2';
import { ed25519 } from '@noble/curves/ed25519';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { APP_VERSION } from './appUpdate';
import { isReleaseNewer, verifySignedManifest } from './minisign';
import { canRequestPackageInstalls, launchApkInstaller, nativeInstallerAvailable, openInstallPermissionSettings } from '../native/installer';

/** Pinned minisign public key (matches GitHub variable ACME_UPDATE_PUBLIC_KEY). Never fetched over network. */
export const MOBILE_UPDATE_PUBLIC_KEY = 'RURSvqblzksAfDdZIfGGVtFPaEitB+4JsTkYgYKcxcjTfbGvPnphfJ5y';

export const MOBILE_RELEASE_TAG: string | null = null;
export const MOBILE_VERSION_CODE: number = 6;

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
      // Signature failures on a reachable server should surface immediately rather than retrying.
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

let activeDownload: { cancelAsync: () => Promise<void> } | null = null;

export function cancelMobileApkDownload(): void {
  if (activeDownload) {
    void activeDownload.cancelAsync().catch(() => undefined);
    activeDownload = null;
  }
}

export async function downloadAndVerifyMobileApk(
  candidate: MobileUpdateCandidate,
  onProgress: (state: MobileDownloadState) => void,
  preferMirrors: boolean,
): Promise<MobileDownloadState> {
  const dir = updatesDir();
  const destName = 'AcmeAIStudio_' + candidate.version + '_android.apk';
  const dest = new File(dir, destName);
  const urls = preferMirrors ? [...buildMobileMirrorUrls(candidate.url)].reverse() : buildMobileMirrorUrls(candidate.url);

  // If we already downloaded and verified this exact APK earlier, reuse it without re-downloading.
  if (dest.exists && dest.size === candidate.size) {
    onProgress({ phase: 'verifying', bytesWritten: dest.size, totalBytes: candidate.size, message: '正在校验已下载的安装包…', localFileUri: null });
    const cachedHash = await sha256FileHex(dest);
    if (cachedHash === candidate.sha256.toLowerCase()) {
      const state: MobileDownloadState = { phase: 'ready', bytesWritten: dest.size, totalBytes: candidate.size, message: '安装包已就绪，已通过 SHA-256 校验', localFileUri: dest.uri };
      onProgress(state);
      return state;
    }
    try { dest.delete(); } catch { /* ignore */ }
  }

  let lastError = '下载失败，请检查网络后重试';
  for (const url of urls) {
    if (dest.exists) { try { dest.delete(); } catch { /* ignore */ } }
    try {
      onProgress({ phase: 'downloading', bytesWritten: 0, totalBytes: candidate.size, message: null, localFileUri: null });
      activeDownload?.cancelAsync().catch(() => undefined);
      const task = FileSystemLegacy.createDownloadResumable(
        url,
        dest.uri,
        { cache: false },
        (p) => {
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
      let result: { status: number; uri: string };
      try {
        const res = await task.downloadAsync();
        if (!res) throw new Error('下载已取消');
        result = res;
      } finally {
        if (activeDownload === task) activeDownload = null;
      }
      if (result.status < 200 || result.status >= 300) {
        throw new Error('HTTP ' + result.status);
      }
      onProgress({ phase: 'verifying', bytesWritten: candidate.size, totalBytes: candidate.size, message: '正在计算 SHA-256 并核对签名清单…', localFileUri: null });
      const downloaded = new File(result.uri);
      const actualSize = downloaded.size;
      const hash = await sha256FileHex(downloaded);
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
      const state: MobileDownloadState = { phase: 'ready', bytesWritten: candidate.size, totalBytes: candidate.size, message: '下载完成，SHA-256 与签名清单一致', localFileUri: result.uri };
      onProgress(state);
      return state;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  const fail: MobileDownloadState = { phase: 'error', bytesWritten: 0, totalBytes: candidate.size, message: lastError, localFileUri: null };
  onProgress(fail);
  throw new Error(lastError);
}

/**
 * Starts APK installation. Returns a human-readable status if the user must grant the
 * "install unknown apps" permission first; otherwise launches the system package installer.
 */
export async function startMobileApkInstall(localFileUri: string): Promise<{ launched: boolean; message: string }> {
  if (!nativeInstallerAvailable()) {
    return { launched: false, message: '当前应用未包含原生安装模块，请前往官网下载页面安装' };
  }
  if (!canRequestPackageInstalls()) {
    await openInstallPermissionSettings();
    return {
      launched: false,
      message: '请在刚打开的系统设置中允许「安装未知应用」，然后返回本 App 再点一次「立即安装」即可（无需重新下载）。',
    };
  }
  // Prefer our local FileProvider-backed path; convert file:// to native filesystem path for the module.
  await launchApkInstaller(localFileUri);
  return { launched: true, message: '已调起系统安装界面，请在弹窗中点击「安装」完成覆盖升级' };
}
