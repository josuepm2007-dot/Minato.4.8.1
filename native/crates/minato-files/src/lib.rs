#![forbid(unsafe_code)]

//! MINATO 4.8.0 — Batch file hashing, metadata extraction, and change detection.

use minato_core::{map_bounded, JsonValue, NativeError, Sha256};
use minato_security::confine_path;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

const STREAM_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct FileInspection {
    pub relative_path: String,
    pub exists: bool,
    pub size_bytes: u64,
    pub sha256: Option<String>,
    pub modified_ms: Option<u64>,
    pub error: Option<String>,
}

impl FileInspection {
    pub fn to_json(&self) -> JsonValue {
        let mut map = BTreeMap::new();
        map.insert("path".to_string(), JsonValue::String(self.relative_path.clone()));
        map.insert("exists".to_string(), JsonValue::Bool(self.exists));
        map.insert("sizeBytes".to_string(), JsonValue::Number(self.size_bytes as f64));
        map.insert(
            "sha256".to_string(),
            match &self.sha256 {
                Some(h) => JsonValue::String(h.clone()),
                None => JsonValue::Null,
            },
        );
        map.insert(
            "modifiedMs".to_string(),
            match self.modified_ms {
                Some(m) => JsonValue::Number(m as f64),
                None => JsonValue::Null,
            },
        );
        map.insert(
            "error".to_string(),
            match &self.error {
                Some(e) => JsonValue::String(e.clone()),
                None => JsonValue::Null,
            },
        );
        JsonValue::Object(map)
    }
}

/// Computes SHA-256 of a file using a fixed 64 KiB streaming buffer (low RAM footprint).
pub fn hash_file_streaming(path: &Path) -> Result<(u64, String, Option<u64>), NativeError> {
    let meta = std::fs::metadata(path).map_err(|e| {
        NativeError::new("ERR_FILE_STAT", format!("Cannot stat file: {}", e), false)
    })?;
    if !meta.is_file() {
        return Err(NativeError::new("ERR_NOT_FILE", "Target path is not a regular file.", false));
    }
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);

    let mut file = File::open(path).map_err(|e| {
        NativeError::new("ERR_FILE_OPEN", format!("Cannot open file: {}", e), false)
    })?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total: u64 = 0;

    loop {
        let n = file.read(&mut buf).map_err(|e| {
            NativeError::new("ERR_FILE_READ", format!("Read error: {}", e), false)
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }

    Ok((total, hasher.finalize_hex(), modified_ms))
}

/// Inspects a batch of relative paths strictly confined inside `root` using bounded concurrency.
pub fn batch_inspect_files(
    root: &Path,
    relative_paths: &[String],
    max_workers: Option<usize>,
) -> Vec<FileInspection> {
    map_bounded(relative_paths, max_workers, |rel| {
        let confined = match confine_path(root, Path::new(rel)) {
            Ok(p) => p,
            Err(err) => {
                return FileInspection {
                    relative_path: rel.clone(),
                    exists: false,
                    size_bytes: 0,
                    sha256: None,
                    modified_ms: None,
                    error: Some(err.message),
                };
            }
        };

        if !confined.exists() {
            return FileInspection {
                relative_path: rel.clone(),
                exists: false,
                size_bytes: 0,
                sha256: None,
                modified_ms: None,
                error: Some("File not found".to_string()),
            };
        }

        match hash_file_streaming(&confined) {
            Ok((size_bytes, digest, modified_ms)) => FileInspection {
                relative_path: rel.clone(),
                exists: true,
                size_bytes,
                sha256: Some(digest),
                modified_ms,
                error: None,
            },
            Err(err) => FileInspection {
                relative_path: rel.clone(),
                exists: true,
                size_bytes: 0,
                sha256: None,
                modified_ms: None,
                error: Some(err.message),
            },
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_in_batch() {
        let res = batch_inspect_files(Path::new("/tmp"), &["../../etc/passwd".to_string()], Some(1));
        assert_eq!(res.len(), 1);
        assert!(!res[0].exists);
        assert!(res[0].error.is_some());
    }
}
