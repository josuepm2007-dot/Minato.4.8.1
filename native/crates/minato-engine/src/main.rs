#![forbid(unsafe_code)]

//! MINATO 4.8.0 — `minato-native-engine`
//!
//! Stdio JSON-lines IPC worker adhering to Contract v1.0.0.
//! Supported operations:
//!   - `ping`, `status`, `version`
//!   - `batch_hash_and_inspect_files`
//!   - `diagnose_and_sort_timeline`
//!   - `history_deep_search`
//!   - `history_export_md`
//!   - `history_export_json`
//!   - `redact_and_validate`
//!   - `json_structural_diff`
//!
//! CLI flags: `--version`, `--status`, `--self-test`, `--benchmark`

use minato_core::{
    parse_json, resolve_worker_count, sha256_hex, JsonValue, NativeError, CONTRACT_VERSION,
    ENGINE_VERSION,
};
use minato_diagnostics::build_diagnosis_view;
use minato_files::batch_inspect_files;
use minato_history::{export_json, export_markdown, filter_entries, HistoryFilter};
use minato_security::{redact_secrets, sanitize_json_for_export};
use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::Instant;

fn make_status_payload() -> JsonValue {
    let mut map = BTreeMap::new();
    map.insert("engine".to_string(), JsonValue::String("minato-native-engine".to_string()));
    map.insert("version".to_string(), JsonValue::String(ENGINE_VERSION.to_string()));
    map.insert(
        "contractVersion".to_string(),
        JsonValue::String(CONTRACT_VERSION.to_string()),
    );
    map.insert(
        "workers".to_string(),
        JsonValue::Number(resolve_worker_count(None) as f64),
    );
    map.insert("unsafeCode".to_string(), JsonValue::Bool(false));
    map.insert("externalCrates".to_string(), JsonValue::Number(0.0));
    map.insert(
        "capabilities".to_string(),
        JsonValue::Array(
            [
                "batch_hash_and_inspect_files",
                "diagnose_and_sort_timeline",
                "history_deep_search",
                "history_export_md",
                "history_export_json",
                "redact_and_validate",
                "json_structural_diff",
            ]
            .iter()
            .map(|s| JsonValue::String((*s).to_string()))
            .collect(),
        ),
    );
    JsonValue::Object(map)
}

const MAX_DIFF_DEPTH: usize = 32;
const MAX_DIFF_CHANGES: usize = 1000;

fn json_structural_diff(
    path: &str,
    before: &JsonValue,
    after: &JsonValue,
    changes: &mut Vec<JsonValue>,
) {
    json_structural_diff_inner(path, before, after, changes, 0);
}

fn json_structural_diff_inner(
    path: &str,
    before: &JsonValue,
    after: &JsonValue,
    changes: &mut Vec<JsonValue>,
    depth: usize,
) {
    if depth > MAX_DIFF_DEPTH || changes.len() >= MAX_DIFF_CHANGES {
        return;
    }
    if before == after {
        return;
    }
    match (before, after) {
        (JsonValue::Object(a), JsonValue::Object(b)) => {
            for (k, av) in a {
                if changes.len() >= MAX_DIFF_CHANGES {
                    break;
                }
                let child = if path.is_empty() {
                    k.clone()
                } else {
                    format!("{}.{}", path, k)
                };
                match b.get(k) {
                    None => {
                        let mut c = BTreeMap::new();
                        c.insert("path".to_string(), JsonValue::String(child));
                        c.insert("kind".to_string(), JsonValue::String("removed".to_string()));
                        c.insert("before".to_string(), av.clone());
                        c.insert("after".to_string(), JsonValue::Null);
                        changes.push(JsonValue::Object(c));
                    }
                    Some(bv) => json_structural_diff_inner(&child, av, bv, changes, depth + 1),
                }
            }
            for (k, bv) in b {
                if changes.len() >= MAX_DIFF_CHANGES {
                    break;
                }
                if !a.contains_key(k) {
                    let child = if path.is_empty() {
                        k.clone()
                    } else {
                        format!("{}.{}", path, k)
                    };
                    let mut c = BTreeMap::new();
                    c.insert("path".to_string(), JsonValue::String(child));
                    c.insert("kind".to_string(), JsonValue::String("added".to_string()));
                    c.insert("before".to_string(), JsonValue::Null);
                    c.insert("after".to_string(), bv.clone());
                    changes.push(JsonValue::Object(c));
                }
            }
        }
        _ => {
            let mut c = BTreeMap::new();
            c.insert(
                "path".to_string(),
                JsonValue::String(if path.is_empty() { "$".to_string() } else { path.to_string() }),
            );
            c.insert("kind".to_string(), JsonValue::String("changed".to_string()));
            c.insert("before".to_string(), before.clone());
            c.insert("after".to_string(), after.clone());
            changes.push(JsonValue::Object(c));
        }
    }
}

