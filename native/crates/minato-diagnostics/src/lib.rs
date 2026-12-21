#![forbid(unsafe_code)]

//! MINATO 4.8.0 — Structural diagnostics engine in Rust.
//!
//! Mirrors `shared/executionDiagnostics.ts` as the native counterpart:
//! - Preserves all 14 canonical diagnosis fields.
//! - Preserves every unknown/future nested field without flattening or dropping.
//! - Sorts execution timelines chronologically with deterministic tie-breaking.
//! - Classifies common errors (including `ERR_VAULT_LOCKED`) without ever touching secrets.

use minato_core::JsonValue;
use minato_security::redact_secrets;
use std::collections::BTreeMap;

pub const CANONICAL_DIAGNOSIS_KEYS: &[&str] = &[
    "errorCode",
    "errorCategory",
    "originModule",
    "affectedStage",
    "originProvider",
    "originModel",
    "canRetryAutomatically",
    "recoveryAttempted",
    "humanSummary",
    "technicalCause",
    "impact",
    "recoveryResult",
    "suggestedAction",
    "rawOriginalError",
];

pub const KNOWN_ENTRY_KEYS: &[&str] = &[
    "id",
    "ownerUid",
    "timestamp",
    "finishedAt",
    "source",
    "runId",
    "sessionId",
    "taskId",
    "agentId",
    "agentName",
    "operation",
    "stage",
    "projectPath",
    "componentOrFile",
    "providerName",
    "modelId",
    "initialProviderName",
    "initialModelId",
    "outcome",
    "status",
    "severity",
    "durationMs",
    "retries",
    "keyRotations",
    "providerSwitches",
    "recovered",
    "originalError",
    "originalErrorCategory",
    "finalError",
    "recoverySummary",
    "diagnosis",
    "timeline",
    "metadata",
];

