use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Bounded local content cache for previews and pinned artifacts. Keys are validated so a
/// server-provided file id can never escape the cache directory; eviction drops the least
/// recently used entries until both the entry count and byte budget fit. Recency uses a
/// monotonic sequence number rather than a wall clock so ordering stays deterministic when
/// several entries are written within the same millisecond.
#[derive(Debug, Clone)]
pub struct DiskCache {
    root: PathBuf,
    max_entries: usize,
    max_bytes: u64,
    index: BTreeMap<String, CacheEntry>,
    clock: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CacheEntry {
    file_name: String,
    byte_size: u64,
    checksum: String,
    last_used_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct IndexFile {
    entries: BTreeMap<String, CacheEntry>,
    clock: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheStats {
    pub entries: usize,
    pub bytes: u64,
    pub max_entries: usize,
    pub max_bytes: u64,
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CacheError {
    InvalidKey,
    Io(String),
    ChecksumMismatch,
    TooLarge,
}

impl DiskCache {
    pub fn open(root: &Path, max_entries: usize, max_bytes: u64) -> Result<Self, CacheError> {
        fs::create_dir_all(root).map_err(|error| CacheError::Io(error.to_string()))?;
        let mut cache = Self { root: root.to_path_buf(), max_entries, max_bytes, index: BTreeMap::new(), clock: 0 };
        cache.load_index();
        Ok(cache)
    }

    fn index_path(&self) -> PathBuf {
        self.root.join("index.json")
    }

    fn load_index(&mut self) {
        let Ok(text) = fs::read_to_string(self.index_path()) else { return };
        let Ok(parsed) = serde_json::from_str::<IndexFile>(&text) else { return };
        self.clock = parsed.clock.max(parsed.entries.values().map(|entry| entry.last_used_seq).max().unwrap_or(0));
        self.index = parsed.entries;
    }

    fn save_index(&self) {
        let payload = IndexFile { entries: self.index.clone(), clock: self.clock };
        if let Ok(text) = serde_json::to_string_pretty(&payload) {
            let _ = fs::write(self.index_path(), text);
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.clock = self.clock.saturating_add(1);
        self.clock
    }

    pub fn stats(&self, hits: u64, misses: u64, evictions: u64) -> CacheStats {
        CacheStats {
            entries: self.index.len(),
            bytes: self.index.values().map(|entry| entry.byte_size).sum(),
            max_entries: self.max_entries,
            max_bytes: self.max_bytes,
            hits,
            misses,
            evictions,
        }
    }

    pub fn contains(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    /// Returns cached bytes after verifying the key and checksum; updates recency on a hit.
    pub fn get(&mut self, key: &str, expected_checksum: Option<&str>) -> Result<Option<Vec<u8>>, CacheError> {
        let file_name = safe_key(key)?;
        let Some(entry) = self.index.get(key).cloned() else { return Ok(None) };
        let bytes = match fs::read(self.root.join(&file_name)) {
            Ok(bytes) => bytes,
            Err(_) => {
                self.index.remove(key);
                self.save_index();
                return Ok(None);
            }
        };
        // Integrity is checked on every hit: the stored bytes must still hash to the checksum
        // recorded at put time, and the caller's expected checksum (when given) must match it.
        let actual = crate::upload::sha256_hex(&bytes);
        let expected_ok = match expected_checksum {
            Some(expected) => entry.checksum.eq_ignore_ascii_case(expected),
            None => true,
        };
        if !expected_ok || actual != entry.checksum {
            self.index.remove(key);
            let _ = fs::remove_file(self.root.join(&file_name));
            self.save_index();
            return Ok(None);
        }
        self.touch(key);
        Ok(Some(bytes))
    }

    pub fn put(&mut self, key: &str, bytes: &[u8], evictions: &mut u64) -> Result<String, CacheError> {
        let file_name = safe_key(key)?;
        if bytes.len() as u64 > self.max_bytes {
            return Err(CacheError::TooLarge);
        }
        let checksum = crate::upload::sha256_hex(bytes);
        fs::write(self.root.join(&file_name), bytes).map_err(|error| CacheError::Io(error.to_string()))?;
        let seq = self.next_seq();
        self.index.insert(
            key.to_string(),
            CacheEntry { file_name, byte_size: bytes.len() as u64, checksum: checksum.clone(), last_used_seq: seq },
        );
        self.evict(evictions);
        self.save_index();
        Ok(checksum)
    }

    pub fn clear(&mut self) {
        for entry in self.index.values() {
            let _ = fs::remove_file(self.root.join(&entry.file_name));
        }
        self.index.clear();
        self.save_index();
    }

    fn touch(&mut self, key: &str) {
        let seq = self.next_seq();
        if let Some(entry) = self.index.get_mut(key) {
            entry.last_used_seq = seq;
        }
        self.save_index();
    }

    fn evict(&mut self, evictions: &mut u64) {
        loop {
            let total_bytes: u64 = self.index.values().map(|entry| entry.byte_size).sum();
            if self.index.len() <= self.max_entries && total_bytes <= self.max_bytes {
                break;
            }
            let Some(oldest) = self.index.iter().min_by_key(|(_, entry)| entry.last_used_seq).map(|(key, _)| key.clone()) else {
                break;
            };
            if let Some(entry) = self.index.remove(&oldest) {
                let _ = fs::remove_file(self.root.join(entry.file_name));
                *evictions += 1;
            }
        }
    }
}

/// A key is a file id or composite id; only ASCII alphanumerics, dot, dash, colon and underscore
/// are accepted, and a leading dot or ".." is refused.
pub fn safe_key(key: &str) -> Result<String, CacheError> {
    if key.is_empty() || key.len() > 200 || key.starts_with('.') || key.contains("..") {
        return Err(CacheError::InvalidKey);
    }
    if !key.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':' | b'_')) {
        return Err(CacheError::InvalidKey);
    }
    Ok(key.replace(':', "_"))
}