fn handle_op(op: &str, payload: &JsonValue) -> Result<JsonValue, NativeError> {
    match op {
        "ping" => {
            let mut m = BTreeMap::new();
            m.insert("pong".to_string(), JsonValue::Bool(true));
            m.insert("version".to_string(), JsonValue::String(ENGINE_VERSION.to_string()));
            m.insert(
                "contractVersion".to_string(),
                JsonValue::String(CONTRACT_VERSION.to_string()),
            );
            Ok(JsonValue::Object(m))
        }
        "status" | "version" => Ok(make_status_payload()),
        "batch_hash_and_inspect_files" => {
            let root = payload
                .get("root")
                .and_then(|v| v.as_str())
                .ok_or_else(|| NativeError::new("ERR_BAD_INPUT", "Missing 'root' string.", false))?;
            let paths = payload
                .get("paths")
                .and_then(|v| v.as_array())
                .ok_or_else(|| NativeError::new("ERR_BAD_INPUT", "Missing 'paths' array.", false))?;
            let rels: Vec<String> = paths
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            let max_workers = payload
                .get("maxWorkers")
                .and_then(|v| v.as_f64())
                .map(|n| n.max(1.0) as usize);
            let results = batch_inspect_files(Path::new(root), &rels, max_workers);
            let mut out = BTreeMap::new();
            out.insert(
                "files".to_string(),
                JsonValue::Array(results.iter().map(|f| f.to_json()).collect()),
            );
            out.insert(
                "workersUsed".to_string(),
                JsonValue::Number(resolve_worker_count(max_workers) as f64),
            );
            Ok(JsonValue::Object(out))
        }
        "diagnose_and_sort_timeline" => {
            let entry = payload
                .get("entry")
                .ok_or_else(|| NativeError::new("ERR_BAD_INPUT", "Missing 'entry' object.", false))?;
            Ok(build_diagnosis_view(entry))
        }
        "history_deep_search" => {
            let entries = payload
                .get("entries")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    NativeError::new("ERR_BAD_INPUT", "Missing 'entries' array.", false)
                })?;
            let filter = HistoryFilter::from_json(payload.get("filter"));
            let matched = filter_entries(entries, &filter);
            let mut out = BTreeMap::new();
            out.insert("total".to_string(), JsonValue::Number(matched.len() as f64));
            out.insert("entries".to_string(), JsonValue::Array(matched));
            Ok(JsonValue::Object(out))
        }
        "history_export_md" => {
            let entries = payload
                .get("entries")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    NativeError::new("ERR_BAD_INPUT", "Missing 'entries' array.", false)
                })?;
            let filter = HistoryFilter::from_json(payload.get("filter"));
            let md = export_markdown(entries, &filter);
            let mut out = BTreeMap::new();
            out.insert("markdown".to_string(), JsonValue::String(md));
            Ok(JsonValue::Object(out))
        }
        "history_export_json" => {
            let entries = payload
                .get("entries")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    NativeError::new("ERR_BAD_INPUT", "Missing 'entries' array.", false)
                })?;
            let filter = HistoryFilter::from_json(payload.get("filter"));
            let json = export_json(entries, &filter);
            let mut out = BTreeMap::new();
            out.insert("json".to_string(), JsonValue::String(json));
            Ok(JsonValue::Object(out))
        }
        "redact_and_validate" => {
            if let Some(text) = payload.get("text").and_then(|v| v.as_str()) {
                let mut out = BTreeMap::new();
                out.insert("redacted".to_string(), JsonValue::String(redact_secrets(text)));
                return Ok(JsonValue::Object(out));
            }
            if let Some(val) = payload.get("value") {
                let mut out = BTreeMap::new();
                out.insert("sanitized".to_string(), sanitize_json_for_export(val));
                return Ok(JsonValue::Object(out));
            }
            Err(NativeError::new(
                "ERR_BAD_INPUT",
                "Expected 'text' or 'value' in payload.",
                false,
            ))
        }
        "json_structural_diff" => {
            let before = payload
                .get("before")
                .ok_or_else(|| NativeError::new("ERR_BAD_INPUT", "Missing 'before'.", false))?;
            let after = payload
                .get("after")
                .ok_or_else(|| NativeError::new("ERR_BAD_INPUT", "Missing 'after'.", false))?;
            let mut changes = Vec::new();
            json_structural_diff("", before, after, &mut changes);
            let mut out = BTreeMap::new();
            out.insert("equal".to_string(), JsonValue::Bool(changes.is_empty()));
            out.insert("changeCount".to_string(), JsonValue::Number(changes.len() as f64));
            out.insert("changes".to_string(), JsonValue::Array(changes));
            Ok(JsonValue::Object(out))
        }
        other => Err(NativeError::new(
            "ERR_UNKNOWN_OP",
            format!("Unsupported operation '{}'.", other),
            false,
        )),
    }
}

