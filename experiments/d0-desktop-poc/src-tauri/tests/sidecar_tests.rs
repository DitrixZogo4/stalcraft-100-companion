use serde_json::{json, Value};
use stalcraft_companion_lib::sidecar::{
    check_request_size, sanitize_sidecar_line, validate_shutdown_ack, RpcError, SidecarManager,
    MAX_IPC_BYTES,
};
use stalcraft_companion_lib::{finish_prepared_install, PreparedUpdate};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

/// Fake sidecar for supervisor/IPC tests: same JSONL protocol as production,
/// plus deliberate protocol violations for the bounded stdout parser tests.
const FAKE_SIDECAR: &str = r#"
import readline from "node:readline";
const MAX = 4 * 1024 * 1024;
const dbIndex = process.argv.indexOf("--db");
const dbPath = dbIndex >= 0 ? process.argv[dbIndex + 1] : null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
send({ type: "ready", protocol: 1, pid: process.pid, dbPath });
let counter = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  // Fake sidecar diagnostics include an unexpected secret field that must be stripped by the Rust sanitizer.
  console.error(JSON.stringify({ level: "info", event: "fake_rpc", method: req.method, secret: "RUSTLOG_SECRET_STDERR" }));
  if (req.method === "echo") {
    counter += 1;
    send({ id: req.id, ok: true, result: { method: req.method, params: req.params, counter, pid: process.pid } });
  } else if (req.method === "fail") {
    send({ id: req.id, ok: false, error: { code: "CONSTRAINT_VIOLATION", message: "boom", details: { constraint: "fake_constraint" } } });
  } else if (req.method === "crash") {
    process.exit(7);
  } else if (req.method === "hang") {
    /* never answer */
  } else if (req.method === "raw_stdout_oversize") {
    process.stdout.write("S".repeat(MAX + 4096)); // no LF, never completes
  } else if (req.method === "raw_stdout_bad_json") {
    process.stdout.write("{\"secret\":\"RUSTLOG_SECRET_BADJSON\",\n");
  } else if (req.method === "raw_stdout_unexpected") {
    process.stdout.write("{\"hello\":\"RUSTLOG_SECRET_UNEXPECTED\"}\n");
  } else {
    send({ id: req.id, ok: false, error: { code: "METHOD_NOT_FOUND", message: `unknown method: ${req.method}` } });
  }
});
rl.on("close", () => {
  send({
    type: "shutdown_complete",
    ok: true,
    reason: "stdin_end",
    dbClosed: true,
    rolledBack: false,
    rollbackAttempted: false,
    rollbackSucceeded: false,
    checkpointed: true,
    drained: true,
    checkpoint: { busy: 0, log: 0, checkpointed: 0 },
    closeError: null,
    rollbackError: null,
    checkpointError: null,
    errors: [],
    actorOk: true
  });
  setTimeout(() => process.exit(0), 20);
});
"#;

/// Fake sidecar whose `shutdown_complete` payload is substituted per test.
const FAKE_ACK_SIDECAR_TEMPLATE: &str = r#"
import readline from "node:readline";
const ack = __ACK__;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
send({ type: "ready", protocol: 1, pid: process.pid });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "echo") send({ id: req.id, ok: true, result: { pid: process.pid } });
});
rl.on("close", () => {
  send({ type: "shutdown_complete", ...ack });
  setTimeout(() => process.exit(ack && ack.ok === true ? 0 : 1), 25);
});
"#;

/// Fake sidecar that ignores stdin EOF and never confirms shutdown.
const FAKE_NO_ACK_SIDECAR: &str = r#"
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
send({ type: "ready", protocol: 1, pid: process.pid });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "echo") send({ id: req.id, ok: true, result: { pid: process.pid } });
});
setInterval(() => {}, 1000);
"#;

fn node_bin() -> String {
    std::env::var("D0B_NODE_BIN")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "node".to_string())
}

fn expect_rpc_err(result: Result<Value, RpcError>) -> RpcError {
    match result {
        Ok(value) => panic!("expected RPC error, got value: {value}"),
        Err(error) => error,
    }
}

fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut predicate: F) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        thread::sleep(Duration::from_millis(25));
    }
    predicate()
}

#[test]
fn fake_sidecar_rpc_roundtrip_shutdown_confirmation_and_error_shapes() {
    let temp = tempfile::tempdir().expect("tempdir");
    let entry = temp.path().join("fake-sidecar.mjs");
    fs::write(&entry, FAKE_SIDECAR).expect("write fake sidecar");
    let db = temp.path().join("fake.sqlite");
    let manager = Arc::new(
        SidecarManager::new(node_bin(), entry, Some(db.clone()), Some(temp.path().to_path_buf()))
            .with_log_dir(Some(temp.path().join("logs"))),
    );

    let status = manager.start().expect("fake sidecar should start");
    assert_eq!(status.state, "running");
    assert!(status.pid.is_some());
    assert_eq!(status.restarts, 0);
    assert_eq!(status.db_path.as_deref(), Some(db.to_string_lossy().as_ref()));

    let echo = manager.rpc("echo", json!({ "value": 1 })).expect("echo should succeed");
    assert_eq!(echo["method"], "echo");
    assert_eq!(echo["params"]["value"], 1);
    assert_eq!(echo["counter"], 1);
    assert_eq!(echo["pid"], status.pid.unwrap());

    let failure = expect_rpc_err(manager.rpc("fail", json!({})));
    assert_eq!(failure.code, "CONSTRAINT_VIOLATION");
    assert_eq!(failure.message, "boom");
    assert_eq!(
        failure.details.as_ref().and_then(|d| d.get("constraint")).and_then(Value::as_str),
        Some("fake_constraint")
    );
    assert_eq!(expect_rpc_err(manager.rpc("no.such.method", json!({}))).code, "METHOD_NOT_FOUND");
    assert_eq!(expect_rpc_err(manager.rpc("", json!({}))).code, "INVALID_REQUEST");
    assert_eq!(expect_rpc_err(manager.rpc("echo", json!([1, 2, 3]))).code, "INVALID_REQUEST");

    manager.shutdown();
    let stopped = manager.status();
    assert_eq!(stopped.state, "stopped");
    assert!(stopped.pid.is_none());
    assert!(manager.shutdown_confirmed(), "fake sidecar confirmed shutdown");
    let info = manager.last_shutdown().expect("shutdown_complete frame captured");
    assert_eq!(info["dbClosed"], true);
    assert_eq!(info["checkpointed"], true);
    // Shutdown is idempotent; new RPCs are rejected immediately.
    manager.shutdown();
    assert_eq!(manager.status().state, "stopped");
    let after = expect_rpc_err(manager.rpc("echo", json!({})));
    assert_eq!(after.code, "SHUTTING_DOWN");
}

