//! Online signed update check, background download and NSIS in-place upgrade for the desktop shell.
//!
//! Trust model:
//! - Manifests and detached minisign signatures are fetched over HTTPS and verified in Rust with
//!   the compile-time pinned UPDATE_PUBLIC_KEY before any version/URL/SHA-256 value is used.
//! - Only the manifest cached in memory by a successful verified check can be downloaded; the
//!   WebView cannot substitute an arbitrary installer URL or hash.
//! - The downloaded installer is verified against size + SHA-256 from the signed manifest both
//!   when the download finishes and again immediately before executing the installer.
//! - Optional fallback_urls are untrusted transport accelerators only: they NEVER override the
//!   signed hash/size and are tried only when the official URL fails.

use acme_desktop_core::update::{verify_artifact_file, verify_manifest_with_tag, VerifiedUpdate, MAX_MANIFEST_BYTES};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::Manager;

use crate::{desktop_target, BridgeError, DesktopState, UPDATE_PUBLIC_KEY};

/// Fixed GitHub Pages endpoint holding the latest signed manifest (never rate-limited api.github.com).
pub const DEFAULT_MANIFEST_URL: &str = "https://chuqicloud.github.io/Acme-Ai-Studio/latest/update-manifest.json";
pub const DEFAULT_SIGNATURE_URL: &str = "https://chuqicloud.github.io/Acme-Ai-Studio/latest/update-manifest.json.minisig";

#[derive(Debug, Clone)]
pub struct UpdateManager {
    inner: Arc<Mutex<UpdateInner>>,
}

#[derive(Debug, Default)]
pub struct UpdateInner {
    pub verified: Option<VerifiedUpdate>,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub error: Option<String>,
    pub installer_path: Option<String>,
    pub cancel_flag: bool,
}

impl Default for UpdateManager {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressSnapshot {
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub error: Option<String>,
    pub ready_to_install: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct VerifiedUpdateDto {
    pub version: String,
    pub release_tag: Option<String>,
    pub notes: String,
    pub pub_date: Option<String>,
    pub update_available: bool,
    pub size: u64,
    pub sha256: String,
}

impl From<VerifiedUpdate> for VerifiedUpdateDto {
    fn from(v: VerifiedUpdate) -> Self {
        Self {
            version: v.version,
            release_tag: v.release_tag,
            notes: v.notes,
            pub_date: v.pub_date,
            update_available: v.update_available,
            size: v.size,
            sha256: v.sha256,
        }
    }
}

impl UpdateManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(UpdateInner {
                phase: "idle".to_string(),
                ..Default::default()
            })),
        }
    }

    pub fn lock_state(&self) -> Result<MutexGuard<'_, UpdateInner>, BridgeError> {
        self.inner.lock().map_err(|_| BridgeError::new("LOCKED", "update state busy"))
    }

    pub fn current_verified(&self) -> Result<VerifiedUpdate, BridgeError> {
        let inner = self.lock_state()?;
        inner.verified.clone().ok_or_else(|| BridgeError::new("UPDATE_NOT_READY", "请先点击「检查更新」获取已验签的更新信息"))
    }

    pub fn snapshot(&self) -> UpdateProgressSnapshot {
        match self.inner.lock() {
            Ok(inner) => UpdateProgressSnapshot {
                phase: inner.phase.clone(),
                downloaded_bytes: inner.downloaded_bytes,
                total_bytes: inner.total_bytes,
                speed_bps: inner.speed_bps,
                error: inner.error.clone(),
                ready_to_install: inner.phase == "ready" && inner.installer_path.is_some(),
            },
            Err(_) => UpdateProgressSnapshot {
                phase: "error".to_string(),
                downloaded_bytes: 0,
                total_bytes: 0,
                speed_bps: 0,
                error: Some("更新状态锁异常".to_string()),
                ready_to_install: false,
            },
        }
    }
}

fn curl_program() -> String {
    if cfg!(windows) {
        let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        let bundled = PathBuf::from(sysroot).join("System32").join("curl.exe");
        if bundled.exists() {
            return bundled.to_string_lossy().to_string();
        }
        "curl.exe".to_string()
    } else {
        "curl".to_string()
    }
}

fn fetch_text(url: &str, max_bytes: usize, timeout_secs: u64) -> Result<String, BridgeError> {
    let curl = curl_program();
    let mut cmd = Command::new(curl);
    let sep = if url.contains('?') { '&' } else { '?' };
    let bust = format!("{}{}_cb={}", url, sep, now_millis());
    cmd.args(["--fail", "--silent", "--show-error", "--location", "--max-time", &timeout_secs.to_string(), "--connect-timeout", "10", "-H", "Cache-Control: no-cache"])
        .arg(&bust);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let out = cmd.output().map_err(|e| BridgeError::new("UPDATE_NETWORK_FAILED", format!("无法启动系统下载器 curl: {}", e)))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(BridgeError::new(
            "UPDATE_NETWORK_FAILED",
            format!("获取更新信息失败：{}", if err.is_empty() { "请检查网络连接后重试".to_string() } else { err }),
        ));
    }
    if out.stdout.len() > max_bytes {
        return Err(BridgeError::new("UPDATE_MANIFEST_TOO_LARGE", "远端返回的更新清单超出大小上限"));
    }
    String::from_utf8(out.stdout).map_err(|_| BridgeError::new("UPDATE_MANIFEST_INVALID", "更新清单不是有效的 UTF-8 文本"))
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn updates_dir(app: &tauri::AppHandle) -> Result<PathBuf, BridgeError> {
    let base = app.path().app_data_dir().map_err(|e| BridgeError::new("UPDATE_IO", format!("无法定位应用数据目录: {}", e)))?;
    let dir = base.join("updates");
    fs::create_dir_all(&dir).map_err(|e| BridgeError::new("UPDATE_IO", format!("无法创建更新缓存目录: {}", e)))?;
    Ok(dir)
}