fn run_self_test() -> Result<(), String> {
    let digest = sha256_hex(b"abc");
    if digest != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
        return Err("SHA-256 self-test failed".to_string());
    }
    let prose = "Bóveda Zero-Knowledge bloqueada (requiere zk4a10c2).";
    let redacted = redact_secrets(&format!("{} api_key=sk-proj-1234567890123456789", prose));
    if !redacted.contains(prose) || redacted.contains("1234567890123456789") {
        return Err("Secret redaction self-test failed".to_string());
    }
    Ok(())
}

fn run_benchmark() {
    let buf_1mb = vec![b'a'; 1024 * 1024];
    let t0 = Instant::now();
    for _ in 0..20 {
        let _ = sha256_hex(&buf_1mb);
    }
    let sha_ms = t0.elapsed().as_secs_f64() * 1000.0 / 20.0;

    let sample_text = "ok api_key=sk-proj-SecretValue99999999999999 zk4a10c2\n".repeat(18000);
    let t1 = Instant::now();
    for _ in 0..5 {
        let _ = redact_secrets(&sample_text);
    }
    let redact_ms = t1.elapsed().as_secs_f64() * 1000.0 / 5.0;

    let mut out = BTreeMap::new();
    out.insert("version".to_string(), JsonValue::String(ENGINE_VERSION.to_string()));
    out.insert("sha256_1MB_avgMs".to_string(), JsonValue::Number(sha_ms));
    out.insert("redactSecrets_1MB_avgMs".to_string(), JsonValue::Number(redact_ms));
    out.insert(
        "workers".to_string(),
        JsonValue::Number(resolve_worker_count(None) as f64),
    );
    println!("{}", JsonValue::Object(out).to_json_string());
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version") {
        println!("minato-native-engine {} (contract {})", ENGINE_VERSION, CONTRACT_VERSION);
        return;
    }
    if args.iter().any(|a| a == "--status") {
        println!("{}", make_status_payload().to_json_string());
        return;
    }
    if args.iter().any(|a| a == "--self-test") {
        match run_self_test() {
            Ok(()) => {
                println!(r#"{{"ok":true,"version":"{}"}}"#, ENGINE_VERSION);
                return;
            }
            Err(e) => {
                eprintln!("{}", e);
                std::process::exit(1);
            }
        }
    }
    if args.iter().any(|a| a == "--benchmark") {
        run_benchmark();
        return;
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut writer = io::BufWriter::new(stdout.lock());

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let started = Instant::now();
        let req = match parse_json(trimmed) {
            Ok(v) => v,
            Err(err) => {
                let mut resp = BTreeMap::new();
                resp.insert("id".to_string(), JsonValue::Null);
                resp.insert("ok".to_string(), JsonValue::Bool(false));
                resp.insert(
                    "contractVersion".to_string(),
                    JsonValue::String(CONTRACT_VERSION.to_string()),
                );
                resp.insert("error".to_string(), err.to_json());
                let _ = writeln!(writer, "{}", JsonValue::Object(resp).to_json_string());
                let _ = writer.flush();
                continue;
            }
        };

        let id = req.get("id").cloned().unwrap_or(JsonValue::Null);
        let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
        let payload = req
            .get("payload")
            .cloned()
            .unwrap_or_else(|| JsonValue::Object(BTreeMap::new()));

        let mut resp = BTreeMap::new();
        resp.insert("id".to_string(), id);
        resp.insert(
            "contractVersion".to_string(),
            JsonValue::String(CONTRACT_VERSION.to_string()),
        );
        match handle_op(op, &payload) {
            Ok(result) => {
                resp.insert("ok".to_string(), JsonValue::Bool(true));
                resp.insert("result".to_string(), result);
            }
            Err(err) => {
                resp.insert("ok".to_string(), JsonValue::Bool(false));
                resp.insert("error".to_string(), err.to_json());
            }
        }
        resp.insert(
            "durationMs".to_string(),
            JsonValue::Number(started.elapsed().as_secs_f64() * 1000.0),
        );
        if writeln!(writer, "{}", JsonValue::Object(resp).to_json_string()).is_err() {
            break;
        }
        if writer.flush().is_err() {
            break;
        }
    }
}