#[test]
fn fake_sidecar_crash_fails_pending_and_restarts_with_backoff() {
    let temp = tempfile::tempdir().unwrap();
    let entry = temp.path().join("fake-sidecar.mjs");
    fs::write(&entry, FAKE_SIDECAR).unwrap();
    let manager = Arc::new(SidecarManager::new(
        node_bin(),
        entry,
        Some(temp.path().join("crash.sqlite")),
        Some(temp.path().to_path_buf()),
    ));
    let first = manager.start().expect("start");
    let first_pid = first.pid.expect("pid");

    let crash_error = expect_rpc_err(manager.rpc("crash", json!({})));
    assert!(
        matches!(
            crash_error.code.as_str(),
            "SIDECAR_EXITED" | "SIDECAR_WRITE_FAILED" | "SIDECAR_TIMEOUT"
        ),
        "unexpected crash error: {crash_error:?}"
    );
    let restarted = wait_until(Duration::from_secs(8), || {
        let status = manager.status();
        status.state == "running" && status.pid.is_some() && status.pid != Some(first_pid) && status.restarts >= 1
    });
    assert!(restarted, "sidecar did not restart in time; status={:?}", manager.status());
    let second_pid = manager.status().pid.unwrap();
    assert_ne!(second_pid, first_pid, "restart must spawn a new process");
    let echo = manager.rpc("echo", json!({ "after": "restart" })).expect("echo after restart");
    assert_eq!(echo["pid"], second_pid);
    assert_eq!(echo["counter"], 1);
    manager.shutdown();
    assert_eq!(manager.status().state, "stopped");
}

#[test]
fn fake_sidecar_missing_entry_and_missing_node_fail_cleanly() {
    let temp = tempfile::tempdir().unwrap();
    let missing_entry = temp.path().join("does-not-exist.mjs");
    let manager = SidecarManager::new(
        node_bin(),
        missing_entry,
        Some(temp.path().join("missing.sqlite")),
        Some(temp.path().to_path_buf()),
    );
    let error = manager.start().expect_err("start must fail");
    assert!(
        matches!(
            error.code.as_str(),
            "SIDECAR_EXITED" | "SIDECAR_READY_TIMEOUT" | "SIDECAR_SPAWN_FAILED"
        ),
        "unexpected start error: {error:?}"
    );
    assert_eq!(manager.status().state, "failed");
    assert!(manager.status().pid.is_none());
    let retry = expect_rpc_err(manager.rpc("echo", json!({})));
    assert_ne!(retry.code, "INTERNAL_ERROR");
    manager.shutdown();

    let entry = temp.path().join("fake.mjs");
    fs::write(&entry, FAKE_SIDECAR).unwrap();
    let bad_bin = temp.path().join("no-such-node-binary");
    let broken = Arc::new(SidecarManager::new(
        bad_bin.to_string_lossy().to_string(),
        entry,
        Some(temp.path().join("broken.sqlite")),
        None,
    ));
    let spawn_error = broken.start().expect_err("spawn must fail");
    assert_eq!(spawn_error.code, "SIDECAR_SPAWN_FAILED");
    assert_eq!(broken.status().state, "failed");
    broken.shutdown();
}

#[test]
fn request_size_limit_is_checked_before_sending_and_boundary_is_exact() {
    assert!(check_request_size(MAX_IPC_BYTES).is_ok(), "exactly 4 MiB must be allowed");
    let too_big = check_request_size(MAX_IPC_BYTES + 1).expect_err("4 MiB + 1 must be rejected");
    assert_eq!(too_big.code, "REQUEST_TOO_LARGE");
    assert_eq!(
        too_big.details.as_ref().and_then(|d| d.get("bytes")).and_then(Value::as_u64),
        Some((MAX_IPC_BYTES + 1) as u64)
    );
    assert_eq!(
        too_big.details.as_ref().and_then(|d| d.get("limit")).and_then(Value::as_u64),
        Some(MAX_IPC_BYTES as u64)
    );

    let temp = tempfile::tempdir().unwrap();
    let entry = temp.path().join("fake-sidecar.mjs");
    fs::write(&entry, FAKE_SIDECAR).unwrap();
    let manager = Arc::new(SidecarManager::new(
        node_bin(),
        entry,
        Some(temp.path().join("limit.sqlite")),
        Some(temp.path().to_path_buf()),
    ));
    manager.start().expect("start");
    let huge_params = json!({ "pad": "a".repeat(MAX_IPC_BYTES) });
    let error = expect_rpc_err(manager.rpc("echo", huge_params));
    assert_eq!(error.code, "REQUEST_TOO_LARGE", "Rust must reject before sending to sidecar");
    assert!(error.message.contains(&MAX_IPC_BYTES.to_string()));
    // The oversized request never reached the fake sidecar: its counter is still untouched.
    let echo = manager.rpc("echo", json!({ "after": "too-large" })).expect("echo");
    assert_eq!(echo["counter"], 1, "oversized request must not be transmitted");
    manager.shutdown();
}

