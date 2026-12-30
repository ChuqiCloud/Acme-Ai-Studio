use acme_desktop_core::cache::DiskCache;
use acme_desktop_core::grants::{GrantError, GrantStore};
use acme_desktop_core::handoff::{export_file, import_file};
use acme_desktop_core::update::{verify_artifact_file, verify_manifest, UpdateError, VerifiedArtifact, VerifiedUpdate};
use acme_desktop_core::upload::{base64_decode, base64_encode, plan_upload, sha256_hex};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/// Errors returned across the IPC boundary carry a stable machine code plus a human message.
#[derive(Debug, Serialize)]
struct BridgeError {
    code: String,
    message: String,
}

impl BridgeError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }
}

impl From<GrantError> for BridgeError {
    fn from(error: GrantError) -> Self {
        Self::new(error.code(), format!("{:?}", error))
    }
}

impl From<UpdateError> for BridgeError {
    fn from(error: UpdateError) -> Self {
        Self::new(error.code(), error.to_string())
    }
}

/// P4-05: the update signing key is pinned at build time (`ACME_UPDATE_PUBLIC_KEY`, base64
/// minisign public key). A feed or manifest can never supply or replace its own trust anchor.
const UPDATE_PUBLIC_KEY: &str = match option_env!("ACME_UPDATE_PUBLIC_KEY") {
    Some(key) => key,
    None => "",
};

struct DesktopState {
    grants: Mutex<GrantStore>,
    grants_path: PathBuf,
    cache: Mutex<DiskCache>,
    hits: Mutex<u64>,
    misses: Mutex<u64>,
    evictions: Mutex<u64>,
    instance: Mutex<String>,
    instance_path: PathBuf,
}

/// Accepts only an absolute http(s) instance base URL without a query or fragment; trailing
/// slashes are dropped so request paths can be appended directly. An empty string clears it.
fn normalize_instance_url(raw: &str) -> Result<String, BridgeError> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| BridgeError::new("INVALID_URL", "instance URL must start with http:// or https://"))?;
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() || host.starts_with(':') {
        return Err(BridgeError::new("INVALID_URL", "instance URL needs a host name"));
    }
    if trimmed.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '?' || ch == '#') {
        return Err(BridgeError::new("INVALID_URL", "instance URL contains unsupported characters"));
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
fn instance_get(app: tauri::AppHandle) -> Result<String, BridgeError> {
    let state = state_of(&app)?;
    let value = state.instance.lock().map_err(|_| BridgeError::new("LOCKED", "instance setting is busy"))?;
    Ok(value.clone())
}

#[tauri::command]
fn instance_set(app: tauri::AppHandle, url: String) -> Result<String, BridgeError> {
    let normalized = normalize_instance_url(&url)?;
    let state = state_of(&app)?;
    let mut value = state.instance.lock().map_err(|_| BridgeError::new("LOCKED", "instance setting is busy"))?;
    *value = normalized.clone();
    if let Some(parent) = state.instance_path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| BridgeError::new("IO", error.to_string()))?;
    }
    let payload = serde_json::json!({ "apiBaseUrl": normalized });
    std::fs::write(&state.instance_path, payload.to_string())
        .map_err(|error| BridgeError::new("IO", error.to_string()))?;
    Ok(normalized)
}

fn state_of(app: &tauri::AppHandle) -> Result<tauri::State<'_, DesktopState>, BridgeError> {
    app.try_state::<DesktopState>().ok_or_else(|| BridgeError::new("NOT_READY", "desktop state is not initialised"))
}

/// Opens the native folder picker and grants the chosen directory in one step. The WebView never
/// supplies a path to authorize: only what the user picks in the OS dialog can become a grant.
#[tauri::command]
async fn pick_grant_directory(app: tauri::AppHandle) -> Result<Option<String>, BridgeError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().set_title("选择授权目录").blocking_pick_folder();
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|error| BridgeError::new("INVALID_PATH", error.to_string()))?;
    let state = state_of(&app)?;
    let mut grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    let canonical = grants.grant(&path)?;
    grants.save(&state.grants_path)?;
    Ok(Some(canonical))
}

/// Opens the native file picker and grants read access to exactly that one file (not its folder).
#[tauri::command]
async fn pick_grant_file(app: tauri::AppHandle) -> Result<Option<String>, BridgeError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().set_title("选择要读取的文件").blocking_pick_file();
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|error| BridgeError::new("INVALID_PATH", error.to_string()))?;
    let state = state_of(&app)?;
    let mut grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    let canonical = grants.grant_file(&path)?;
    grants.save(&state.grants_path)?;
    Ok(Some(canonical))
}

#[tauri::command]
fn list_grants(app: tauri::AppHandle) -> Result<Vec<String>, BridgeError> {
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    Ok(grants.roots())
}