fn public_key() -> Result<&'static str, BridgeError> {
    let key = UPDATE_PUBLIC_KEY.trim();
    if key.is_empty() {
        return Err(BridgeError::new("UPDATE_KEY_MISSING", "桌面端构建时未固定更新验签公钥"));
    }
    Ok(key)
}

pub fn run_check_update(source: Option<String>) -> Result<VerifiedUpdate, BridgeError> {
    let key = public_key()?;
    let (m_url, s_url) = if let Some(raw) = source.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let m = raw.strip_suffix(".minisig").map(|s| s.to_string()).unwrap_or(raw);
        let sig = format!("{}.minisig", m);
        (m, sig)
    } else {
        (DEFAULT_MANIFEST_URL.to_string(), DEFAULT_SIGNATURE_URL.to_string())
    };
    for u in [&m_url, &s_url] {
        if !u.to_ascii_lowercase().starts_with("https://") {
            return Err(BridgeError::new("INVALID_URL", "更新源地址必须使用 HTTPS"));
        }
    }
    let manifest_text = fetch_text(&m_url, MAX_MANIFEST_BYTES, 20)?;
    let signature_text = fetch_text(&s_url, 64 * 1024, 20)?;
    let current_tag = option_env!("ACME_RELEASE_TAG").map(|s| s.trim()).filter(|s| !s.is_empty());
    verify_manifest_with_tag(&manifest_text, &signature_text, key, &desktop_target(), env!("CARGO_PKG_VERSION"), current_tag)
        .map_err(BridgeError::from)
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn cleanup_old_installers(dir: &Path, keep: &Path) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let is_installer = p.extension().map(|e| e == "exe" || e == "part").unwrap_or(false);
            if is_installer && p != keep {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

pub fn start_download(app: &tauri::AppHandle, manager: &UpdateManager, verified: VerifiedUpdate, prefer_mirrors: bool) -> Result<(), BridgeError> {
    {
        let mut inner = manager.lock_state()?;
        if inner.phase == "downloading" || inner.phase == "installing" {
            return Ok(());
        }
        inner.phase = "downloading".to_string();
        inner.downloaded_bytes = 0;
        inner.total_bytes = verified.size;
        inner.speed_bps = 0;
        inner.error = None;
        inner.installer_path = None;
        inner.cancel_flag = false;
        inner.verified = Some(verified.clone());
    }

    let dir = updates_dir(app)?;
    let final_path = dir.join(format!("AcmeAIStudio_{}_windows-x86_64-setup.exe", verified.version));
    let part_path = dir.join(format!("AcmeAIStudio_{}_windows-x86_64-setup.exe.part", verified.version));
    let _ = fs::remove_file(&part_path);
    cleanup_old_installers(&dir, &final_path);

    let mgr = manager.clone();
    std::thread::spawn(move || {
        let mirror1 = format!("https://ghfast.top/{}", verified.url);
        let mirror2 = format!("https://gh-proxy.com/{}", verified.url);
        let candidates = if prefer_mirrors {
            vec![mirror1, mirror2, verified.url.clone()]
        } else {
            vec![verified.url.clone(), mirror1, mirror2]
        };

        let mut last_err = String::new();
        for url in candidates {
            let _ = fs::remove_file(&part_path);
            if is_cancelled(&mgr) {
                set_error(&mgr, "idle", "已取消下载".to_string());
                return;
            }
            match download_once(&part_path, &url, verified.size, &mgr) {
                Ok(()) => {
                    if is_cancelled(&mgr) {
                        let _ = fs::remove_file(&part_path);
                        set_error(&mgr, "idle", "已取消下载".to_string());
                        return;
                    }
                    match verify_artifact_file(&part_path, &verified.sha256, verified.size) {
                        Ok(_) => {
                            let renamed = fs::rename(&part_path, &final_path).is_ok();
                            if !renamed {
                                let copied = fs::copy(&part_path, &final_path).is_ok();
                                if copied {
                                    let _ = fs::remove_file(&part_path);
                                }
                            }
                            if final_path.exists() && file_size(&final_path) == verified.size {
                                if let Ok(mut inner) = mgr.inner.lock() {
                                    inner.downloaded_bytes = verified.size;
                                    inner.speed_bps = 0;
                                    inner.installer_path = Some(final_path.to_string_lossy().to_string());
                                    inner.phase = "ready".to_string();
                                    inner.error = None;
                                }
                                return;
                            }
                            last_err = "安装包落盘失败，请检查磁盘空间".to_string();
                            continue;
                        }
                        Err(err) => {
                            let _ = fs::remove_file(&part_path);
                            last_err = format!("安装包完整性校验未通过（文件已自动删除）：{:?}", err);
                            continue;
                        }
                    }
                }
                Err(err) => {
                    let cancelled = is_cancelled(&mgr);
                    let _ = fs::remove_file(&part_path);
                    if cancelled {
                        set_error(&mgr, "idle", "已取消下载".to_string());
                        return;
                    }
                    last_err = err;
                    continue;
                }
            }
        }
        set_error(&mgr, "error", if last_err.is_empty() { "下载失败，请检查网络后重试".to_string() } else { last_err });
    });
    Ok(())
}

fn is_cancelled(mgr: &UpdateManager) -> bool {
    mgr.inner.lock().map(|i| i.cancel_flag).unwrap_or(true)
}

fn set_error(mgr: &UpdateManager, phase: &str, message: String) {
    if let Ok(mut inner) = mgr.inner.lock() {
        inner.phase = phase.to_string();
        inner.speed_bps = 0;
        inner.error = Some(message);
    }
}

fn download_once(dest: &Path, url: &str, expected_size: u64, mgr: &UpdateManager) -> Result<(), String> {
    let curl = curl_program();
    let mut cmd = Command::new(&curl);
    cmd.args([
        "--fail",
        "--location",
        "--silent",
        "--show-error",
        "--connect-timeout",
        "15",
        "--max-time",
        "2400",
        "--speed-limit",
        "1024",
        "--speed-time",
        "60",
        "-o",
    ])
        .arg(dest)
        .arg(url);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child: Child = cmd.spawn().map_err(|e| format!("无法启动系统下载器 curl: {}", e))?;
    let mut last_bytes = 0u64;
    let mut last_tick = std::time::Instant::now();

    loop {
        std::thread::sleep(Duration::from_millis(400));
        if is_cancelled(mgr) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("已取消下载".to_string());
        }
        let size = file_size(dest);
        let now = std::time::Instant::now();
        let elapsed = now.duration_since(last_tick).as_secs_f64();
        if let Ok(mut inner) = mgr.inner.lock() {
            inner.downloaded_bytes = size;
            if elapsed >= 0.4 {
                inner.speed_bps = if size >= last_bytes { ((size - last_bytes) as f64 / elapsed) as u64 } else { 0 };
                last_bytes = size;
                last_tick = now;
            }
            if expected_size > 0 && size > expected_size.saturating_add(16 * 1024 * 1024) {
                let _ = child.kill();
                return Err("下载文件大小异常超出预期，已中止".to_string());
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(format!("下载连接中断（curl 退出码 {:?}），请重试", status.code()));
            }
            Ok(None) => continue,
            Err(e) => {
                let _ = child.kill();
                return Err(format!("读取下载进程状态失败: {}", e));
            }
        }
    }
}

