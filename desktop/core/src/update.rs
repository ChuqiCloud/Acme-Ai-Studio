//! P4-05 signed update manifest and installer verification.
//!
//! A self-hosted instance distributes updates as a signed manifest plus the installer file. The
//! manifest is JSON (version, notes, pub_date, per-target artifact url/sha256/size) and carries a
//! detached minisign signature (the same format produced by `minisign` and `tauri signer`). The
//! installer itself is pinned by the SHA-256 and byte size inside the signed manifest, so a
//! tampered manifest, a swapped installer or a downgrade all fail closed before anything runs.
//!
//! Verification is offline and pure: callers pass the pinned public key, which the feed can never
//! choose or replace.

use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

/// Manifests are small JSON documents; anything larger is refused before parsing.
pub const MAX_MANIFEST_BYTES: usize = 256 * 1024;
/// Installers up to 2 GiB are accepted; the size in the manifest must stay within this bound.
pub const MAX_ARTIFACT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const READ_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateError {
    ManifestTooLarge,
    InvalidManifest(String),
    InvalidVersion(String),
    InvalidPublicKey,
    KeyMismatch,
    InvalidSignature,
    UnsupportedPlatform(String),
    ArtifactTooLarge,
    InvalidArtifactExpectation,
    ArtifactSizeMismatch { expected: u64, actual: u64 },
    ArtifactHashMismatch { expected: String, actual: String },
    Io(String),
}

impl UpdateError {
    /// Stable machine code surfaced to the desktop UI (mirrors `BridgeError.code`).
    pub fn code(&self) -> &'static str {
        match self {
            UpdateError::ManifestTooLarge => "UPDATE_MANIFEST_TOO_LARGE",
            UpdateError::InvalidManifest(_) => "UPDATE_MANIFEST_INVALID",
            UpdateError::InvalidVersion(_) => "UPDATE_VERSION_INVALID",
            UpdateError::InvalidPublicKey => "UPDATE_KEY_INVALID",
            UpdateError::KeyMismatch => "UPDATE_KEY_MISMATCH",
            UpdateError::InvalidSignature => "UPDATE_SIGNATURE_INVALID",
            UpdateError::UnsupportedPlatform(_) => "UPDATE_PLATFORM_UNSUPPORTED",
            UpdateError::ArtifactTooLarge => "UPDATE_ARTIFACT_TOO_LARGE",
            UpdateError::InvalidArtifactExpectation => "UPDATE_ARTIFACT_INVALID",
            UpdateError::ArtifactSizeMismatch { .. } => "UPDATE_ARTIFACT_SIZE_MISMATCH",
            UpdateError::ArtifactHashMismatch { .. } => "UPDATE_ARTIFACT_HASH_MISMATCH",
            UpdateError::Io(_) => "UPDATE_IO",
        }
    }
}

impl std::fmt::Display for UpdateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UpdateError::ManifestTooLarge => write!(f, "update manifest exceeds {} bytes", MAX_MANIFEST_BYTES),
            UpdateError::InvalidManifest(reason) => write!(f, "invalid update manifest: {}", reason),
            UpdateError::InvalidVersion(raw) => write!(f, "invalid version: {}", raw),
            UpdateError::InvalidPublicKey => write!(f, "update public key is not a valid minisign key"),
            UpdateError::KeyMismatch => write!(f, "update signature was made with a different key"),
            UpdateError::InvalidSignature => write!(f, "update manifest signature is invalid"),
            UpdateError::UnsupportedPlatform(target) => write!(f, "update manifest has no artifact for {}", target),
            UpdateError::ArtifactTooLarge => write!(f, "update artifact exceeds {} bytes", MAX_ARTIFACT_BYTES),
            UpdateError::InvalidArtifactExpectation => write!(f, "expected artifact sha256 or size is invalid"),
            UpdateError::ArtifactSizeMismatch { expected, actual } => write!(f, "update artifact size mismatch: expected {} bytes, got {}", expected, actual),
            UpdateError::ArtifactHashMismatch { expected, actual } => write!(f, "update artifact sha256 mismatch: expected {}, got {}", expected, actual),
            UpdateError::Io(message) => write!(f, "update artifact read failed: {}", message),
        }
    }
}

