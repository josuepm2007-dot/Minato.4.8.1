#![forbid(unsafe_code)]

//! MINATO 4.8.0 — Security utilities in Rust.
//! Strictly read-only / sanitizing: NEVER decrypts, unlocks, or touches Zero-Knowledge Vault keys.

use minato_core::{JsonValue, NativeError};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

const SENSITIVE_KEYS: &[&str] = &[
    "key",
    "apikey",
    "api_key",
    "x-api-key",
    "secret",
    "clientsecret",
    "client_secret",
    "token",
    "accesstoken",
    "access_token",
    "refreshtoken",
    "refresh_token",
    "idtoken",
    "id_token",
    "authorization",
    "password",
    "passphrase",
    "currentpassphrase",
    "newpassphrase",
    "recoverycode",
    "recoverycodecheck",
    "recovery_code",
    "umk",
    "kek",
    "sealedkey",
    "masterkey",
    "wrappedkey",
    "wrappedmasterkey",
    "privatekey",
    "private_key",
    "firebaseapikey",
    "firebase_api_key",
    "serviceaccount",
    "service_account",
    "serviceaccountkey",
];

/// Verifies that `target` resolves strictly within `allowed_root`, blocking `..` traversal.
pub fn confine_path(allowed_root: &Path, target: &Path) -> Result<PathBuf, NativeError> {
    let root_norm = normalize_lexical(allowed_root);
    let candidate = if target.is_absolute() {
        normalize_lexical(target)
    } else {
        normalize_lexical(&root_norm.join(target))
    };

    if candidate == root_norm || candidate.starts_with(&root_norm) {
        Ok(candidate)
    } else {
        Err(NativeError::new(
            "ERR_PATH_TRAVERSAL",
            "Target path escapes the allowed workspace root.",
            false,
        ))
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Redacts concrete secret values while preserving diagnostic prose such as
/// `zk4a10c2` or `"Desbloquéala con tu passphrase o Recovery Code"`.
pub fn redact_secrets(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut text = input.to_string();

    // 1. PEM private key blocks
    text = redact_pem_blocks(&text);
    // 2. Known token/key prefixes
    text = redact_prefixed_token(&text, "sk-", 14, "sk-[REDACTED]");
    text = redact_prefixed_token(&text, "gsk_", 12, "gsk_[REDACTED]");
    text = redact_prefixed_token(&text, "AIza", 20, "AIza[REDACTED]");
    text = redact_prefixed_token(&text, "nvapi-", 14, "nvapi-[REDACTED]");
    text = redact_prefixed_token(&text, "hf_", 14, "hf_[REDACTED]");
    text = redact_prefixed_token(&text, "ghp_", 16, "ghp_[REDACTED]");
    text = redact_prefixed_token(&text, "gho_", 16, "ghp_[REDACTED]");
    text = redact_prefixed_token(&text, "ghu_", 16, "ghp_[REDACTED]");
    text = redact_prefixed_token(&text, "ghs_", 16, "ghp_[REDACTED]");
    text = redact_prefixed_token(&text, "ghr_", 16, "ghp_[REDACTED]");
    text = redact_prefixed_token(&text, "MNTR-", 12, "MNTR-[REDACTED]");
    text = redact_prefixed_token(&text, "enc:v3:", 6, "enc:[REDACTED]");
    text = redact_prefixed_token(&text, "enc:v2:", 6, "enc:[REDACTED]");
    text = redact_prefixed_token(&text, "enc:v1:", 6, "enc:[REDACTED]");
    text = redact_prefixed_token(&text, "enc:w1:", 6, "enc:[REDACTED]");
    text = redact_bearer(&text);
    text = redact_secret_assignments(&text);
    text
}

fn redact_pem_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("-----BEGIN ") {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        if let Some(end_idx) = after.find("PRIVATE KEY-----") {
            let search_from = end_idx + "PRIVATE KEY-----".len();
            if let Some(close_rel) = after[search_from..].find("-----END ") {
                let close_start = search_from + close_rel;
                if let Some(close_end_rel) = after[close_start..].find("PRIVATE KEY-----") {
                    let total_end = close_start + close_end_rel + "PRIVATE KEY-----".len();
                    out.push_str("[REDACTED_PRIVATE_KEY]");
                    rest = &after[total_end..];
                    continue;
                }
            }
        }
        out.push_str("-----BEGIN ");
        rest = &rest[start + "-----BEGIN ".len()..];
    }
    out.push_str(rest);
    out
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.' || b == b'/' || b == b'+' || b == b'='
}

fn redact_prefixed_token(input: &str, prefix: &str, min_tail: usize, replacement: &str) -> String {
    if !input.contains(prefix) {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let pbytes = prefix.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(pbytes) {
            let mut end = i + pbytes.len();
            while end < bytes.len() && is_token_char(bytes[end]) {
                end += 1;
            }
            if end - (i + pbytes.len()) >= min_tail {
                out.push_str(replacement);
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_bearer(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    if !lower.contains("bearer ") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 7 <= bytes.len() && lower.as_bytes()[i..i + 7] == *b"bearer " {
            let mut start = i + 7;
            while start < bytes.len() && bytes[start] == b' ' {
                start += 1;
            }
            let mut end = start;
            while end < bytes.len() && is_token_char(bytes[end]) {
                end += 1;
            }
            if end - start >= 12 {
                out.push_str(&input[i..start]);
                out.push_str("[REDACTED]");
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_secret_assignments(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let keys = [
        "passphrase",
        "password",
        "recovery_code",
        "recoverycode",
        "api_key",
        "apikey",
        "x-api-key",
        "access_token",
        "refresh_token",
        "id_token",
        "client_secret",
        "private_key",
        "firebase_api_key",
    ];
    if !keys.iter().any(|k| lower.contains(k)) {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let mut matched = false;
        for key in &keys {
            let kb = key.as_bytes();
            if i + kb.len() < bytes.len() && &lower.as_bytes()[i..i + kb.len()] == kb {
                let mut pos = i + kb.len();
                if pos < bytes.len() && (bytes[pos] == b'"' || bytes[pos] == b'\'') {
                    pos += 1;
                }
                while pos < bytes.len() && (bytes[pos] == b' ' || bytes[pos] == b'\t') {
                    pos += 1;
                }
                if pos < bytes.len() && (bytes[pos] == b'=' || bytes[pos] == b':') {
                    pos += 1;
                    while pos < bytes.len() && (bytes[pos] == b' ' || bytes[pos] == b'\t') {
                        pos += 1;
                    }
                    if pos < bytes.len() {
                        let val_end = if bytes[pos] == b'"' || bytes[pos] == b'\'' {
                            let q = bytes[pos];
                            let mut e = pos + 1;
                            while e < bytes.len() && bytes[e] != q {
                                e += 1;
                            }
                            if e < bytes.len() {
                                e + 1
                            } else {
                                e
                            }
                        } else {
                            let mut e = pos;
                            while e < bytes.len()
                                && !matches!(
                                    bytes[e],
                                    b' ' | b'\t' | b'\r' | b'\n' | b',' | b';' | b')' | b']' | b'}'
                                )
                            {
                                e += 1;
                            }
                            e
                        };
                        if val_end > pos {
                            out.push_str(&input[i..pos]);
                            out.push_str("[REDACTED]");
                            i = val_end;
                            matched = true;
                            break;
                        }
                    }
                }
            }
        }
        if !matched {
            let ch = input[i..].chars().next().unwrap_or(' ');
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// Recursively sanitizes a JSON value, redacting sensitive keys and token strings
/// while preserving ALL non-secret keys and nested structures.
pub fn sanitize_json_for_export(value: &JsonValue) -> JsonValue {
    match value {
        JsonValue::String(s) => JsonValue::String(redact_secrets(s)),
        JsonValue::Array(items) => {
            JsonValue::Array(items.iter().map(sanitize_json_for_export).collect())
        }
        JsonValue::Object(map) => {
            let mut out = BTreeMap::new();
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if SENSITIVE_KEYS.iter().any(|s| *s == lower) {
                    let is_non_empty = match v {
                        JsonValue::String(s) => !s.is_empty(),
                        JsonValue::Null => false,
                        JsonValue::Bool(b) => *b,
                        _ => true,
                    };
                    out.insert(
                        k.clone(),
                        JsonValue::String(if is_non_empty {
                            "[REDACTED]".to_string()
                        } else {
                            String::new()
                        }),
                    );
                } else {
                    out.insert(k.clone(), sanitize_json_for_export(v));
                }
            }
            JsonValue::Object(out)
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_vault_locked_prose_while_redacting_real_secrets() {
        let prose = "Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2). Desbloquéala con tu passphrase o Recovery Code para recuperar esta credencial intacta. No reemplaces la API Key.";
        let combined = format!(
            "{} | passphrase=\"MySecret123!\" | api_key=sk-proj-SecretValue999999999",
            prose
        );
        let safe = redact_secrets(&combined);
        assert!(safe.contains(prose));
        assert!(!safe.contains("MySecret123!"));
        assert!(!safe.contains("SecretValue999999999"));
    }

    #[test]
    fn blocks_path_traversal() {
        assert!(confine_path(Path::new("/tmp/ws"), Path::new("../../etc/passwd")).is_err());
        assert!(confine_path(Path::new("/tmp/ws"), Path::new("src/index.ts")).is_ok());
    }
}
