use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

/// Why a path request was refused. Every variant maps to a short stable code the WebView can show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum GrantError {
    NotADirectory,
    CannotCanonicalize,
    NotGranted,
    EscapesGrant,
    SymlinkRefused,
    InvalidName,
    AlreadyExists,
    TooLarge,
    Io(String),
}

impl GrantError {
    pub fn code(&self) -> &'static str {
        match self {
            GrantError::NotADirectory => "NOT_A_DIRECTORY",
            GrantError::CannotCanonicalize => "CANNOT_CANONICALIZE",
            GrantError::NotGranted => "NOT_GRANTED",
            GrantError::EscapesGrant => "ESCAPES_GRANT",
            GrantError::SymlinkRefused => "SYMLINK_REFUSED",
            GrantError::InvalidName => "INVALID_NAME",
            GrantError::AlreadyExists => "ALREADY_EXISTS",
            GrantError::TooLarge => "TOO_LARGE",
            GrantError::Io(_) => "IO",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    pub byte_size: u64,
}

/// The persisted set of directories the user explicitly picked through the native picker.
/// Only canonical roots are stored; every read or write re-canonicalizes the requested path and
/// checks containment so a symlink or junction cannot widen a grant after the fact.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GrantStore {
    /// Directories the user granted through the native folder picker.
    #[serde(default)]
    roots: Vec<String>,
    /// Individual files the user granted through the native file picker. Read-only on purpose:
    /// importing or uploading a file must not expose its whole parent directory.
    #[serde(default)]
    files: Vec<String>,
}

impl GrantStore {
    pub fn new() -> Self {
        Self { roots: Vec::new(), files: Vec::new() }
    }

    pub fn roots(&self) -> Vec<String> {
        self.roots.clone()
    }

    pub fn files(&self) -> Vec<String> {
        self.files.clone()
    }

    /// Grants one file the user explicitly picked; returns its canonical path.
    pub fn grant_file(&mut self, path: &Path) -> Result<String, GrantError> {
        let canonical = fs::canonicalize(path).map_err(|_| GrantError::CannotCanonicalize)?;
        if canonical.is_dir() {
            return Err(GrantError::NotADirectory);
        }
        let text = canonical.to_string_lossy().to_string();
        if !self.files.iter().any(|item| item == &text) {
            self.files.push(text.clone());
        }
        Ok(text)
    }

    pub fn grant(&mut self, path: &Path) -> Result<String, GrantError> {
        let canonical = fs::canonicalize(path).map_err(|_| GrantError::CannotCanonicalize)?;
        if !canonical.is_dir() {
            return Err(GrantError::NotADirectory);
        }
        let text = canonical.to_string_lossy().to_string();
        if !self.roots.iter().any(|root| root == &text) {
            self.roots.push(text.clone());
        }
        Ok(text)
    }

    pub fn revoke(&mut self, root: &str) -> bool {
        let before = self.roots.len() + self.files.len();
        self.roots.retain(|item| item != root);
        self.files.retain(|item| item != root);
        self.roots.len() + self.files.len() != before
    }

    pub fn is_granted(&self, root: &str) -> bool {
        self.roots.iter().any(|item| item == root) || self.files.iter().any(|item| item == root)
    }

    /// Canonicalizes the requested path and returns it only when it lies inside a granted root.
    pub fn resolve(&self, requested: &Path) -> Result<PathBuf, GrantError> {
        let canonical = fs::canonicalize(requested).map_err(|_| GrantError::CannotCanonicalize)?;
        for root in &self.roots {
            if canonical.starts_with(Path::new(root)) {
                return Ok(canonical);
            }
        }
        for file in &self.files {
            if canonical == Path::new(file) {
                return Ok(canonical);
            }
        }
        if self.roots.is_empty() && self.files.is_empty() {
            Err(GrantError::NotGranted)
        } else {
            Err(GrantError::EscapesGrant)
        }
    }