impl std::error::Error for UpdateError {}

#[derive(Debug, Clone, Deserialize)]
struct RawManifest {
    version: String,
    #[serde(default)]
    release_tag: Option<String>,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    pub_date: Option<String>,
    platforms: BTreeMap<String, RawPlatform>,
}

#[derive(Debug, Clone, Deserialize)]
struct RawPlatform {
    url: String,
    sha256: String,
    size: u64,
    #[serde(default)]
    version_code: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateArtifact {
    pub url: String,
    pub sha256: String,
    pub size: u64,
    pub version_code: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateManifest {
    pub version: String,
    pub release_tag: Option<String>,
    pub notes: String,
    pub pub_date: Option<String>,
    pub platforms: BTreeMap<String, UpdateArtifact>,
}

/// Result of verifying a signed manifest for one target. Serialized across the desktop IPC bridge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VerifiedUpdate {
    pub current_version: String,
    pub target: String,
    pub version: String,
    pub release_tag: Option<String>,
    pub version_code: Option<u64>,
    pub notes: String,
    pub pub_date: Option<String>,
    pub update_available: bool,
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VerifiedArtifact {
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Version {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<String>,
}

fn parse_number(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if part.len() > 1 && part.starts_with('0') {
        return None;
    }
    part.parse::<u64>().ok()
}

fn valid_identifiers(raw: &str) -> bool {
    !raw.is_empty() && raw.split('.').all(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

fn parse_version(raw: &str) -> Result<Version, UpdateError> {
    let invalid = || UpdateError::InvalidVersion(raw.to_string());
    if raw.is_empty() || raw.len() > 64 || raw.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control()) {
        return Err(invalid());
    }
    let mut plus = raw.split('+');
    let without_build = plus.next().unwrap_or(raw);
    if let Some(build) = plus.next() {
        if plus.next().is_some() || !valid_identifiers(build) {
            return Err(invalid());
        }
    }
    let (core, pre) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return Err(invalid());
    }
    let major = parse_number(parts[0]).ok_or_else(invalid)?;
    let minor = parse_number(parts[1]).ok_or_else(invalid)?;
    let patch = parse_number(parts[2]).ok_or_else(invalid)?;
    let prerelease = match pre {
        None => Vec::new(),
        Some(pre) => {
            if !valid_identifiers(pre) {
                return Err(invalid());
            }
            let mut ids = Vec::new();
            for id in pre.split('.') {
                if id.bytes().all(|b| b.is_ascii_digit()) && parse_number(id).is_none() {
                    return Err(invalid());
                }
                ids.push(id.to_string());
            }
            ids
        }
    };
    Ok(Version { major, minor, patch, prerelease })
}

fn compare_prerelease(left: &[String], right: &[String]) -> Ordering {
    match (left.is_empty(), right.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => {
            for (a, b) in left.iter().zip(right.iter()) {
                let ord = match (a.parse::<u64>(), b.parse::<u64>()) {
                    (Ok(x), Ok(y)) => x.cmp(&y),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => a.cmp(b),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            left.len().cmp(&right.len())
        }
    }
}

fn compare_parsed(left: &Version, right: &Version) -> Ordering {
    left.major
        .cmp(&right.major)
        .then(left.minor.cmp(&right.minor))
        .then(left.patch.cmp(&right.patch))
        .then_with(|| compare_prerelease(&left.prerelease, &right.prerelease))
}

/// Compares two semantic versions; build metadata is ignored and prereleases sort before releases.
pub fn compare_versions(left: &str, right: &str) -> Result<Ordering, UpdateError> {
    Ok(compare_parsed(&parse_version(left)?, &parse_version(right)?))
}

/// Extracts (base_version, is_preview, sequence) from a release tag such as v0.2.5-preview.1.
fn parse_release_tag(tag: &str) -> Option<(String, bool, u64)> {
    let clean = tag.trim().strip_prefix('v').unwrap_or(tag.trim());
    if let Some((base, rest)) = clean.split_once("-preview.") {
        if base.is_empty() || rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        return Some((base.to_string(), true, rest.parse::<u64>().ok()?));
    }
    if clean.is_empty() || !clean.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    Some((clean.to_string(), false, u64::MAX))
}

/// Decides whether latest_version + latest_tag is strictly newer than current_version + current_tag.
/// Native semver wins first; when native versions are identical (e.g. two preview builds of 0.2.5),
/// preview sequence numbers from the release tag break the tie.
pub fn is_newer_release(
    current_version: &str,
    current_tag: Option<&str>,
    latest_version: &str,
    latest_tag: Option<&str>,
) -> Result<bool, UpdateError> {
    let native = compare_versions(latest_version, current_version)?;
    if native != Ordering::Equal {
        return Ok(native == Ordering::Greater);
    }
    let (Some(cur_t), Some(lat_t)) = (current_tag, latest_tag) else {
        return Ok(false);
    };
    let (Some((cur_base, cur_pre, cur_no)), Some((lat_base, lat_pre, lat_no))) = (parse_release_tag(cur_t), parse_release_tag(lat_t)) else {
        return Ok(false);
    };
    if cur_base != lat_base || cur_base != latest_version {
        return Ok(false);
    }
    let ord = match (cur_pre, lat_pre) {
        (true, true) => cur_no.cmp(&lat_no),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => Ordering::Equal,
    };
    Ok(ord == Ordering::Less)
}

fn normalize_sha256(raw: &str) -> Option<String> {
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(raw.to_ascii_lowercase())
}

fn validate_url(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 2048 || raw.trim() != raw {
        return false;
    }
    let lower = raw.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return false;
    }
    !raw.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '<' || c == '>')
}

/// Parses and validates the manifest structure without trusting its signature.
pub fn parse_manifest(json: &str) -> Result<UpdateManifest, UpdateError> {
    if json.len() > MAX_MANIFEST_BYTES {
        return Err(UpdateError::ManifestTooLarge);
    }
    let raw: RawManifest = serde_json::from_str(json).map_err(|error| UpdateError::InvalidManifest(error.to_string()))?;
    parse_version(&raw.version)?;
    if raw.platforms.is_empty() {
        return Err(UpdateError::InvalidManifest("manifest lists no platforms".to_string()));
    }
    let mut platforms = BTreeMap::new();
    for (target, entry) in raw.platforms {
        if target.is_empty() || target.len() > 64 || target.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(UpdateError::InvalidManifest(format!("invalid target name: {}", target)));
        }
        if !validate_url(&entry.url) {
            return Err(UpdateError::InvalidManifest(format!("invalid download url for {}", target)));
        }
        let sha256 = normalize_sha256(&entry.sha256)
            .ok_or_else(|| UpdateError::InvalidManifest(format!("invalid sha256 for {}", target)))?;
        if entry.size == 0 {
            return Err(UpdateError::InvalidManifest(format!("zero size artifact for {}", target)));
        }
        if entry.size > MAX_ARTIFACT_BYTES {
            return Err(UpdateError::ArtifactTooLarge);
        }
        if let Some(vc) = entry.version_code {
            if vc == 0 {
                return Err(UpdateError::InvalidManifest("version_code must be positive".to_string()));
            }
        }
        platforms.insert(target, UpdateArtifact { url: entry.url, sha256, size: entry.size, version_code: entry.version_code });
    }
    Ok(UpdateManifest { version: raw.version, release_tag: raw.release_tag, notes: raw.notes, pub_date: raw.pub_date, platforms })
}

/// Verifies the detached minisign signature over the exact manifest bytes before parsing them,
/// then resolves the artifact for `target` and decides whether `version` is newer than `current_version`.
pub fn verify_manifest(
    manifest_json: &str,
    signature_text: &str,
    public_key_base64: &str,
    target: &str,
    current_version: &str,
) -> Result<VerifiedUpdate, UpdateError> {
    verify_manifest_with_tag(manifest_json, signature_text, public_key_base64, target, current_version, None)
}

/// Same as verify_manifest, additionally aware of the running build's release tag so two preview
/// builds sharing the same native version (0.2.5-preview.1 vs 0.2.5-preview.2) compare by sequence.
pub fn verify_manifest_with_tag(
    manifest_json: &str,
    signature_text: &str,
    public_key_base64: &str,
    target: &str,
    current_version: &str,
    current_tag: Option<&str>,
) -> Result<VerifiedUpdate, UpdateError> {
    if manifest_json.len() > MAX_MANIFEST_BYTES {
        return Err(UpdateError::ManifestTooLarge);
    }
    let public_key = PublicKey::from_base64(public_key_base64.trim()).map_err(|_| UpdateError::InvalidPublicKey)?;
    let signature = Signature::decode(signature_text).map_err(|_| UpdateError::InvalidSignature)?;
    // Accept both pre-hashed (modern) and legacy Ed25519 minisign signatures.
    public_key.verify(manifest_json.as_bytes(), &signature, true).map_err(|error| match error {
        minisign_verify::Error::UnexpectedKeyId => UpdateError::KeyMismatch,
        _ => UpdateError::InvalidSignature,
    })?;
    let manifest = parse_manifest(manifest_json)?;
    let _ = parse_version(current_version)?;
    let artifact = manifest
        .platforms
        .get(target)
        .cloned()
        .ok_or_else(|| UpdateError::UnsupportedPlatform(target.to_string()))?;
    let update_available = is_newer_release(current_version, current_tag, &manifest.version, manifest.release_tag.as_deref())?;
    Ok(VerifiedUpdate {
        current_version: current_version.to_string(),
        target: target.to_string(),
        version: manifest.version,
        release_tag: manifest.release_tag,
        version_code: artifact.version_code,
        notes: manifest.notes,
        pub_date: manifest.pub_date,
        update_available,
        url: artifact.url,
        sha256: artifact.sha256,
        size: artifact.size,
    })
}

fn validate_expectation(expected_sha256: &str, expected_size: u64) -> Result<String, UpdateError> {
    if expected_size == 0 {
        return Err(UpdateError::InvalidArtifactExpectation);
    }
    if expected_size > MAX_ARTIFACT_BYTES {
        return Err(UpdateError::ArtifactTooLarge);
    }
    normalize_sha256(expected_sha256).ok_or(UpdateError::InvalidArtifactExpectation)
}

/// Verifies in-memory installer bytes against the size and SHA-256 pinned in a signed manifest.
pub fn verify_artifact_bytes(bytes: &[u8], expected_sha256: &str, expected_size: u64) -> Result<VerifiedArtifact, UpdateError> {
    let expected = validate_expectation(expected_sha256, expected_size)?;
    let actual_size = bytes.len() as u64;
    if actual_size != expected_size {
        return Err(UpdateError::ArtifactSizeMismatch { expected: expected_size, actual: actual_size });
    }
    let actual = sha256_hex(bytes);
    if actual != expected {
        return Err(UpdateError::ArtifactHashMismatch { expected, actual });
    }
    Ok(VerifiedArtifact { sha256: actual, size: actual_size })
}

/// Streams an installer file through SHA-256 so a large installer is never loaded whole into memory.
pub fn verify_artifact_file(path: &Path, expected_sha256: &str, expected_size: u64) -> Result<VerifiedArtifact, UpdateError> {
    let expected = validate_expectation(expected_sha256, expected_size)?;
    let mut file = File::open(path).map_err(|error| UpdateError::Io(error.to_string()))?;
    let metadata = file.metadata().map_err(|error| UpdateError::Io(error.to_string()))?;
    if !metadata.is_file() {
        return Err(UpdateError::Io("artifact is not a regular file".to_string()));
    }
    if metadata.len() != expected_size {
        return Err(UpdateError::ArtifactSizeMismatch { expected: expected_size, actual: metadata.len() });
    }
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; READ_CHUNK_BYTES];
    let mut total = 0u64;
    loop {
        let read = file.read(&mut buffer).map_err(|error| UpdateError::Io(error.to_string()))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > expected_size {
            return Err(UpdateError::ArtifactSizeMismatch { expected: expected_size, actual: total });
        }
        hasher.update(&buffer[..read]);
    }
    if total != expected_size {
        return Err(UpdateError::ArtifactSizeMismatch { expected: expected_size, actual: total });
    }
    let actual = hex_lower(&hasher.finalize());
    if actual != expected {
        return Err(UpdateError::ArtifactHashMismatch { expected, actual });
    }
    Ok(VerifiedArtifact { sha256: actual, size: total })
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_lower(&hasher.finalize())
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}
