#![forbid(unsafe_code)]

//! MINATO 4.8.0 — High-throughput history search, filtering, and lossless MD/JSON export.
//!
//! Guarantees:
//! - Zero truncation (exports every matching record regardless of count).
//! - Complete structural diagnosis (14 canonical keys + unknown/future nested fields + timeline).
//! - Full secret redaction preserving diagnostic prose (e.g., `zk4a10c2`).
//! - Respects `ownerUid` isolation filter strictly when provided.

use minato_core::JsonValue;
use minato_diagnostics::{
    build_diagnosis_view, sort_timeline_chronologically, CANONICAL_DIAGNOSIS_KEYS, KNOWN_ENTRY_KEYS,
};
use minato_security::{redact_secrets, sanitize_json_for_export};
use std::collections::BTreeMap;

#[derive(Debug, Default, Clone)]
pub struct HistoryFilter {
    pub owner_uid: Option<String>,
    pub outcome: Option<String>,
    pub status: Option<String>,
    pub severity: Option<String>,
    pub source: Option<String>,
    pub search: Option<String>,
}

impl HistoryFilter {
    pub fn from_json(val: Option<&JsonValue>) -> Self {
        let Some(obj) = val.and_then(|v| v.as_object()) else {
            return Self::default();
        };
        let get_str = |k: &str| {
            obj.get(k)
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        Self {
            owner_uid: get_str("ownerUid"),
            outcome: get_str("outcome"),
            status: get_str("status"),
            severity: get_str("severity"),
            source: get_str("source"),
            search: get_str("search").map(|s| s.to_lowercase()),
        }
    }
}

fn collect_searchable_text(entry: &JsonValue, buf: &mut String) {
    let push_field = |key: &str, out: &mut String| {
        if let Some(s) = entry.get(key).and_then(|v| v.as_str()) {
            out.push_str(s);
            out.push(' ');
        }
    };
    for key in &[
        "id",
        "agentName",
        "operation",
        "stage",
        "projectPath",
        "componentOrFile",
        "providerName",
        "modelId",
        "initialProviderName",
        "initialModelId",
        "runId",
        "sessionId",
        "taskId",
        "originalError",
        "originalErrorCategory",
        "finalError",
        "recoverySummary",
    ] {
        push_field(key, buf);
    }

    if let Some(diag) = entry.get("diagnosis").and_then(|v| v.as_object()) {
        for v in diag.values() {
            match v {
                JsonValue::String(s) => {
                    buf.push_str(s);
                    buf.push(' ');
                }
                JsonValue::Bool(b) => {
                    buf.push_str(if *b { "true " } else { "false " });
                }
                JsonValue::Number(n) => {
                    buf.push_str(&format!("{} ", n));
                }
                JsonValue::Object(_) | JsonValue::Array(_) => {
                    buf.push_str(&v.to_json_string());
                    buf.push(' ');
                }
                JsonValue::Null => {}
            }
        }
    }

    if let Some(tl) = entry.get("timeline").and_then(|v| v.as_array()) {
        for ev in tl {
            for k in &["message", "stage", "status"] {
                if let Some(s) = ev.get(k).and_then(|v| v.as_str()) {
                    buf.push_str(s);
                    buf.push(' ');
                }
            }
        }
    }
}

pub fn entry_matches_filter(entry: &JsonValue, filter: &HistoryFilter) -> bool {
    if let Some(owner) = &filter.owner_uid {
        let entry_owner = entry.get("ownerUid").and_then(|v| v.as_str()).unwrap_or("");
        if entry_owner != owner {
            return false;
        }
    }
    if let Some(outcome) = &filter.outcome {
        if entry.get("outcome").and_then(|v| v.as_str()) != Some(outcome.as_str()) {
            return false;
        }
    }
    if let Some(status) = &filter.status {
        if entry.get("status").and_then(|v| v.as_str()) != Some(status.as_str()) {
            return false;
        }
    }
    if let Some(severity) = &filter.severity {
        if entry.get("severity").and_then(|v| v.as_str()) != Some(severity.as_str()) {
            return false;
        }
    }
    if let Some(source) = &filter.source {
        if entry.get("source").and_then(|v| v.as_str()) != Some(source.as_str()) {
            return false;
        }
    }
    if let Some(needle) = &filter.search {
        let mut hay = String::with_capacity(512);
        collect_searchable_text(entry, &mut hay);
        if !hay.to_lowercase().contains(needle) {
            return false;
        }
    }
    true
}

pub fn filter_entries(entries: &[JsonValue], filter: &HistoryFilter) -> Vec<JsonValue> {
    entries
        .iter()
        .filter(|e| entry_matches_filter(e, filter))
        .cloned()
        .collect()
}

pub fn export_json(entries: &[JsonValue], filter: &HistoryFilter) -> String {
    let matched = filter_entries(entries, filter);
    let mut sanitized_items = Vec::with_capacity(matched.len());
    for raw in &matched {
        let safe = sanitize_json_for_export(raw);
        let mut obj = safe.as_object().cloned().unwrap_or_default();
        let sorted_tl = sort_timeline_chronologically(obj.get("timeline"));
        if !sorted_tl.is_empty() {
            obj.insert("timeline".to_string(), JsonValue::Array(sorted_tl));
        }
        let diag_view = build_diagnosis_view(&JsonValue::Object(obj.clone()));
        obj.insert("structuredDiagnosis".to_string(), diag_view);
        sanitized_items.push(JsonValue::Object(obj));
    }

    let mut root = BTreeMap::new();
    root.insert("schemaVersion".to_string(), JsonValue::String("4.8.0".to_string()));
    root.insert("totalExported".to_string(), JsonValue::Number(sanitized_items.len() as f64));
    root.insert("truncated".to_string(), JsonValue::Bool(false));
    root.insert("entries".to_string(), JsonValue::Array(sanitized_items));
    JsonValue::Object(root).to_json_pretty()
}

fn format_md_value(val: &JsonValue) -> String {
    match val {
        JsonValue::Null => "N/D".to_string(),
        JsonValue::Bool(b) => if *b { "Sí" } else { "No" }.to_string(),
        JsonValue::Number(n) => {
            if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_991.0 {
                format!("{}", *n as i64)
            } else {
                format!("{}", n)
            }
        }
        JsonValue::String(s) => redact_secrets(s),
        other => other.to_json_pretty(),
    }
}

pub fn export_markdown(entries: &[JsonValue], filter: &HistoryFilter) -> String {
    let matched = filter_entries(entries, filter);
    let mut out = String::with_capacity(matched.len().saturating_mul(1024).max(256));
    out.push_str("# HISTORIAL DE MINATO AI STUDIO\n\n");
    out.push_str(&format!("- Total exportado: {}\n", matched.len()));
    out.push_str("- Truncado: No\n\n");

    let mut error_idx = 0usize;
    for raw in &matched {
        let safe = sanitize_json_for_export(raw);
        let outcome = safe.get("outcome").and_then(|v| v.as_str()).unwrap_or("");
        let status = safe.get("status").and_then(|v| v.as_str()).unwrap_or("N/D");
        let is_err = outcome == "failed" || outcome == "blocked" || status == "failed" || status == "blocked";

        let diag = safe.get("diagnosis").and_then(|v| v.as_object());
        let code = diag
            .and_then(|m| m.get("errorCode"))
            .and_then(|v| v.as_str())
            .unwrap_or("N/A");

        if is_err {
            error_idx += 1;
            out.push_str(&format!("## Error {} — {}\n\n", error_idx, code));
        } else {
            let id = safe.get("id").and_then(|v| v.as_str()).unwrap_or("sin-id");
            out.push_str(&format!("## Evento — {}\n\n", id));
        }

        out.push_str("### Información general\n");
        let field = |k: &str| {
            safe.get(k)
                .map(format_md_value)
                .unwrap_or_else(|| "N/D".to_string())
        };
        out.push_str(&format!("- ID: {}\n", field("id")));
        out.push_str(&format!("- Estado: {}\n", status));
        out.push_str(&format!("- Resultado: {}\n", field("outcome")));
        out.push_str(&format!("- Severidad: {}\n", field("severity")));
        out.push_str(&format!("- Origen: {}\n", field("source")));
        out.push_str(&format!("- Operación: {}\n", field("operation")));
        out.push_str(&format!("- Etapa: {}\n", field("stage")));
        out.push_str(&format!(
            "- Proveedor/modelo: {}/{}\n",
            field("providerName"),
            field("modelId")
        ));
        out.push_str(&format!("- Fecha/hora: {}\n", field("timestamp")));
        out.push_str(&format!("- Duración (ms): {}\n\n", field("durationMs")));

        if let Some(d) = diag {
            out.push_str("### Campos técnicos del diagnóstico estructural\n");
            for key in CANONICAL_DIAGNOSIS_KEYS {
                let val_str = d
                    .get(*key)
                    .map(format_md_value)
                    .unwrap_or_else(|| "N/D".to_string());
                out.push_str(&format!("- {}: {}\n", key, val_str));
            }
            for (k, v) in d {
                if !CANONICAL_DIAGNOSIS_KEYS.contains(&k.as_str()) {
                    out.push_str(&format!("- {}: {}\n", k, format_md_value(v)));
                }
            }
            out.push('\n');
        }

        if let Some(obj) = safe.as_object() {
            let extra_root: Vec<(&String, &JsonValue)> = obj
                .iter()
                .filter(|(k, _)| !KNOWN_ENTRY_KEYS.contains(&k.as_str()))
                .collect();
            if !extra_root.is_empty() {
                out.push_str("### Evidencia adicional\n");
                for (k, v) in extra_root {
                    out.push_str(&format!("- {}: {}\n", k, format_md_value(v)));
                }
                out.push('\n');
            }
        }

        let tl = sort_timeline_chronologically(safe.get("timeline"));
        if !tl.is_empty() {
            out.push_str("### Línea de tiempo de ejecución\n");
            for ev in &tl {
                let ts = ev.get("timestamp").and_then(|v| v.as_str()).unwrap_or("N/D");
                let st = ev.get("status").and_then(|v| v.as_str()).unwrap_or("N/D");
                let stage = ev.get("stage").and_then(|v| v.as_str()).unwrap_or("-");
                let msg = ev.get("message").and_then(|v| v.as_str()).unwrap_or("");
                out.push_str(&format!("- {} — {} — [{}] — {}\n", ts, st, stage, msg));
            }
            out.push('\n');
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use minato_core::parse_json;

    #[test]
    fn exports_full_diagnosis_without_truncation() {
        let mut entries = Vec::new();
        for i in 0..520 {
            let raw = format!(
                r#"{{"id":"e-{}","ownerUid":"u1","outcome":"failed","status":"failed","severity":"critical_error","diagnosis":{{"errorCode":"ERR_VAULT_LOCKED","rawOriginalError":"Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2).","extraNote":"note-{}"}},"timeline":[{{"timestamp":"2026-12-19T22:32:54Z","status":"failed","stage":"unseal_sealedKey","message":"msg-{}"}}]}}"#,
                i, i, i
            );
            entries.push(parse_json(&raw).unwrap());
        }
        let filter = HistoryFilter {
            owner_uid: Some("u1".to_string()),
            ..Default::default()
        };
        let md = export_markdown(&entries, &filter);
        assert!(md.contains("Total exportado: 520"));
        assert!(md.contains("Error 520 — ERR_VAULT_LOCKED"));
        assert!(md.contains("zk4a10c2"));
        assert!(md.contains("note-519"));
        let json_out = export_json(&entries, &filter);
        assert!(json_out.contains("\"totalExported\": 520"));
        assert!(json_out.contains("\"truncated\": false"));
    }
}