#[test]
fn bounded_stdout_parser_rejects_oversized_and_malformed_lines_and_restarts_without_logging_content() {
    let temp = tempfile::tempdir().unwrap();
    let entry = temp.path().join("fake-sidecar.mjs");
    fs::write(&entry, FAKE_SIDECAR).unwrap();
    let log_dir = temp.path().join("logs");
    let manager = Arc::new(
        SidecarManager::new(
            node_bin(),
            entry,
            Some(temp.path().join("protocol.sqlite")),
            Some(temp.path().to_path_buf()),
        )
        .with_log_dir(Some(log_dir.clone())),
    );
    let first_pid = manager.start().expect("start").pid.expect("pid");

    // 1) Oversized stdout line without LF: parser must stop at the limit, fail pending, restart.
    let oversize_err = expect_rpc_err(manager.rpc("raw_stdout_oversize", json!({})));
    assert_eq!(oversize_err.code, "SIDECAR_PROTOCOL_ERROR");
    assert_eq!(
        oversize_err.details.as_ref().and_then(|d| d.get("stage")).and_then(Value::as_str),
        Some("stdout_line_limit")
    );
    assert_eq!(
        oversize_err.details.as_ref().and_then(|d| d.get("limit")).and_then(Value::as_u64),
        Some(MAX_IPC_BYTES as u64)
    );
    assert!(
        wait_until(Duration::from_secs(8), || {
            let status = manager.status();
            status.state == "running" && status.pid != Some(first_pid) && status.restarts >= 1
        }),
        "sidecar did not restart after protocol violation: {:?}",
        manager.status()
    );
    assert_eq!(manager.rpc("echo", json!({ "after": "oversize" })).expect("echo")["counter"], 1);

    // 2) Invalid JSON stdout line containing a secret: structured error, no secret in logs.
    let bad_json_err = expect_rpc_err(manager.rpc("raw_stdout_bad_json", json!({})));
    assert_eq!(bad_json_err.code, "SIDECAR_PROTOCOL_ERROR");
    assert_eq!(
        bad_json_err.details.as_ref().and_then(|d| d.get("stage")).and_then(Value::as_str),
        Some("stdout_invalid_json")
    );
    assert!(wait_until(Duration::from_secs(8), || {
        let status = manager.status();
        status.state == "running" && status.restarts >= 2
    }));
    assert_eq!(manager.rpc("echo", json!({ "after": "bad-json" })).expect("echo")["counter"], 1);

    // 3) Valid JSON stdout line that is not a protocol message (has a secret too).
    let unexpected_err = expect_rpc_err(manager.rpc("raw_stdout_unexpected", json!({})));
    assert_eq!(unexpected_err.code, "SIDECAR_PROTOCOL_ERROR");
    assert_eq!(
        unexpected_err.details.as_ref().and_then(|d| d.get("stage")).and_then(Value::as_str),
        Some("stdout_unexpected_message")
    );
    assert!(wait_until(Duration::from_secs(8), || {
        let status = manager.status();
        status.state == "running" && status.restarts >= 3
    }));
    // 4) RPC params with a unique secret must never appear in logs either.
    let secret = "RUSTLOG_SECRET_PARAM_42";
    let echo = manager.rpc("echo", json!({ "secret": secret })).expect("echo with secret");
    assert_eq!(echo["params"]["secret"], secret, "response itself is returned to the caller");
    manager.shutdown();
    assert!(manager.shutdown_confirmed());

    let app_log = fs::read_to_string(log_dir.join("app.log")).expect("app.log exists");
    let sidecar_log = fs::read_to_string(log_dir.join("sidecar.log")).expect("sidecar.log exists");
    for log_text in [&app_log, &sidecar_log] {
        assert!(!log_text.contains("RUSTLOG_SECRET_BADJSON"), "unexpected stdout content leaked to logs");
        assert!(!log_text.contains("RUSTLOG_SECRET_UNEXPECTED"), "unexpected stdout content leaked to logs");
        assert!(!log_text.contains("RUSTLOG_SECRET_STDERR"), "unexpected stderr field leaked to logs");
        assert!(!log_text.contains(secret), "RPC params leaked to logs");
        assert!(!log_text.contains("SSSSSSSS"), "oversized stdout payload leaked to logs");
    }
    for line in app_log.lines().chain(sidecar_log.lines()) {
        let parsed: Value = serde_json::from_str(line).expect("log line must be JSON metadata");
        assert!(parsed.is_object());
    }
    let app_events: Vec<String> = app_log
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|value| value.get("event").and_then(Value::as_str).map(str::to_string))
        .collect();
    assert!(app_events.iter().any(|event| event == "ipc_protocol_violation"));
    assert!(app_events.iter().any(|event| event == "sidecar_shutdown_complete"));
    assert!(app_log.contains("stdout_line_limit"));
    assert!(app_log.contains("stdout_invalid_json"));
}

#[test]
fn shutdown_respects_confirmation_and_kills_only_after_budget() {
    let temp = tempfile::tempdir().unwrap();
    let entry = temp.path().join("fake-no-ack.mjs");
    fs::write(&entry, FAKE_NO_ACK_SIDECAR).unwrap();
    let manager = Arc::new(
        SidecarManager::new(
            node_bin(),
            entry,
            Some(temp.path().join("noack.sqlite")),
            Some(temp.path().to_path_buf()),
        )
        .with_shutdown_budget(Duration::from_millis(350))
        .with_log_dir(Some(temp.path().join("logs"))),
    );
    manager.start().expect("start");
    let started = Instant::now();
    manager.shutdown();
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(250),
        "must wait for the confirmation until the budget expires (elapsed {elapsed:?})"
    );
    assert!(elapsed < Duration::from_secs(3), "must not wait beyond the grace budget");
    assert!(!manager.shutdown_confirmed());
    assert!(!manager.shutdown_rejected());
    assert!(manager.last_shutdown().is_none());
    assert_eq!(manager.status().state, "shutdown_failed");
    assert!(manager.status().pid.is_none());
    let app_log = fs::read_to_string(temp.path().join("logs").join("app.log")).unwrap();
    assert!(app_log.contains("forcedKill"));
    assert!(!app_log.contains("\"event\":\"sidecar_shutdown_complete\""));
}