pub fn cancel_download(manager: &UpdateManager) -> Result<(), BridgeError> {
    let mut inner = manager.lock_state()?;
    if inner.phase == "downloading" {
        inner.cancel_flag = true;
    }
    Ok(())
}

pub fn install_now(app: &tauri::AppHandle, manager: &UpdateManager) -> Result<(), BridgeError> {
    let (path, sha256, size) = {
        let inner = manager.lock_state()?;
        if inner.phase != "ready" {
            return Err(BridgeError::new("UPDATE_NOT_READY", "安装包尚未下载并校验完成"));
        }
        let raw_path = inner.installer_path.clone().ok_or_else(|| BridgeError::new("UPDATE_NOT_READY", "未找到已下载的安装包"))?;
        let verified = inner.verified.as_ref().ok_or_else(|| BridgeError::new("UPDATE_NOT_READY", "缺少已验签的更新信息"))?;
        (PathBuf::from(raw_path), verified.sha256.clone(), verified.size)
    };

    // Final verification immediately before execution.
    if let Err(err) = verify_artifact_file(&path, &sha256, size) {
        let _ = fs::remove_file(&path);
        set_error(manager, "error", "安装前校验未通过，文件已删除".to_string());
        return Err(BridgeError::from(err));
    }

    if let Ok(mut inner) = manager.lock_state() {
        inner.phase = "installing".to_string();
    }

    // Stop the embedded Node server so NSIS can overwrite runtime binaries without locks.
    if let Some(state) = app.try_state::<DesktopState>() {
        if let Ok(mut guard) = state.local_server.lock() {
            if let Some(handle) = guard.take() {
                handle.shutdown();
            }
        }
    }

    let mut cmd = Command::new(&path);
    cmd.args(["/S", "/UPDATE", "/R"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.spawn().map_err(|e| {
        if let Ok(mut inner) = manager.lock_state() {
            inner.phase = "ready".to_string();
        }
        BridgeError::new("UPDATE_INSTALL_FAILED", format!("无法启动安装程序: {}", e))
    })?;

    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1200));
        handle.exit(0);
    });
    Ok(())
}
