#!/usr/bin/env node
/**
 * Writes release-notes.md and SHA256SUMS.txt without going through an unquoted shell heredoc
 * (which would execute backticks inside Markdown as shell commands).
 */
import { writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

export const EXPECTED_ANDROID_CERT_SHA256 = 'b980ec9ed3874e15d85b691e9cb903da40d28a839a6f7e75833d6624b53ecb67';

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function buildReleaseNotes({ version, tag, repo, certSha256 = EXPECTED_ANDROID_CERT_SHA256 }) {
  const hex = certSha256.toUpperCase().replace(/[^0-9A-F]/g, '');
  const certUpper = hex.match(/.{2}/g).join(':');
  const apkName = 'AcmeAIStudio_' + version + '_android.apk';
  const exeName = 'AcmeAIStudio_' + version + '_windows-x86_64-setup.exe';
  const baseUrl = 'https://github.com/' + repo + '/releases/download/' + tag;
  return [
    '## Acme AI Studio ' + tag,
    '',
    '预览版发布。本 Release 由 GitHub Actions 自动构建、签名并通过证书/清单校验。',
    '',
    '### 包含产物',
    '- **Android 手机 App**（包名 `com.mryunqi.acmeaistudio`）：`' + apkName + '`（版本 `' + version + '`，`versionCode=1`），已用固定 release keystore 签名。',
    '  - 适配 Android / iOS 顶部状态栏与底部手势安全区（`react-native-safe-area-context`），窄屏顶栏自动紧凑布局。',
    '  - 后续每次发布均使用同一把固定签名，可直接覆盖安装升级。',
    '- **Windows 桌面工作台**：`' + exeName + '`（Tauri 2 NSIS 安装包，编译时已固定更新验签公钥）。',
    '- **桌面更新签名清单**：`update-manifest.json` + `update-manifest.json.minisig`（桌面端「设置 → 更新」离线导入验签用）。',
    '- **SHA256SUMS.txt**：全部发布文件的 SHA-256 校验值。',
    '',
    '### Android 签名证书指纹（SHA-256）',
    '`' + certUpper + '`',
    '',
    '可用以下命令校验下载到的 APK：',
    '',
    '```bash',
    'apksigner verify --print-certs ' + apkName,
    '```',
    '',
    '### 服务端客户端升级提示配置（可选）',
    '在 `deploy/.env` 中设置后重启服务，手机端和桌面端会自动收到新版本提示（只提示不强制；如需最低强制版本再另设 `ACME_MIN_MOBILE_VERSION` / `ACME_MIN_DESKTOP_VERSION`）：',
    '',
    '```dotenv',
    'ACME_LATEST_MOBILE_VERSION=' + version,
    'ACME_DOWNLOAD_MOBILE_URL=' + baseUrl + '/' + apkName,
    'ACME_LATEST_DESKTOP_VERSION=' + version,
    'ACME_DOWNLOAD_DESKTOP_URL=' + baseUrl + '/' + exeName,
    '```',
    '',
  ].join('\n');
}

export function writeSha256Sums(dir, outFile) {
  const files = readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isFile())
    .map((name) => join(dir, name))
    .sort();
  const lines = files.map((f) => sha256Hex(readFileSync(f)) + '  ' + basename(f));
  writeFileSync(outFile, lines.join('\n') + '\n', 'utf8');
  return lines.length;
}

if (process.argv[1] && process.argv[1].endsWith('write-release-notes.mjs')) {
  const [version, tag, repo, outDir] = process.argv.slice(2);
  if (!version || !tag || !repo || !outDir) {
    console.error('Usage: node scripts/write-release-notes.mjs <version> <tag> <owner/repo> <release-dir>');
    process.exit(1);
  }
  const notes = buildReleaseNotes({ version, tag, repo });
  writeFileSync(join(dirname(outDir), 'release-notes.md'), notes, 'utf8');
  writeSha256Sums(outDir, join(outDir, 'SHA256SUMS.txt'));
  console.log('Wrote release-notes.md and SHA256SUMS.txt');
}