#[test]
fn sanitize_sidecar_line_keeps_only_allowlisted_metadata() {
    let raw = r#"{"level":"info","event":"rpc","method":"guides.createDraft","id":7,"ok":true,"durationMs":1.5,"secret":"SANITIZE_SECRET","params":{"note":"SANITIZE_SECRET"},"message":"SANITIZE_SECRET"}"#;
    let sanitized = sanitize_sidecar_line(4, raw);
    let parsed: Value = serde_json::from_str(&sanitized).expect("sanitized line is JSON");
    assert_eq!(parsed["generation"], 4);
    assert_eq!(parsed["event"], "rpc");
    assert_eq!(parsed["method"], "guides.createDraft");
    assert_eq!(parsed["id"], 7);
    assert!(parsed.get("secret").is_none());
    assert!(parsed.get("params").is_none());
    assert!(parsed.get("message").is_none());
    assert!(!sanitized.contains("SANITIZE_SECRET"));

    let malformed = sanitize_sidecar_line(5, "not json SANITIZE_SECRET");
    let parsed_bad: Value = serde_json::from_str(&malformed).unwrap();
    assert_eq!(parsed_bad["event"], "sidecar_stderr_invalid");
    assert_eq!(parsed_bad["bytes"], "not json SANITIZE_SECRET".len());
    assert!(!malformed.contains("SANITIZE_SECRET"));
}

fn production_resources_available(resource_root: &Path) -> bool {
    resource_root.join("resources").join("node").join("node.exe").is_file()
        && resource_root.join("resources").join("sidecar").join("index.mjs").is_file()
}

