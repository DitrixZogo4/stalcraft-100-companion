use serde_json::{json, Value};
use stalcraft_d0a_poc_lib::sidecar::{RpcError, SidecarManager};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

/// Minimal fake sidecar for supervisor tests: same JSONL protocol as the real one.
const FAKE_SIDECAR: &str = r#"
import readline from "node:readline";
const dbIndex = process.argv.indexOf("--db");
const dbPath = dbIndex >= 0 ? process.argv[dbIndex + 1] : null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
send({ type: "ready", protocol: 1, pid: process.pid, dbPath });
let counter = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "echo") {
    counter += 1;
    send({ id: req.id, ok: true, result: { method: req.method, params: req.params, counter, pid: process.pid } });
  } else if (req.method === "fail") {
    send({ id: req.id, ok: false, error: { code: "CONSTRAINT_VIOLATION", message: "boom", details: { constraint: "fake_constraint" } } });
  } else if (req.method === "crash") {
    process.exit(7);
  } else if (req.method === "hang") {
    /* never answer */
  } else {
    send({ id: req.id, ok: false, error: { code: "METHOD_NOT_FOUND", message: `unknown method: ${req.method}` } });
  }
});
rl.on("close", () => { setTimeout(() => process.exit(0), 30); });
"#;

fn node_bin() -> String {
    std::env::var("D0A_NODE_BIN")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "node".to_string())
}

fn fake_manager(dir: &tempfile::TempDir, entry: PathBuf, db: Option<PathBuf>) -> Arc<SidecarManager> {
    Arc::new(SidecarManager::new(
        node_bin(),
        entry,
        db,
        Some(dir.path().to_path_buf()),
    ))
}

fn expect_rpc_err(result: Result<Value, RpcError>) -> RpcError {
    match result {
        Ok(value) => panic!("expected RPC error, got value: {value}"),
        Err(error) => error,
    }
}

fn real_sidecar_entry() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("sidecar")
        .join("src")
        .join("index.mjs")
}

#[test]
fn fake_sidecar_rpc_roundtrip_and_error_shapes() {
    let temp = tempfile::tempdir().expect("tempdir");
    let entry = temp.path().join("fake-sidecar.mjs");
    fs::write(&entry, FAKE_SIDECAR).expect("write fake sidecar");
    let db = temp.path().join("fake.sqlite");
    let manager = fake_manager(&temp, entry, Some(db.clone()));

    let status = manager.start().expect("fake sidecar should start");
    assert_eq!(status.state, "running");
    assert!(status.pid.is_some());
    assert_eq!(status.restarts, 0);
    assert_eq!(status.db_path.as_deref(), Some(db.to_string_lossy().as_ref()));

    let echo = manager
        .rpc("echo", json!({ "value": 1 }))
        .expect("echo should succeed");
    assert_eq!(echo["method"], "echo");
    assert_eq!(echo["params"]["value"], 1);
    assert_eq!(echo["counter"], 1);
    assert_eq!(echo["pid"], status.pid.unwrap());

    let failure = expect_rpc_err(manager.rpc("fail", json!({})));
    assert_eq!(failure.code, "CONSTRAINT_VIOLATION");
    assert_eq!(failure.message, "boom");
    assert_eq!(
        failure
            .details
            .as_ref()
            .and_then(|details| details.get("constraint"))
            .and_then(Value::as_str),
        Some("fake_constraint")
    );

    let missing = expect_rpc_err(manager.rpc("no.such.method", json!({})));
    assert_eq!(missing.code, "METHOD_NOT_FOUND");

    // Rust-side request validation.
    assert_eq!(expect_rpc_err(manager.rpc("", json!({}))).code, "INVALID_REQUEST");
    assert_eq!(expect_rpc_err(manager.rpc("echo", json!([1, 2, 3]))).code, "INVALID_REQUEST");

    manager.shutdown();
    let stopped = manager.status();
    assert_eq!(stopped.state, "stopped");
    assert!(stopped.pid.is_none());
    // Shutdown is idempotent.
    manager.shutdown();
    assert_eq!(manager.status().state, "stopped");
}