    pub fn list(&self, requested: &Path) -> Result<Vec<Entry>, GrantError> {
        let dir = self.resolve(requested)?;
        if !dir.is_dir() {
            return Err(GrantError::NotADirectory);
        }
        let mut out = Vec::new();
        let read = fs::read_dir(&dir).map_err(|error| GrantError::Io(error.to_string()))?;
        for item in read {
            let item = item.map_err(|error| GrantError::Io(error.to_string()))?;
            let meta = fs::symlink_metadata(item.path()).map_err(|error| GrantError::Io(error.to_string()))?;
            if meta.file_type().is_symlink() {
                continue;
            }
            out.push(Entry {
                name: item.file_name().to_string_lossy().to_string(),
                is_dir: meta.is_dir(),
                byte_size: if meta.is_dir() { 0 } else { meta.len() },
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    pub fn read_file(&self, requested: &Path, max_bytes: u64) -> Result<Vec<u8>, GrantError> {
        let path = self.resolve(requested)?;
        let meta = fs::symlink_metadata(&path).map_err(|error| GrantError::Io(error.to_string()))?;
        if meta.file_type().is_symlink() {
            return Err(GrantError::SymlinkRefused);
        }
        if meta.is_dir() {
            return Err(GrantError::NotADirectory);
        }
        if meta.len() > max_bytes {
            return Err(GrantError::TooLarge);
        }
        fs::read(&path).map_err(|error| GrantError::Io(error.to_string()))
    }

    /// Returns (byte_size, sha256_hex) of a granted file without loading it whole into memory.
    pub fn file_summary(&self, requested: &Path, max_bytes: u64) -> Result<(u64, String), GrantError> {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let path = self.resolve(requested)?;
        let meta = fs::symlink_metadata(&path).map_err(|error| GrantError::Io(error.to_string()))?;
        if meta.file_type().is_symlink() {
            return Err(GrantError::SymlinkRefused);
        }
        if meta.is_dir() {
            return Err(GrantError::NotADirectory);
        }
        if meta.len() > max_bytes {
            return Err(GrantError::TooLarge);
        }
        let mut file = fs::File::open(&path).map_err(|error| GrantError::Io(error.to_string()))?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; 1024 * 1024];
        let mut total = 0u64;
        loop {
            let read = file.read(&mut buffer).map_err(|error| GrantError::Io(error.to_string()))?;
            if read == 0 {
                break;
            }
            total += read as u64;
            if total > max_bytes {
                return Err(GrantError::TooLarge);
            }
            hasher.update(&buffer[..read]);
        }
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(64);
        for byte in digest {
            hex.push_str(&format!("{:02x}", byte));
        }
        Ok((total, hex))
    }

    /// Writes a new file inside a granted directory. The name must be a single plain component so
    /// traversal through ".." or separators is impossible; an existing target is never overwritten
    /// unless explicitly allowed, and an existing symlink target is always refused.
    pub fn write_file(&self, dir: &Path, name: &str, bytes: &[u8], overwrite: bool) -> Result<PathBuf, GrantError> {
        let canonical_dir = self.resolve(dir)?;
        if !canonical_dir.is_dir() {
            return Err(GrantError::NotADirectory);
        }
        if !is_plain_file_name(name) {
            return Err(GrantError::InvalidName);
        }
        let target = canonical_dir.join(name);
        if let Ok(meta) = fs::symlink_metadata(&target) {
            if meta.file_type().is_symlink() {
                return Err(GrantError::SymlinkRefused);
            }
            if !overwrite {
                return Err(GrantError::AlreadyExists);
            }
        }
        let mut file = fs::File::create(&target).map_err(|error| GrantError::Io(error.to_string()))?;
        file.write_all(bytes).map_err(|error| GrantError::Io(error.to_string()))?;
        Ok(target)
    }


    /// Reads one byte range of a granted file. Used by the desktop upload bridge so a large file
    /// is streamed part by part without ever loading the whole file into the WebView.
    pub fn read_chunk(&self, requested: &Path, offset: u64, length: u64) -> Result<(Vec<u8>, u64, String), GrantError> {
        use std::io::{Read, Seek, SeekFrom};
        let path = self.resolve(requested)?;
        let mut file = fs::File::open(&path).map_err(|error| GrantError::Io(error.to_string()))?;
        let total = file.metadata().map_err(|error| GrantError::Io(error.to_string()))?.len();
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .ok_or(GrantError::InvalidName)?;
        if offset > total {
            return Err(GrantError::Io("OFFSET_OUT_OF_RANGE".to_string()));
        }
        let remaining = total - offset;
        let to_read = remaining.min(length) as usize;
        file.seek(SeekFrom::Start(offset)).map_err(|error| GrantError::Io(error.to_string()))?;
        let mut buffer = vec![0u8; to_read];
        file.read_exact(&mut buffer).map_err(|error| GrantError::Io(error.to_string()))?;
        Ok((buffer, total, name))
    }

    pub fn load(path: &Path) -> Self {
        match fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
            Err(_) => Self::new(),
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), GrantError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| GrantError::Io(error.to_string()))?;
        }
        let text = serde_json::to_string_pretty(self).map_err(|error| GrantError::Io(error.to_string()))?;
        fs::write(path, text).map_err(|error| GrantError::Io(error.to_string()))
    }
}

/// A single, non-empty, non-dot path component without separators or NUL bytes.
pub fn is_plain_file_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." || name.len() > 200 {
        return false;
    }
    if name.contains('/') || name.contains('\\') || name.contains('\0') || name.contains(' ') {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!((components.next(), components.next()), (Some(Component::Normal(_)), None))
}
