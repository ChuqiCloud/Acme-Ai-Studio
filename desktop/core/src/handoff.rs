use crate::grants::{GrantError, GrantStore};
use crate::upload::sha256_hex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// Editing handoff (剪辑交接):
/// - export: a rendered MP4 / project package is written into a directory the user granted and
///   verified against its checksum after writing, so the editor can open it in an external tool;
/// - import: an external file (for example a re-cut package or an updated script) is read from a
///   granted directory, size-limited and checksummed before it is uploaded back to the studio.
/// Nothing outside the explicitly granted roots can be read or written.

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedFile {
    pub path: String,
    pub byte_size: u64,
    pub checksum: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportedFile {
    pub name: String,
    pub byte_size: u64,
    pub checksum: String,
    pub looks_like_zip: bool,
}

pub const MAX_HANDOFF_IMPORT_BYTES: u64 = 64 * 1024 * 1024;

pub fn export_file(
    grants: &GrantStore,
    dir: &Path,
    file_name: &str,
    bytes: &[u8],
    expected_checksum: Option<&str>,
    overwrite: bool,
) -> Result<ExportedFile, GrantError> {
    if let Some(expected) = expected_checksum {
        if !sha256_hex(bytes).eq_ignore_ascii_case(expected) {
            return Err(GrantError::Io("CHECKSUM_MISMATCH".to_string()));
        }
    }
    let written: PathBuf = grants.write_file(dir, file_name, bytes, overwrite)?;
    let written_bytes = fs::read(&written).map_err(|error| GrantError::Io(error.to_string()))?;
    let checksum = sha256_hex(&written_bytes);
    if checksum != sha256_hex(bytes) {
        return Err(GrantError::Io("WRITE_VERIFICATION_FAILED".to_string()));
    }
    Ok(ExportedFile { path: written.to_string_lossy().to_string(), byte_size: written_bytes.len() as u64, checksum })
}

pub fn import_file(grants: &GrantStore, path: &Path) -> Result<ImportedFile, GrantError> {
    let bytes = grants.read_file(path, MAX_HANDOFF_IMPORT_BYTES)?;
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .ok_or(GrantError::InvalidName)?;
    let checksum = sha256_hex(&bytes);
    let looks_like_zip = bytes.len() >= 4 && bytes[0] == b'P' && bytes[1] == b'K' && (bytes[2] == 3 || bytes[2] == 5);
    Ok(ImportedFile { name, byte_size: bytes.len() as u64, checksum, looks_like_zip })
}