#[test]
fn fake_sidecar_crash_fails_pending_and_restarts_with_backoff() {
    let temp = tempfile::tempdir().unwrap();
    let entry = temp.path().join("fake-sidecar.mjs");
    fs::write(&entry, FAKE_SIDECAR).unwrap();
    let manager = fake_manager(&temp, entry, None);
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

    let deadline = Instant::now() + Duration::from_secs(8);
    let mut restarted = None;
    while Instant::now() < deadline {
        let status = manager.status();
        if status.state == "running"
            && status.pid.is_some()
            && status.pid != Some(first_pid)
            && status.restarts >= 1
        {
            restarted = Some(status);
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let restarted =
        restarted.unwrap_or_else(|| panic!("sidecar did not restart in time; status={:?}", manager.status()));
    assert!(restarted.restarts >= 1);
    let second_pid = restarted.pid.unwrap();
    assert_ne!(second_pid, first_pid, "restart must spawn a new process");

    let echo = manager
        .rpc("echo", json!({ "after": "restart" }))
        .expect("echo after restart");
    assert_eq!(echo["pid"], second_pid);
    assert_eq!(echo["counter"], 1, "restarted sidecar starts with a fresh process");

    manager.shutdown();
    assert_eq!(manager.status().state, "stopped");
}

#[test]
fn fake_sidecar_missing_entry_and_missing_node_fail_cleanly() {
    let temp = tempfile::tempdir().unwrap();

    // Node exists but the entry script does not: the process exits before ready.
    let missing_entry = temp.path().join("does-not-exist.mjs");
    let manager = fake_manager(&temp, missing_entry, None);
    let error = manager.start().expect_err("start must fail");
    assert!(
        matches!(
            error.code.as_str(),
            "SIDECAR_EXITED" | "SIDECAR_READY_TIMEOUT" | "SIDECAR_SPAWN_FAILED"
        ),
        "unexpected start error: {error:?}"
    );
    let status = manager.status();
    assert_eq!(status.state, "failed");
    assert!(status.pid.is_none());
    assert!(status.last_error.is_some());
    // A later rpc retries the start and fails cleanly instead of panicking.
    let retry = expect_rpc_err(manager.rpc("echo", json!({})));
    assert_ne!(retry.code, "INTERNAL_ERROR");
    manager.shutdown();

    // Missing node binary path: spawn fails immediately with SIDECAR_SPAWN_FAILED.
    let entry = temp.path().join("fake.mjs");
    fs::write(&entry, FAKE_SIDECAR).unwrap();
    let bad_bin = temp.path().join("no-such-node-binary");
    let broken = Arc::new(SidecarManager::new(
        bad_bin.to_string_lossy().to_string(),
        entry,
        None,
        None,
    ));
    let spawn_error = broken.start().expect_err("spawn must fail");
    assert_eq!(spawn_error.code, "SIDECAR_SPAWN_FAILED");
    assert_eq!(broken.status().state, "failed");
    assert!(broken
        .status()
        .last_error
        .as_deref()
        .unwrap_or("")
        .contains("SIDECAR_SPAWN_FAILED"));
    broken.shutdown();
}

/// Real Node sidecar roundtrip. Skipped when the sidecar entry is not present
/// (e.g., packaging layout where the experiment folder is not checked out).
#[test]
fn real_sidecar_roundtrip_health_and_guides() {
    let entry = real_sidecar_entry();
    if !entry.exists() {
        eprintln!("skipping real sidecar test: {} not found", entry.display());
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("rust-e2e.sqlite");
    let manager = Arc::new(SidecarManager::new(
        node_bin(),
        entry,
        Some(db.clone()),
        Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")),
    ));

    let status = manager.start().expect("real sidecar should start");
    assert_eq!(status.state, "running");
    assert!(status.pid.is_some());
    assert_eq!(status.db_path.as_deref(), Some(db.to_string_lossy().as_ref()));

    let health = manager.rpc("health", json!({})).expect("health");
    assert_eq!(health["status"], "ok");
    assert_eq!(health["protocol"], 1);
    assert_eq!(health["ready"], true);

    let list = manager.rpc("guides.list", json!({ "query": "" })).expect("list");
    assert!(list["guides"].is_array(), "guides.list result: {list}");

    let draft = manager
        .rpc(
            "guides.createDraft",
            json!({
                "slug": "rust-e2e",
                "title": "Ключ хранилища (Rust E2E)",
                "items": [{ "type": "note", "note": "created through the Tauri supervisor test" }]
            }),
        )
        .expect("createDraft");
    assert_eq!(draft["status"], "draft");
    assert_eq!(draft["versionNo"], 1);

    // Publishing before submit must surface the sidecar's structured error unchanged.
    let too_early = expect_rpc_err(manager.rpc("guides.publish", json!({ "slug": "rust-e2e", "versionNo": 1 })));
    assert_eq!(too_early.code, "STATE_CONFLICT");

    manager
        .rpc("guides.submit", json!({ "slug": "rust-e2e", "versionNo": 1 }))
        .expect("submit");
    let published = manager
        .rpc("guides.publish", json!({ "slug": "rust-e2e", "versionNo": 1 }))
        .expect("publish");
    assert_eq!(published["status"], "published");
    assert_eq!(published["publishedBy"], "local-owner");

    let list = manager
        .rpc("guides.list", json!({ "query": "КЛЮЧ" }))
        .expect("list after publish");
    assert_eq!(list["guides"].as_array().map(Vec::len), Some(1));
    assert_eq!(list["guides"][0]["slug"], "rust-e2e");
    assert_eq!(list["guides"][0]["latestPublishedVersionNo"], 1);

    // Deferred commit hook failure must roll back and return the structured constraint error.
    let hook = expect_rpc_err(manager.rpc("test.commitHookFailure", json!({})));
    assert_eq!(hook.code, "CONSTRAINT_VIOLATION");
    assert_eq!(
        hook.details
            .as_ref()
            .and_then(|details| details.get("constraint"))
            .and_then(Value::as_str),
        Some("test_commit_probe_no_fail")
    );
    let after_hook = manager.rpc("guides.list", json!({ "query": "hook-fail" })).expect("list hook-fail");
    assert_eq!(after_hook["guides"].as_array().map(Vec::len), Some(0));

    // Invalid request surfaces as the sidecar's structured error (not a panic / IPC error).
    let invalid = expect_rpc_err(manager.rpc("guides.createDraft", json!({ "slug": "Bad Slug!", "title": "x", "items": [] })));
    assert_eq!(invalid.code, "INVALID_INPUT");

    manager.shutdown();
    let stopped = manager.status();
    assert_eq!(stopped.state, "stopped");
    assert!(stopped.pid.is_none());
}