/// Real production integration: bundled node.exe + staged production sidecar
/// bundle + storage layout + backups + sanitized logs + confirmed shutdown.
#[test]
fn production_bundled_node_storage_backups_logs_and_restart_persistence() {
    let resource_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if !production_resources_available(&resource_root) {
        eprintln!(
            "skipping production bundled-node test: staged resources not found under {} (run scripts/fetch-node.mjs and scripts/stage-sidecar.mjs)",
            resource_root.display()
        );
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let storage = temp.path().join("StalcraftCompanion");
    fs::create_dir_all(&storage).unwrap();

    let manager = Arc::new(
        SidecarManager::production(&resource_root, &storage, "0.1.0-rust-test")
            .expect("production layout present"),
    );
    let status = manager.start().expect("bundled sidecar should start");
    assert_eq!(status.state, "running");
    assert!(status.pid.is_some());

    let health = manager.rpc("health", json!({})).expect("health");
    assert_eq!(health["status"], "ok");
    assert_eq!(health["appVersion"], "0.1.0-rust-test");
    let exec_path = health["execPath"].as_str().expect("execPath");
    assert_eq!(Path::new(exec_path).file_name().and_then(|n| n.to_str()), Some("node.exe"));
    assert_eq!(
        Path::new(exec_path).parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()),
        Some("node")
    );
    assert!(
        Path::new(exec_path).starts_with(resource_root.join("resources").join("node")),
        "sidecar must run from the bundled node.exe, got {exec_path}"
    );
    let reported_storage = health["storageDir"].as_str().expect("storageDir");
    assert_eq!(Path::new(reported_storage), storage.as_path());
    let node_version = health["node"].as_str().unwrap_or("");
    assert!(node_version.starts_with('v'), "unexpected node version {node_version}");
    for sub in ["content", "media", "backups", "logs"] {
        assert!(storage.join(sub).is_dir(), "storage subdir {sub} missing");
    }
    assert!(storage.join("user.db").is_file());

    // Guide with Cyrillic content and a unique secret marker (must never reach logs).
    let secret = "RUST_SECRET_NOTE_7f3a9c";
    let draft = manager
        .rpc(
            "guides.createDraft",
            json!({
                "slug": "rust-e2e",
                "title": "Ключ хранилища",
                "items": [{ "type": "note", "note": format!("Заметка {secret}") }]
            }),
        )
        .expect("createDraft");
    assert_eq!(draft["status"], "draft");
    assert_eq!(draft["versionNo"], 1);
    manager.rpc("guides.submit", json!({ "slug": "rust-e2e", "versionNo": 1 })).expect("submit");
    let published = manager
        .rpc("guides.publish", json!({ "slug": "rust-e2e", "versionNo": 1 }))
        .expect("publish");
    assert_eq!(published["status"], "published");
    let too_early = expect_rpc_err(manager.rpc("guides.publish", json!({ "slug": "rust-e2e", "versionNo": 1 })));
    assert_eq!(too_early.code, "STATE_CONFLICT");
    let invalid = expect_rpc_err(manager.rpc("guides.createDraft", json!({ "slug": "Bad Slug!", "title": "x", "items": [] })));
    assert_eq!(invalid.code, "INVALID_INPUT");

    // Production sidecar exposes no test.* methods.
    let test_denied = expect_rpc_err(manager.rpc("test.execSql", json!({ "sql": "SELECT 1" })));
    assert_eq!(test_denied.code, "METHOD_NOT_FOUND");

    // Online backup + restore via staging.
    let backup = manager.rpc("backups.create", json!({ "kind": "manual" })).expect("manual backup");
    assert_eq!(backup["integrity"], "ok");
    assert_eq!(backup["guidesCount"], 1);
    let backup_file = backup["fileName"].as_str().expect("fileName").to_string();
    manager
        .rpc(
            "guides.createDraft",
            json!({ "slug": "after-backup", "title": "After backup", "items": [{ "type": "note", "note": "x" }] }),
        )
        .expect("second guide");
    let listed_before = manager.rpc("guides.list", json!({})).expect("list before restore");
    assert_eq!(listed_before["guides"].as_array().map(Vec::len), Some(2));
    let restored = manager
        .rpc("backups.restore", json!({ "fileName": backup_file }))
        .expect("restore");
    assert_eq!(restored["restored"], true);
    assert_eq!(restored["integrity"], "ok");
    assert_eq!(restored["stagingUsed"], true);
    let listed_after = manager.rpc("guides.list", json!({})).expect("list after restore");
    let guides = listed_after["guides"].as_array().expect("guides array");
    assert_eq!(guides.len(), 1, "restore must revert to backup contents");
    assert_eq!(guides[0]["slug"], "rust-e2e");
    let check = manager.rpc("backups.verifyLatest", json!({})).expect("verifyLatest");
    assert_eq!(check["ok"], true);
    assert_eq!(check["stagingUsed"], true);

    // Confirmed shutdown: DB rolled back/checkpointed/closed; WAL truncated.
    manager.shutdown();
    assert!(manager.shutdown_confirmed(), "sidecar must confirm shutdown_complete");
    let shutdown = manager.last_shutdown().expect("shutdown info");
    assert_eq!(shutdown["ok"], true);
    assert_eq!(shutdown["dbClosed"], true);
    assert_eq!(shutdown["checkpointed"], true);
    assert_eq!(shutdown["rolledBack"], false);
    assert_eq!(shutdown["rollbackAttempted"], false);
    assert_eq!(shutdown["rollbackSucceeded"], false);
    assert_eq!(shutdown["drained"], true);
    assert_eq!(shutdown["actorOk"], true);
    assert_eq!(shutdown["closeError"], Value::Null);
    assert_eq!(shutdown["rollbackError"], Value::Null);
    assert_eq!(shutdown["checkpointError"], Value::Null);
    assert_eq!(shutdown["errors"], json!([]));
    let checkpoint = shutdown["checkpoint"]
        .as_object()
        .expect("real production ack must include checkpoint metadata");
    assert_eq!(checkpoint.get("busy").and_then(Value::as_u64), Some(0));
    let checkpointed = checkpoint
        .get("checkpointed")
        .and_then(Value::as_u64)
        .expect("checkpointed count must be an unsigned number");
    let log = checkpoint
        .get("log")
        .and_then(Value::as_u64)
        .expect("checkpoint log count must be an unsigned number");
    assert_eq!(checkpointed, log);
    assert_eq!(
        validate_shutdown_ack(&shutdown),
        Ok(()),
        "real production Node ack must satisfy the strict Rust schema"
    );
    assert_eq!(manager.status().state, "stopped");
    let wal_path = storage.join("user.db-wal");
    let wal_size = fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
    assert_eq!(wal_size, 0, "WAL must be truncated on confirmed shutdown");

    // Logs: sanitized metadata only, no guide/PII/secret content.
    let logs_dir = storage.join("logs");
    let sidecar_log = fs::read_to_string(logs_dir.join("sidecar.log")).expect("sidecar.log exists");
    let app_log = fs::read_to_string(logs_dir.join("app.log")).expect("app.log exists");
    for text in [&sidecar_log, &app_log] {
        assert!(!text.contains(secret), "guide note content leaked into logs");
        assert!(!text.contains("Ключ хранилища"), "guide title leaked into logs");
        assert!(!text.contains("rust-e2e"), "guide slug leaked into logs");
        for line in text.lines() {
            let parsed: Value = serde_json::from_str(line).expect("each log line is JSON");
            assert!(parsed.is_object());
        }
    }
    assert!(sidecar_log.contains("guides.createDraft"));
    assert!(sidecar_log.contains("rpc"));
    assert!(app_log.contains("sidecar_shutdown_complete"));

    // Restart on the same storage: guide and backups persist, integrity stays ok.
    let second = Arc::new(
        SidecarManager::production(&resource_root, &storage, "0.1.0-rust-test")
            .expect("production layout present"),
    );
    let second_status = second.start().expect("restart sidecar");
    assert_eq!(second_status.state, "running");
    let list = second.rpc("guides.list", json!({ "query": "КЛЮЧ" })).expect("list after restart");
    let guides = list["guides"].as_array().expect("guides array");
    assert_eq!(guides.len(), 1);
    assert_eq!(guides[0]["slug"], "rust-e2e");
    assert_eq!(guides[0]["latestPublishedVersionNo"], 1);
    let backups_list = second.rpc("backups.list", json!({})).expect("backups list");
    let backups_arr = backups_list["backups"].as_array().expect("backups array");
    assert!(backups_arr.iter().any(|b| b["fileName"] == backup_file));
    second.shutdown();
    assert!(second.shutdown_confirmed());
}

fn valid_shutdown_ack() -> Value {
    json!({
        "type": "shutdown_complete",
        "ok": true,
        "reason": "stdin_end",
        "dbClosed": true,
        "drained": true,
        "rolledBack": false,
        "rollbackAttempted": false,
        "rollbackSucceeded": false,
        "checkpointed": true,
        "checkpoint": { "busy": 0, "log": 0, "checkpointed": 0 },
        "closeError": null,
        "rollbackError": null,
        "checkpointError": null,
        "errors": [],
        "actorOk": true
    })
}