#[tauri::command]
fn list_granted_files(app: tauri::AppHandle) -> Result<Vec<String>, BridgeError> {
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    Ok(grants.files())
}

#[tauri::command]
fn revoke_grant(app: tauri::AppHandle, root: String) -> Result<Vec<String>, BridgeError> {
    let state = state_of(&app)?;
    let mut grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    grants.revoke(&root);
    grants.save(&state.grants_path)?;
    Ok(grants.roots())
}

#[derive(Serialize)]
struct GrantListing {
    path: String,
    entries: Vec<acme_desktop_core::grants::Entry>,
}

#[tauri::command]
fn list_granted_directory(app: tauri::AppHandle, path: String) -> Result<GrantListing, BridgeError> {
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    let entries = grants.list(Path::new(&path))?;
    Ok(GrantListing { path, entries })
}

/// Streaming upload bridge: the WebView asks for a file plan, then fetches base64 parts one by
/// one so a large video is never loaded whole into the WebView memory.
#[derive(Serialize)]
struct UploadPlanResponse {
    name: String,
    byte_size: u64,
    chunk_size: u64,
    total_chunks: u64,
    checksum: String,
}

#[tauri::command]
fn plan_granted_upload(app: tauri::AppHandle, path: String) -> Result<UploadPlanResponse, BridgeError> {
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    // Stream the checksum so a large video is never loaded whole just to build the upload plan.
    let (byte_size, checksum) = grants.file_summary(Path::new(&path), acme_desktop_core::upload::MAX_UPLOAD_BYTES)?;
    let plan = plan_upload(byte_size, None).map_err(|code| BridgeError::new(code, "file cannot be uploaded"))?;
    let name = Path::new(&path)
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .ok_or_else(|| BridgeError::new("INVALID_NAME", "file name is missing"))?;
    Ok(UploadPlanResponse {
        name,
        byte_size: plan.byte_size,
        chunk_size: plan.chunk_size,
        total_chunks: plan.total_chunks,
        checksum,
    })
}

#[derive(Serialize)]
struct UploadPartResponse {
    part_no: u64,
    byte_size: u64,
    checksum: String,
    content_base64: String,
}

#[tauri::command]
fn read_granted_upload_part(app: tauri::AppHandle, path: String, part_no: u64, chunk_size: u64, total_chunks: u64) -> Result<UploadPartResponse, BridgeError> {
    if part_no == 0 || part_no > total_chunks || chunk_size == 0 || chunk_size > acme_desktop_core::upload::DEFAULT_CHUNK_BYTES {
        return Err(BridgeError::new("INVALID_PART", "part number or chunk size is out of range"));
    }
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    let offset = (part_no - 1).saturating_mul(chunk_size);
    let (bytes, total, _name) = grants.read_chunk(Path::new(&path), offset, chunk_size)?;
    if total <= offset || bytes.is_empty() {
        return Err(BridgeError::new("INVALID_PART", "part lies beyond the end of the file"));
    }
    let checksum = sha256_hex(&bytes);
    Ok(UploadPartResponse { part_no, byte_size: bytes.len() as u64, checksum, content_base64: base64_encode(&bytes) })
}

/// Writes bytes the WebView received from the server (an export or a downloaded artifact) into
/// a granted directory, verifying the declared checksum before and after the write.
#[tauri::command]
fn write_granted_file(app: tauri::AppHandle, dir: String, name: String, content_base64: String, expected_checksum: Option<String>, overwrite: bool) -> Result<acme_desktop_core::handoff::ExportedFile, BridgeError> {
    let bytes = base64_decode(&content_base64).ok_or_else(|| BridgeError::new("INVALID_BASE64", "content is not valid base64"))?;
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    Ok(export_file(&grants, Path::new(&dir), &name, &bytes, expected_checksum.as_deref(), overwrite)?)
}

#[tauri::command]
fn read_granted_file(app: tauri::AppHandle, path: String) -> Result<acme_desktop_core::handoff::ImportedFile, BridgeError> {
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    Ok(import_file(&grants, Path::new(&path))?)
}

#[tauri::command]
fn read_granted_file_base64(app: tauri::AppHandle, path: String) -> Result<String, BridgeError> {
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    let bytes = grants.read_file(Path::new(&path), acme_desktop_core::handoff::MAX_HANDOFF_IMPORT_BYTES)?;
    Ok(base64_encode(&bytes))
}

#[tauri::command]
fn cache_get(app: tauri::AppHandle, key: String, expected_checksum: Option<String>) -> Result<Option<String>, BridgeError> {
    let state = state_of(&app)?;
    let mut cache = state.cache.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    match cache.get(&key, expected_checksum.as_deref()) {
        Ok(Some(bytes)) => {
            *state.hits.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))? += 1;
            Ok(Some(base64_encode(&bytes)))
        }
        Ok(None) => {
            *state.misses.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))? += 1;
            Ok(None)
        }
        Err(error) => Err(BridgeError::new("CACHE_ERROR", format!("{:?}", error))),
    }
}

