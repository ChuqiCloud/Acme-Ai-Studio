import { requireNativeModule } from 'expo-modules-core';

interface NativeInstallerModule {
  canRequestPackageInstalls(): boolean;
  openInstallPermissionSettings(): Promise<boolean>;
  installApk(filePath: string): Promise<boolean>;
}

function loadNative(): NativeInstallerModule | null {
  try {
    return requireNativeModule<NativeInstallerModule>('AcmeInstaller');
  } catch {
    return null;
  }
}

export function nativeInstallerAvailable(): boolean {
  return loadNative() !== null;
}

export function canRequestPackageInstalls(): boolean {
  const mod = loadNative();
  if (!mod) return false;
  try {
    return mod.canRequestPackageInstalls();
  } catch {
    return false;
  }
}

export async function openInstallPermissionSettings(): Promise<void> {
  const mod = loadNative();
  if (!mod) throw new Error('当前安装包不含内置安装模块，请使用浏览器下载安装');
  await mod.openInstallPermissionSettings();
}

export async function launchApkInstaller(fileUriOrPath: string): Promise<void> {
  const mod = loadNative();
  if (!mod) throw new Error('当前安装包不含内置安装模块，请使用浏览器下载安装');
  await mod.installApk(fileUriOrPath);
}