fn negative_ack_cases() -> Vec<(&'static str, Value, &'static str)> {
    let mut cases = Vec::new();

    // Required true flags: false/missing/wrong type.
    let mut ack = valid_shutdown_ack();
    ack["ok"] = json!(false);
    cases.push(("ok_false", ack, "ack_ok_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["ok"] = json!("true");
    cases.push(("ok_wrong_type", ack, "ack_ok_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["dbClosed"] = json!(false);
    cases.push(("db_closed_false", ack, "ack_db_closed_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["dbClosed"] = json!(1);
    cases.push(("db_closed_wrong_type", ack, "ack_db_closed_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["checkpointed"] = json!(false);
    cases.push(("checkpointed_false", ack, "ack_checkpointed_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["checkpointed"] = json!("true");
    cases.push(("checkpointed_wrong_type", ack, "ack_checkpointed_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["drained"] = json!(false);
    cases.push(("drained_false", ack, "ack_drained_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["drained"] = json!(0);
    cases.push(("drained_wrong_type", ack, "ack_drained_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["actorOk"] = json!(false);
    cases.push(("actor_ok_false", ack, "ack_actor_ok_not_true"));

    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("actorOk");
    cases.push(("actor_ok_missing", ack, "ack_actor_ok_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["actorOk"] = json!("true");
    cases.push(("actor_ok_wrong_type", ack, "ack_actor_ok_not_true"));

    // Rollback booleans must all exist and be mutually consistent.
    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("rollbackAttempted");
    cases.push((
        "rollback_attempted_missing",
        ack,
        "ack_rollback_attempted_missing_or_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["rollbackAttempted"] = json!("false");
    cases.push((
        "rollback_attempted_wrong_type",
        ack,
        "ack_rollback_attempted_missing_or_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("rollbackSucceeded");
    cases.push((
        "rollback_succeeded_missing",
        ack,
        "ack_rollback_succeeded_missing_or_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["rollbackSucceeded"] = json!(0);
    cases.push((
        "rollback_succeeded_wrong_type",
        ack,
        "ack_rollback_succeeded_missing_or_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("rolledBack");
    cases.push((
        "rolled_back_missing",
        ack,
        "ack_rolled_back_missing_or_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["rolledBack"] = json!("false");
    cases.push((
        "rolled_back_wrong_type",
        ack,
        "ack_rolled_back_missing_or_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["rollbackAttempted"] = json!(true);
    ack["rollbackSucceeded"] = json!(false);
    cases.push(("rollback_failed", ack, "ack_rollback_failed"));

    let mut ack = valid_shutdown_ack();
    ack["rollbackAttempted"] = json!(true);
    ack["rollbackSucceeded"] = json!(false);
    ack["rolledBack"] = json!(true);
    cases.push(("rollback_failed_but_rolled_back", ack, "ack_rollback_failed"));

    let mut ack = valid_shutdown_ack();
    ack["rollbackAttempted"] = json!(true);
    ack["rollbackSucceeded"] = json!(true);
    cases.push((
        "rollback_succeeded_but_not_rolled_back",
        ack,
        "ack_rollback_inconsistent",
    ));

    let mut ack = valid_shutdown_ack();
    ack["rollbackSucceeded"] = json!(true);
    cases.push(("rollback_inconsistent", ack, "ack_rollback_inconsistent"));

    let mut ack = valid_shutdown_ack();
    ack["rolledBack"] = json!(true);
    cases.push((
        "rollback_not_attempted_but_rolled_back",
        ack,
        "ack_rollback_inconsistent",
    ));

    let mut ack = valid_shutdown_ack();
    ack["rollbackSucceeded"] = json!(true);
    ack["rolledBack"] = json!(true);
    cases.push((
        "rollback_not_attempted_but_succeeded_and_rolled_back",
        ack,
        "ack_rollback_inconsistent",
    ));

    // Error fields must be present and strictly null.
    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("closeError");
    cases.push(("close_error_missing", ack, "ack_close_error_missing"));

    let mut ack = valid_shutdown_ack();
    ack["closeError"] = json!({ "stage": "close", "code": "SQLITE_IOERR", "message": "boom", "sqliteCode": 10 });
    cases.push(("close_error_present", ack, "ack_close_error_present"));

    let mut ack = valid_shutdown_ack();
    ack["closeError"] = json!("");
    cases.push(("close_error_wrong_type", ack, "ack_close_error_present"));

    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("rollbackError");
    cases.push(("rollback_error_missing", ack, "ack_rollback_error_missing"));

    let mut ack = valid_shutdown_ack();
    ack["rollbackError"] = json!("SQLITE_IOERR");
    cases.push(("rollback_error_present", ack, "ack_rollback_error_present"));

    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("checkpointError");
    cases.push((
        "checkpoint_error_missing",
        ack,
        "ack_checkpoint_error_missing",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpointError"] = json!(false);
    cases.push((
        "checkpoint_error_present",
        ack,
        "ack_checkpoint_error_present",
    ));

    // errors must exist and be an empty array.
    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("errors");
    cases.push(("errors_missing", ack, "ack_errors_missing"));

    let mut ack = valid_shutdown_ack();
    ack["errors"] = json!(null);
    cases.push(("errors_null", ack, "ack_errors_not_array"));

    let mut ack = valid_shutdown_ack();
    ack["errors"] = json!({});
    cases.push(("errors_wrong_type", ack, "ack_errors_not_array"));

    let mut ack = valid_shutdown_ack();
    ack["errors"] = json!([{ "stage": "checkpoint", "code": "SQLITE_IOERR" }]);
    cases.push(("errors_present", ack, "ack_errors_present"));

    // checkpoint object and every metadata field are mandatory.
    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("checkpoint");
    cases.push(("checkpoint_missing", ack, "ack_checkpoint_missing"));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"] = json!(null);
    cases.push(("checkpoint_null", ack, "ack_checkpoint_not_object"));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"] = json!([0, 0, 0]);
    cases.push(("checkpoint_wrong_type", ack, "ack_checkpoint_not_object"));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"].as_object_mut().unwrap().remove("busy");
    cases.push((
        "checkpoint_busy_missing",
        ack,
        "ack_checkpoint_busy_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"]["busy"] = json!("0");
    cases.push((
        "checkpoint_busy_wrong_type",
        ack,
        "ack_checkpoint_busy_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"]["busy"] = json!(-1);
    cases.push((
        "checkpoint_busy_negative",
        ack,
        "ack_checkpoint_busy_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"]["busy"] = json!(1);
    cases.push((
        "checkpoint_busy_nonzero",
        ack,
        "ack_checkpoint_busy_not_zero",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"].as_object_mut().unwrap().remove("checkpointed");
    cases.push((
        "checkpoint_checkpointed_missing",
        ack,
        "ack_checkpoint_checkpointed_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"]["checkpointed"] = json!(true);
    cases.push((
        "checkpoint_checkpointed_wrong_type",
        ack,
        "ack_checkpoint_checkpointed_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"].as_object_mut().unwrap().remove("log");
    cases.push((
        "checkpoint_log_missing",
        ack,
        "ack_checkpoint_log_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"]["log"] = json!("0");
    cases.push((
        "checkpoint_log_wrong_type",
        ack,
        "ack_checkpoint_log_invalid",
    ));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"] = json!({ "busy": 0, "log": 2, "checkpointed": 1 });
    cases.push(("checkpoint_mismatch", ack, "ack_checkpoint_incomplete"));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"] = json!({ "busy": 0, "log": 1, "checkpointed": 2 });
    cases.push((
        "checkpoint_mismatch_other_direction",
        ack,
        "ack_checkpoint_incomplete",
    ));

    cases.push((
        "incomplete_ack",
        json!({ "type": "shutdown_complete", "ok": true }),
        "ack_db_closed_not_true",
    ));

    cases
}

fn ack_script(ack: &Value) -> String {
    FAKE_ACK_SIDECAR_TEMPLATE.replace(
        "__ACK__",
        &serde_json::to_string(ack).expect("serialize fake shutdown ack"),
    )
}

fn fake_manager(dir: &Path, script: &str, budget: Duration) -> SidecarManager {
    fs::create_dir_all(dir).expect("create fake case dir");
    let entry = dir.join("fake-sidecar.mjs");
    fs::write(&entry, script).expect("write fake sidecar");
    SidecarManager::new(
        node_bin(),
        entry,
        Some(dir.join("fake.sqlite")),
        Some(dir.to_path_buf()),
    )
    .with_shutdown_budget(budget)
    .with_log_dir(Some(dir.join("logs")))
}

fn ack_manager(dir: &Path, ack: &Value, budget: Duration) -> SidecarManager {
    fake_manager(dir, &ack_script(ack), budget)
}

fn prepared_update() -> PreparedUpdate {
    PreparedUpdate {
        current_version: "0.1.0".to_string(),
        remote_version: "0.2.0".to_string(),
        endpoint: "http://127.0.0.1:9/latest.json".to_string(),
        pre_update_backup: json!({ "fileName": "pre-update-test.db", "integrity": "ok" }),
        remote_notes: Some("D0b test update".to_string()),
    }
}

#[test]
fn validate_shutdown_ack_rejects_non_object_and_inconsistent_rollback_flags() {
    assert_eq!(validate_shutdown_ack(&json!(null)), Err("ack_not_object"));
    assert_eq!(validate_shutdown_ack(&json!("complete")), Err("ack_not_object"));

    let mut ack = valid_shutdown_ack();
    ack["rolledBack"] = json!(true);
    assert_eq!(validate_shutdown_ack(&ack), Err("ack_rollback_inconsistent"));

    let mut ack = valid_shutdown_ack();
    ack["rolledBack"] = json!("false");
    assert_eq!(
        validate_shutdown_ack(&ack),
        Err("ack_rolled_back_missing_or_invalid")
    );

    let mut ack = valid_shutdown_ack();
    ack["errors"] = json!("none");
    assert_eq!(validate_shutdown_ack(&ack), Err("ack_errors_not_array"));

    let mut ack = valid_shutdown_ack();
    ack.as_object_mut().unwrap().remove("actorOk");
    assert_eq!(validate_shutdown_ack(&ack), Err("ack_actor_ok_not_true"));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"]["busy"] = json!(1);
    assert_eq!(validate_shutdown_ack(&ack), Err("ack_checkpoint_busy_not_zero"));

    let mut ack = valid_shutdown_ack();
    ack["checkpoint"]["checkpointed"] = json!(1);
    assert_eq!(validate_shutdown_ack(&ack), Err("ack_checkpoint_incomplete"));

    assert_eq!(validate_shutdown_ack(&valid_shutdown_ack()), Ok(()));

    let mut rollback_ack = valid_shutdown_ack();
    rollback_ack["rollbackAttempted"] = json!(true);
    rollback_ack["rollbackSucceeded"] = json!(true);
    rollback_ack["rolledBack"] = json!(true);
    rollback_ack["checkpoint"] = json!({ "busy": 0, "log": 7, "checkpointed": 7 });
    assert_eq!(validate_shutdown_ack(&rollback_ack), Ok(()));
}

#[test]
fn fake_sidecar_negative_or_incomplete_shutdown_ack_is_rejected_fail_closed() {
    let temp = tempfile::tempdir().unwrap();
    for (name, ack, expected_reason) in negative_ack_cases() {
        let dir = temp.path().join(name);
        let manager = ack_manager(&dir, &ack, Duration::from_secs(2));
        manager.start().expect("fake negative-ack sidecar should start");
        let started = Instant::now();
        manager.shutdown();
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_millis(1500),
            "{name}: rejected ack must end shutdown immediately, not wait for the 2s budget (elapsed {elapsed:?})"
        );
        assert!(!manager.shutdown_confirmed(), "{name}: negative ack must not confirm shutdown");
        assert!(manager.shutdown_rejected(), "{name}: negative ack must be marked rejected");
        assert_eq!(manager.status().state, "shutdown_failed", "{name}: unexpected supervisor state");
        assert_eq!(
            manager.last_shutdown().as_ref(),
            Some(&ack),
            "{name}: raw rejected ack must be preserved for diagnostics"
        );
        let last_error = manager.status().last_error.unwrap_or_default();
        assert!(
            last_error.contains("rejected"),
            "{name}: last_error must record rejection, got {last_error}"
        );

        let app_log = fs::read_to_string(dir.join("logs").join("app.log"))
            .expect("app.log should exist");
        assert!(
            app_log.contains("\"event\":\"sidecar_shutdown_rejected\""),
            "{name}: rejection must be logged: {app_log}"
        );
        assert!(
            app_log.contains(expected_reason),
            "{name}: log must contain reason {expected_reason}: {app_log}"
        );
        assert!(
            !app_log.contains("\"event\":\"sidecar_shutdown_complete\""),
            "{name}: rejected ack must never be logged as successful shutdown: {app_log}"
        );
        assert!(app_log.contains("\"event\":\"shutdown_finished\""));
    }
}

#[test]
fn fake_sidecar_valid_ack_with_successful_rollback_is_accepted() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("rollback-ok");
    let mut ack = valid_shutdown_ack();
    ack["rollbackAttempted"] = json!(true);
    ack["rollbackSucceeded"] = json!(true);
    ack["rolledBack"] = json!(true);
    let manager = ack_manager(&dir, &ack, Duration::from_secs(2));
    manager.start().expect("fake rollback-ok sidecar should start");

    let started = Instant::now();
    manager.shutdown();
    assert!(started.elapsed() < Duration::from_millis(1500));
    assert!(manager.shutdown_confirmed(), "successful rollback is valid shutdown");
    assert!(!manager.shutdown_rejected());
    assert_eq!(manager.status().state, "stopped");
    assert_eq!(manager.last_shutdown().as_ref(), Some(&ack));

    let app_log =
        fs::read_to_string(dir.join("logs").join("app.log")).expect("app.log should exist");
    assert!(app_log.contains("\"event\":\"sidecar_shutdown_complete\""));
    assert!(!app_log.contains("\"event\":\"sidecar_shutdown_rejected\""));
}

#[test]
fn updater_control_path_fails_closed_and_never_calls_install_on_any_failed_shutdown() {
    let temp = tempfile::tempdir().unwrap();
    let mut cases: Vec<(&'static str, Option<Value>)> = negative_ack_cases()
        .into_iter()
        .map(|(name, ack, _reason)| (name, Some(ack)))
        .collect();
    cases.push(("no_shutdown_ack", None));

    for (name, ack) in cases {
        let dir = temp.path().join(name);
        let budget = if ack.is_some() {
            Duration::from_secs(1)
        } else {
            Duration::from_millis(250)
        };
        let manager = match &ack {
            Some(value) => ack_manager(&dir, value, budget),
            None => fake_manager(&dir, FAKE_NO_ACK_SIDECAR, budget),
        };
        manager.start().expect("fake sidecar should start");

        // Model of the installed version: only the install closure may change it.
        let installed_version = dir.join("installed-version.txt");
        fs::write(&installed_version, "0.1.0").expect("write version sentinel");
        let install_calls = Arc::new(AtomicUsize::new(0));
        let calls_for_install = Arc::clone(&install_calls);
        let version_for_install = installed_version.clone();
        let prepared = prepared_update();
        let result = tauri::async_runtime::block_on(finish_prepared_install(
            &manager,
            &prepared,
            move || {
                let calls = Arc::clone(&calls_for_install);
                let version_path = version_for_install.clone();
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    fs::write(&version_path, "0.2.0").expect("write installed version");
                    Ok(())
                }
            },
        ));

        let error = result.expect_err("failed shutdown must fail closed before install");
        assert_eq!(error.code, "PRE_UPDATE_SHUTDOWN_FAILED", "{name}: wrong error code");
        assert_eq!(
            install_calls.load(Ordering::SeqCst),
            0,
            "{name}: download_and_install closure must not run on failed shutdown"
        );
        assert_eq!(
            fs::read_to_string(&installed_version).unwrap(),
            "0.1.0",
            "{name}: original installed version must remain in place"
        );
        assert!(!manager.shutdown_confirmed(), "{name}: shutdown must not be confirmed");
        assert_eq!(manager.status().state, "shutdown_failed", "{name}: unexpected state");
        if let Some(expected_ack) = ack {
            assert_eq!(
                manager.last_shutdown().as_ref(),
                Some(&expected_ack),
                "{name}: pre-update backup context and rejected ack must remain available"
            );
        }
    }
}

#[test]
fn updater_control_path_installs_once_after_valid_shutdown_and_checkpoint() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("positive");
    let ack = valid_shutdown_ack();
    let manager = ack_manager(&dir, &ack, Duration::from_secs(2));
    manager.start().expect("fake sidecar should start");

    let installed_version = dir.join("installed-version.txt");
    fs::write(&installed_version, "0.1.0").expect("write version sentinel");
    let install_calls = Arc::new(AtomicUsize::new(0));
    let calls_for_install = Arc::clone(&install_calls);
    let version_for_install = installed_version.clone();
    let prepared = prepared_update();
    let result = tauri::async_runtime::block_on(finish_prepared_install(
        &manager,
        &prepared,
        move || {
            let calls = Arc::clone(&calls_for_install);
            let version_path = version_for_install.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                fs::write(&version_path, "0.2.0").expect("write installed version");
                Ok(())
            }
        },
    ));

    assert!(result.is_ok(), "valid shutdown must allow install: {result:?}");
    assert_eq!(install_calls.load(Ordering::SeqCst), 1, "install closure must run exactly once");
    assert_eq!(fs::read_to_string(&installed_version).unwrap(), "0.2.0");
    assert!(manager.shutdown_confirmed());
    assert!(!manager.shutdown_rejected());
    assert_eq!(manager.status().state, "stopped");
    assert_eq!(manager.last_shutdown().as_ref(), Some(&ack));
}