/// Classifies an error string into a stable diagnostic error code without altering original prose.
pub fn classify_error_code(message: &str, explicit_code: Option<&str>) -> String {
    if let Some(code) = explicit_code {
        let trimmed = code.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let upper = message.to_ascii_uppercase();
    if upper.contains("ERR_VAULT_LOCKED")
        || upper.contains("ZERO-KNOWLEDGE BLOQUEADA")
        || upper.contains("VAULT LOCKED")
    {
        return "ERR_VAULT_LOCKED".to_string();
    }
    if upper.contains("ECONNREFUSED") || upper.contains("CONNECTION REFUSED") {
        return "ERR_CONN_REFUSED".to_string();
    }
    if upper.contains("TIMEOUT") || upper.contains("ETIMEDOUT") {
        return "ERR_TIMEOUT".to_string();
    }
    if upper.contains("RATE LIMIT") || upper.contains("429") {
        return "ERR_RATE_LIMIT".to_string();
    }
    if upper.contains("401") || upper.contains("UNAUTHORIZED") || upper.contains("INVALID API KEY") {
        return "ERR_AUTH".to_string();
    }
    if upper.contains("PATH_TRAVERSAL") || upper.contains("ESCAPES THE ALLOWED") {
        return "ERR_PATH_TRAVERSAL".to_string();
    }
    "ERR_EXECUTION".to_string()
}

/// Chronologically sorts a timeline JSON array using ISO-8601 timestamp lexicographic ordering
/// (stable tie-break by original array index). Non-array inputs return an empty vector.
pub fn sort_timeline_chronologically(timeline: Option<&JsonValue>) -> Vec<JsonValue> {
    let items = match timeline.and_then(|v| v.as_array()) {
        Some(a) if !a.is_empty() => a,
        _ => return Vec::new(),
    };

    let mut indexed: Vec<(usize, String, JsonValue)> = items
        .iter()
        .enumerate()
        .map(|(idx, ev)| {
            let ts = ev
                .get("timestamp")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            (idx, ts, ev.clone())
        })
        .collect();

    indexed.sort_by(|a, b| {
        if !a.1.is_empty() && !b.1.is_empty() {
            let cmp = a.1.cmp(&b.1);
            if cmp != std::cmp::Ordering::Equal {
                return cmp;
            }
        } else if !a.1.is_empty() {
            return std::cmp::Ordering::Less;
        } else if !b.1.is_empty() {
            return std::cmp::Ordering::Greater;
        }
        a.0.cmp(&b.0)
    });

    indexed.into_iter().map(|(_, _, ev)| ev).collect()
}

/// Builds a lossless structured diagnosis summary JSON object for an execution entry.
pub fn build_diagnosis_view(entry: &JsonValue) -> JsonValue {
    let mut out = BTreeMap::new();

    let raw_diag = entry.get("diagnosis").and_then(|v| v.as_object());
    let has_structured = raw_diag.map(|m| !m.is_empty()).unwrap_or(false);

    let mut canonical = BTreeMap::new();
    let mut present_canonical = 0usize;
    for key in CANONICAL_DIAGNOSIS_KEYS {
        if let Some(val) = raw_diag.and_then(|m| m.get(*key)) {
            if !matches!(val, JsonValue::Null) {
                present_canonical += 1;
            }
            canonical.insert((*key).to_string(), val.clone());
        } else {
            canonical.insert((*key).to_string(), JsonValue::Null);
        }
    }

    let mut extra_diag = BTreeMap::new();
    if let Some(diag) = raw_diag {
        for (k, v) in diag {
            if !CANONICAL_DIAGNOSIS_KEYS.contains(&k.as_str()) {
                extra_diag.insert(k.clone(), v.clone());
            }
        }
    }

    let mut extra_entry = BTreeMap::new();
    if let Some(obj) = entry.as_object() {
        for (k, v) in obj {
            if !KNOWN_ENTRY_KEYS.contains(&k.as_str()) {
                extra_entry.insert(k.clone(), v.clone());
            }
        }
    }

    let sorted_timeline = sort_timeline_chronologically(entry.get("timeline"));
    let explicit_code = raw_diag
        .and_then(|m| m.get("errorCode"))
        .and_then(|v| v.as_str());
    let raw_err = raw_diag
        .and_then(|m| m.get("rawOriginalError"))
        .and_then(|v| v.as_str())
        .or_else(|| entry.get("originalError").and_then(|v| v.as_str()))
        .or_else(|| entry.get("finalError").and_then(|v| v.as_str()))
        .unwrap_or("");
    let error_code = classify_error_code(&redact_secrets(raw_err), explicit_code);

    out.insert(
        "hasStructuredDiagnosis".to_string(),
        JsonValue::Bool(has_structured),
    );
    out.insert(
        "canonicalFieldCount".to_string(),
        JsonValue::Number(CANONICAL_DIAGNOSIS_KEYS.len() as f64),
    );
    out.insert(
        "presentCanonicalCount".to_string(),
        JsonValue::Number(present_canonical as f64),
    );
    out.insert("errorCode".to_string(), JsonValue::String(error_code));
    out.insert("canonicalFields".to_string(), JsonValue::Object(canonical));
    out.insert(
        "extraDiagnosisFields".to_string(),
        JsonValue::Object(extra_diag),
    );
    out.insert(
        "extraEntryFields".to_string(),
        JsonValue::Object(extra_entry),
    );
    out.insert("timeline".to_string(), JsonValue::Array(sorted_timeline));
    JsonValue::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use minato_core::parse_json;

    #[test]
    fn classifies_vault_locked_and_preserves_extra_fields() {
        let raw = r#"{
            "id": "exec-1",
            "originalError": "Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2).",
            "diagnosis": {
                "errorCode": "ERR_VAULT_LOCKED",
                "humanSummary": "Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2).",
                "customFutureFlag": { "nested": 42 }
            },
            "futureRootField": "keep-me",
            "timeline": [
                { "timestamp": "2026-12-19T22:32:55Z", "status": "failed", "message": "second" },
                { "timestamp": "2026-12-19T22:32:54Z", "status": "running", "message": "first" }
            ]
        }"#;
        let parsed = parse_json(raw).expect("valid json");
        let view = build_diagnosis_view(&parsed);
        assert_eq!(
            view.get("errorCode").and_then(|v| v.as_str()),
            Some("ERR_VAULT_LOCKED")
        );
        assert_eq!(
            view.get("extraDiagnosisFields")
                .and_then(|v| v.get("customFutureFlag"))
                .and_then(|v| v.get("nested"))
                .and_then(|v| v.as_f64()),
            Some(42.0)
        );
        assert_eq!(
            view.get("extraEntryFields")
                .and_then(|v| v.get("futureRootField"))
                .and_then(|v| v.as_str()),
            Some("keep-me")
        );
        let tl = view.get("timeline").and_then(|v| v.as_array()).unwrap();
        assert_eq!(tl[0].get("message").and_then(|v| v.as_str()), Some("first"));
        assert_eq!(tl[1].get("message").and_then(|v| v.as_str()), Some("second"));
    }
}