#[tauri::command]
fn cache_put(app: tauri::AppHandle, key: String, content_base64: String) -> Result<String, BridgeError> {
    let bytes = base64_decode(&content_base64).ok_or_else(|| BridgeError::new("INVALID_BASE64", "content is not valid base64"))?;
    let state = state_of(&app)?;
    let mut cache = state.cache.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    let mut evictions = state.evictions.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    cache.put(&key, &bytes, &mut evictions).map_err(|error| BridgeError::new("CACHE_ERROR", format!("{:?}", error)))
}

#[tauri::command]
fn cache_stats(app: tauri::AppHandle) -> Result<acme_desktop_core::cache::CacheStats, BridgeError> {
    let state = state_of(&app)?;
    let cache = state.cache.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    let hits = *state.hits.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    let misses = *state.misses.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    let evictions = *state.evictions.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    Ok(cache.stats(hits, misses, evictions))
}

#[tauri::command]
fn cache_clear(app: tauri::AppHandle) -> Result<(), BridgeError> {
    let state = state_of(&app)?;
    let mut cache = state.cache.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))?;
    cache.clear();
    *state.hits.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))? = 0;
    *state.misses.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))? = 0;
    *state.evictions.lock().map_err(|_| BridgeError::new("LOCKED", "cache is busy"))? = 0;
    Ok(())
}

/// The target triple-ish key used in update manifests ("windows-x86_64", "macos-aarch64"...).
fn desktop_target() -> String {
    let os = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        "linux" => "linux",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x86_64",
        "aarch64" => "aarch64",
        other => other,
    };
    format!("{}-{}", os, arch)
}

#[derive(Serialize)]
struct AppVersionResponse {
    version: String,
    target: String,
    platform: String,
}

#[tauri::command]
fn app_version() -> AppVersionResponse {
    AppVersionResponse {
        version: env!("CARGO_PKG_VERSION").to_string(),
        target: desktop_target(),
        platform: std::env::consts::OS.to_string(),
    }
}

/// Verifies a detached minisign signature over an update manifest and resolves the installer
/// entry for this desktop target. Fails closed when no public key was pinned at build time.
#[tauri::command]
fn verify_update_manifest(manifest: String, signature: String) -> Result<VerifiedUpdate, BridgeError> {
    let key = UPDATE_PUBLIC_KEY.trim();
    if key.is_empty() {
        return Err(BridgeError::new(
            "UPDATE_KEY_MISSING",
            "update public key was not pinned at build time (ACME_UPDATE_PUBLIC_KEY)",
        ));
    }
    Ok(verify_manifest(&manifest, &signature, key, &desktop_target(), env!("CARGO_PKG_VERSION"))?)
}

/// Streams a granted installer file through SHA-256 and checks it against the size and digest
/// pinned in the signed manifest. Only files the user granted through the native picker resolve.
#[tauri::command]
fn verify_granted_update_artifact(
    app: tauri::AppHandle,
    path: String,
    expected_sha256: String,
    expected_size: u64,
) -> Result<VerifiedArtifact, BridgeError> {
    let state = state_of(&app)?;
    let grants = state.grants.lock().map_err(|_| BridgeError::new("LOCKED", "grant store is busy"))?;
    let resolved = grants.resolve(Path::new(&path))?;
    Ok(verify_artifact_file(&resolved, &expected_sha256, expected_size)?)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from(".acme-desktop"));
            let grants_path = data_dir.join("grants.json");
            let grants = GrantStore::load(&grants_path);
            let cache = DiskCache::open(&data_dir.join("cache"), 512, 2 * 1024 * 1024 * 1024)
                .map_err(|error| format!("cannot open desktop cache: {:?}", error))?;
            let instance_path = data_dir.join("instance.json");
            let instance = std::fs::read_to_string(&instance_path)
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .and_then(|value| value.get("apiBaseUrl").and_then(|item| item.as_str()).map(|item| item.to_string()))
                .unwrap_or_default();
            app.manage(DesktopState {
                grants: Mutex::new(grants),
                grants_path,
                cache: Mutex::new(cache),
                hits: Mutex::new(0),
                misses: Mutex::new(0),
                evictions: Mutex::new(0),
                instance: Mutex::new(instance),
                instance_path,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_grant_directory,
            pick_grant_file,
            list_grants,
            list_granted_files,
            revoke_grant,
            list_granted_directory,
            plan_granted_upload,
            read_granted_upload_part,
            write_granted_file,
            read_granted_file,
            read_granted_file_base64,
            cache_get,
            cache_put,
            cache_stats,
            cache_clear,
            instance_get,
            instance_set,
            app_version,
            verify_update_manifest,
            verify_granted_update_artifact,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Acme AI Studio desktop shell");
}
