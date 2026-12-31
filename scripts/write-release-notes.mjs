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
    '### 本版本亮点',
    '- **PC 打开即用，内置完整服务端**：Windows 安装包内置 Node 24 运行时、SQLite、后台 Worker 与静态 FFmpeg/FFprobe。双击启动自动拉起本机服务端并通过真实 `auth_session` 自动登录直接进入工作台，无需手填服务器地址；默认只监听 `127.0.0.1`。设置中可切换「内置本地服务」或「连接外部服务器」，切换时会先清除上一实例的 Token 与缓存。',
    '- **手机远程控制电脑（P2P 优先，自动回退加密中继）**：电脑「手机配对」二维码已包含一次性配对码与 P2P `linkSecret`，手机扫码或粘贴配对链接即可一键配对登录，无需手敲 IP。链路优先使用 WebRTC P2P 打洞直连，打洞超时/断线自动回退到 AES-256-GCM 端到端加密的 WSS 中继，顶栏实时显示当前链路；请求按 ID 去重，重投不会重复执行或重复扣费。',
    '- **手机双模式：远程控制电脑 / 手机本地独立运行**：',
    '  - 远程模式：在手机上看分镜、审片批注、下发图像与视频生成任务给电脑后台跑（手机断开电脑仍继续执行）。',
    '  - 本地模式：电脑关机也能用，面向普通用户三步接入国内常用平台：① 选平台（火山方舟豆包 / 阿里云百炼万相 / 智谱 GLM / MiniMax 海螺 / 硅基流动 / OpenAI 兼容中转等）② 粘贴 API Key ③ 点「拉取可用模型列表」点选模型即可创作，无需记 Base URL、模型名或接口协议；高级设置仍可手改 Base URL、火山方舟 `ep-` 接入点与协议。',
    '  - 本地引擎已按各平台官方契约适配：火山方舟 `/api/v3`（含首帧 `first_frame` 图生视频）、阿里百炼万相原生异步（自动携带 `X-DashScope-Async: enable`）、智谱 `/api/paas/v4`（GLM-Image / CogVideoX）、MiniMax H3 图像与 V1/V2 双版本视频、OpenAI `/v1/images` 与 `/v1/videos` 等；支持把生成图片一键作为首帧生视频。',
        '  - 全新现代界面与「模型配置」体验：更换深海靛蓝主题（顶栏可一键切换浅色瓷白主题），重做自适应顶栏不再重叠挤压；模型配置页改为「选平台 → 粘 Key 一键拉取模型 → 勾选添加」三步向导，支持配置/更换 Key（加密保存仅显尾号）、自动完成启用与路由分类，复杂契约矩阵折叠进高级区。',
    '  - 本地安全与可靠性：API Key 只存 `expo-secure-store`（Keystore / Keychain），作品立即下载保存到手机本地防止临时链接过期；本地生成 POST 提交遇到网络异常绝不盲重试（标记为 `submit_unknown` 供核对上游扣费），仅 GET 轮询失败重试。',
    '',
    '### 包含产物',
    '- **Android 手机 App**（包名 `com.mryunqi.acmeaistudio`）：`' + apkName + '`（版本 `' + version + '`，`versionCode=4`），已用固定 release keystore 签名（沿用 `v0.2.0-preview.1` 同一把签名，可直接覆盖安装）。',
    '- **修复内置服务端升级后启动失败**：修复 Windows 下迁移 SQL 文件 CRLF/LF 换行符差异导致误判 `migration checksum changed` 拒绝启动的问题（已兼容历史 CRLF 校验和并自动升级为规范 LF 校验和，不改写业务数据）；桌面端现在会把内置服务端真实启动错误原因展示在界面和连接卡片中，不再只提示「内置服务端未运行」。',
    '  - 适配 Android / iOS 顶部状态栏与底部手势安全区（`react-native-safe-area-context`）。',
    '  - 提示：P2P 打洞与加密中继默认使用公共 MQTT WSS 信令通道（broker.emqx.io / broker.hivemq.com）与公共 STUN，极少数限制严格的网络环境下可能无法建立连接；手机远程模式下电脑需先在「能力目录」配置并验证模型渠道，手机才能远程下发图像/视频任务。',
    '- **Windows 桌面工作台（内置服务端）**：`' + exeName + '`（Tauri 2 NSIS 安装包，编译时已固定更新验签公钥）。',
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
