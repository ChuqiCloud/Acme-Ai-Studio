use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Default part size matches the server's MAX_PART_BYTES (4 MiB).
pub const DEFAULT_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
/// Server's MAX_UPLOAD_BYTES.
pub const MAX_UPLOAD_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadPlan {
    pub byte_size: u64,
    pub chunk_size: u64,
    pub total_chunks: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResumePlan {
    /// Missing part numbers, ascending, 1-based.
    pub missing_parts: Vec<u64>,
    /// Bytes already accepted by the server.
    pub received_bytes: u64,
    pub total_bytes: u64,
}

/// Computes the part plan for a file. chunk_size defaults to 4 MiB and shrinks for small files so
/// a single part carries the whole file; it is never zero and never above the server's cap.
pub fn plan_upload(byte_size: u64, chunk_size: Option<u64>) -> Result<UploadPlan, &'static str> {
    if byte_size == 0 {
        return Err("EMPTY_FILE");
    }
    if byte_size > MAX_UPLOAD_BYTES {
        return Err("TOO_LARGE");
    }
    let chunk = match chunk_size {
        Some(value) if value == 0 || value > DEFAULT_CHUNK_BYTES => return Err("INVALID_CHUNK_SIZE"),
        Some(value) => value,
        None => DEFAULT_CHUNK_BYTES.min(byte_size),
    };
    let total_chunks = (byte_size + chunk - 1) / chunk;
    Ok(UploadPlan { byte_size, chunk_size: chunk, total_chunks })
}

/// Byte length of one part in the plan; the last part may be shorter.
pub fn part_len(plan: &UploadPlan, part_no: u64) -> u64 {
    if part_no == 0 || part_no > plan.total_chunks {
        return 0;
    }
    if part_no < plan.total_chunks {
        plan.chunk_size
    } else {
        plan.byte_size - plan.chunk_size * (plan.total_chunks - 1)
    }
}

/// Reconciles the server's uploaded part list with the plan so an interrupted upload resumes at
/// exactly the missing parts. Unknown part numbers are ignored; duplicates are tolerated.
pub fn resume_plan(plan: &UploadPlan, uploaded_parts: &[u64]) -> ResumePlan {
    let mut present = uploaded_parts.to_vec();
    present.sort_unstable();
    present.dedup();
    let mut missing = Vec::new();
    let mut received = 0u64;
    for part in 1..=plan.total_chunks {
        if present.binary_search(&part).is_ok() {
            received += part_len(plan, part);
        } else {
            missing.push(part);
        }
    }
    ResumePlan { missing_parts: missing, received_bytes: received, total_bytes: plan.byte_size }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

/// Standard base64 with padding, matching what the server's decodeBase64 accepts.
pub fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Decodes standard base64 (ignores ASCII whitespace); returns None on any invalid character or
/// bad padding so a malformed payload from the WebView is refused before touching disk.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    const TABLE: &[u8; 128] = &{
        let mut table = [255u8; 128];
        let mut index = 0usize;
        while index < 64 {
            let ch = match index {
                0..=25 => b'A' + index as u8,
                26..=51 => b'a' + (index - 26) as u8,
                52..=61 => b'0' + (index - 52) as u8,
                62 => b'+',
                _ => b'/',
            };
            table[ch as usize] = index as u8;
            index += 1;
        }
        table
    };
    let cleaned: Vec<u8> = text.bytes().filter(|b| !matches!(b, b' ' | b'\n' | b'\r' | b'\t')).collect();
    if cleaned.is_empty() {
        return Some(Vec::new());
    }
    if cleaned.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    for (chunk_index, chunk) in cleaned.chunks(4).enumerate() {
        let last = chunk_index == cleaned.len() / 4 - 1;
        let pad = chunk.iter().rev().take_while(|b| **b == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return None;
        }
        let mut values = [0u8; 4];
        for (i, byte) in chunk.iter().enumerate() {
            if *byte == b'=' {
                values[i] = 0;
            } else if *byte < 128 && TABLE[*byte as usize] != 255 {
                values[i] = TABLE[*byte as usize];
            } else {
                return None;
            }
        }
        let triple = ((values[0] as u32) << 18) | ((values[1] as u32) << 12) | ((values[2] as u32) << 6) | (values[3] as u32);
        out.push((triple >> 16) as u8);
        if pad < 2 {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if pad < 1 {
            out.push((triple & 0xff) as u8);
        }
    }
    Some(out)
}
