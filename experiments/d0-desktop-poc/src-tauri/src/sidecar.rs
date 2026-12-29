//! Sidecar supervisor for the D0b desktop application.
//!
//! Production mode spawns the bundled Node.js executable with the staged
//! production sidecar bundle only (never a system `node` from PATH):
//! `<resource_dir>/resources/node/node.exe <resource_dir>/resources/sidecar/index.mjs
//!  --storage <storage_dir> --app-version <version>`.
//!
//! IPC hardening:
//! - every JSONL request/response is limited to `MAX_IPC_BYTES` (4 MiB UTF-8
//!   excluding the terminating LF), checked in Rust before sending and by a
//!   bounded streaming stdout parser (never an unbounded BufReader::lines());
//! - protocol violations (oversized/unterminated/invalid JSON line, malformed
//!   response) fail pending calls with a structured `SIDECAR_PROTOCOL_ERROR`
//!   and restart the sidecar; unexpected stdout content is never logged;
//! - stderr diagnostics are sanitized to an allowlist of metadata fields and
//!   written to `<storage>/logs/sidecar.log` (no payloads, no guide data).
//!
//! Shutdown:
//! - new RPCs are rejected immediately (`SHUTTING_DOWN`),
//! - the stdin pipe is closed only after any active writer finishes (stdin is
//!   `Option<ChildStdin>` taken out under a mutex),
//! - the supervisor waits up to `shutdown_budget` (10 s; Node drains handlers
//!   for up to 5 s, rolls back any active transaction, checkpoints WAL and
//!   closes SQLite, then confirms via stdout `shutdown_complete`), and kills
//!   the child only when the shared grace period expires.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAX_IPC_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_SHUTDOWN_BUDGET: Duration = Duration::from_secs(10);
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const INITIAL_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(4);
const RESTART_RETRY_DELAY: Duration = Duration::from_secs(2);
const STDOUT_CHUNK: usize = 16 * 1024;
const MAX_STDERR_LINE: usize = 64 * 1024;

/// Serializable error returned from Tauri commands and internal calls.
#[derive(Debug, Clone, Serialize)]
pub struct RpcError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl RpcError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(code: &str, message: impl Into<String>, details: Value) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            details: Some(details),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "code": self.code,
            "message": self.message,
            "details": self.details,
        })
    }
}

/// Request-size limit check used before writing a request line to the sidecar.
/// `bytes` is the UTF-8 length of the JSON line excluding the terminating LF.
pub fn check_request_size(bytes: usize) -> Result<(), RpcError> {
    if bytes > MAX_IPC_BYTES {
        Err(RpcError::with_details(
            "REQUEST_TOO_LARGE",
            format!("request is {bytes} bytes; limit is {MAX_IPC_BYTES}"),
            json!({ "bytes": bytes, "limit": MAX_IPC_BYTES }),
        ))
    } else {
        Ok(())
    }
}

/// Status snapshot exposed to the frontend via `sidecar_status()`.
#[derive(Debug, Clone, Serialize)]
pub struct SidecarStatus {
    pub state: String,
    pub pid: Option<u32>,
    pub restarts: u32,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(rename = "dbPath", skip_serializing_if = "Option::is_none")]
    pub db_path: Option<String>,
}

enum PendingResult {
    Value(Value),
    Error(RpcError),
}

#[derive(Clone)]
struct SpawnSpec {
    node_bin: PathBuf,
    entry: PathBuf,
    args: Vec<String>,
    cwd: Option<PathBuf>,
    clear_path: bool,
}

struct LiveProcess {
    child: Child,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    pid: u32,
    ready: Value,
    generation: u64,
}

struct Inner {
    live: Option<LiveProcess>,
    state: String,
    restarts: u32,
    last_error: Option<String>,
    next_id: u64,
    generation: u64,
    shutting_down: AtomicBool,
}

struct Shared {
    inner: Mutex<Inner>,
    pending: Mutex<HashMap<u64, mpsc::Sender<PendingResult>>>,
    spec: SpawnSpec,
    shutdown_budget: Duration,
    log_dir: Option<PathBuf>,
    shutdown_confirmed: AtomicBool,
    shutdown_rejected: AtomicBool,
    shutdown_info: Mutex<Option<Value>>,
}

/// Owns the sidecar process lifecycle. Cheap to clone via `Arc<SidecarManager>`.
pub struct SidecarManager {
    shared: Arc<Shared>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn lock_inner(shared: &Shared) -> MutexGuard<'_, Inner> {
    shared.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_pending(shared: &Shared) -> MutexGuard<'_, HashMap<u64, mpsc::Sender<PendingResult>>> {
    shared.pending.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn append_log_line(shared: &Shared, file_name: &str, record: &Value) {
    let Some(dir) = &shared.log_dir else {
        return;
    };
    let _ = std::fs::create_dir_all(dir);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(dir.join(file_name)) {
        let _ = writeln!(file, "{record}");
    }
}

/// Application log: only safe metadata fields supplied by call sites.
fn log_app(shared: &Shared, level: &str, event: &str, fields: Value) {
    let mut record = serde_json::Map::new();
    record.insert("ts_ms".to_string(), json!(now_ms()));
    record.insert("level".to_string(), json!(level));
    record.insert("event".to_string(), json!(event));
    record.insert("source".to_string(), json!("rust"));
    if let Value::Object(extra) = fields {
        for (key, value) in extra {
            if SAFE_LOG_FIELDS.contains(&key.as_str()) {
                record.insert(key, value);
            }
        }
    }
    append_log_line(shared, "app.log", &Value::Object(record));
}

const SAFE_LOG_FIELDS: &[&str] = &[
    "level",
    "event",
    "code",
    "method",
    "id",
    "ok",
    "durationMs",
    "timeoutMs",
    "reason",
    "pid",
    "protocol",
    "rpcTimeoutMs",
    "shutdownDrainMs",
    "dbClosed",
    "rolledBack",
    "rollbackAttempted",
    "rollbackSucceeded",
    "checkpointed",
    "drained",
    "actorOk",
    "errorCount",
    "budgetMs",
    "bytes",
    "limit",
    "queuedBytes",
    "requestBytes",
    "maxQueuedBytes",
    "generation",
    "stage",
    "kind",
    "fileName",
    "integrity",
    "guidesCount",
    "confirmed",
    "forcedKill",
    "restarts",
    "restartAttempt",
    "dailyCreated",
    "weeklyCreated",
    "restoreCheckDue",
    "firstTick",
];

/// Sanitizes one sidecar stderr line: parses JSON and keeps only allowlisted
/// metadata fields (level, event, method, id, code, sizes, stages, ...).
/// Raw content and unexpected fields are never copied into logs.
pub fn sanitize_sidecar_line(generation: u64, line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let safe = match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(object)) => {
            let mut record = serde_json::Map::new();
            record.insert("ts_ms".to_string(), json!(now_ms()));
            record.insert("generation".to_string(), json!(generation));
            record.insert("source".to_string(), json!("sidecar"));
            for key in SAFE_LOG_FIELDS {
                if let Some(value) = object.get(*key) {
                    if value.is_string() || value.is_number() || value.is_boolean() || value.is_null() {
                        record.insert((*key).to_string(), value.clone());
                    }
                }
            }
            Value::Object(record)
        }
        _ => json!({
            "ts_ms": now_ms(),
            "generation": generation,
            "source": "sidecar",
            "level": "warn",
            "event": "sidecar_stderr_invalid",
            "bytes": trimmed.len(),
        }),
    };
    safe.to_string()
}

fn protocol_error(stage: &str, bytes: usize, message: &str) -> RpcError {
    RpcError::with_details(
        "SIDECAR_PROTOCOL_ERROR",
        message,
        json!({ "stage": stage, "bytes": bytes, "limit": MAX_IPC_BYTES }),
    )
}

fn parse_error(value: Option<&Value>) -> RpcError {
    match value {
        Some(payload) => {
            let code = payload
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("SIDECAR_ERROR")
                .to_string();
            let message = payload
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("sidecar returned an error")
                .to_string();
            let details = payload.get("details").filter(|details| !details.is_null()).cloned();
            RpcError {
                code,
                message,
                details,
            }
        }
        None => RpcError::new("SIDECAR_ERROR", "sidecar returned an error without payload"),
    }
}

fn status_from(inner: &Inner) -> SidecarStatus {
    SidecarStatus {
        state: inner.state.clone(),
        pid: inner.live.as_ref().map(|live| live.pid),
        restarts: inner.restarts,
        last_error: inner.last_error.clone(),
        db_path: inner
            .live
            .as_ref()
            .and_then(|live| live.ready.get("dbPath"))
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

/// Strict fail-closed validation of the sidecar `shutdown_complete` ack.
/// Every field is part of the mandatory schema: optional/missing fields are
/// rejected, rollback flags must be mutually consistent, error fields must be
/// present and null, `errors` must be a strictly empty array, and `checkpoint`
/// must be an object with `busy == 0` and `checkpointed == log`.
pub fn validate_shutdown_ack(payload: &Value) -> Result<(), &'static str> {
    let Some(object) = payload.as_object() else {
        return Err("ack_not_object");
    };
    let require_true = |key: &str, reason: &'static str| -> Result<(), &'static str> {
        match object.get(key) {
            Some(Value::Bool(true)) => Ok(()),
            _ => Err(reason),
        }
    };
    require_true("ok", "ack_ok_not_true")?;
    require_true("dbClosed", "ack_db_closed_not_true")?;
    require_true("checkpointed", "ack_checkpointed_not_true")?;
    require_true("drained", "ack_drained_not_true")?;
    require_true("actorOk", "ack_actor_ok_not_true")?;

    let rollback_attempted = match object.get("rollbackAttempted") {
        Some(Value::Bool(value)) => *value,
        _ => return Err("ack_rollback_attempted_missing_or_invalid"),
    };
    let rollback_succeeded = match object.get("rollbackSucceeded") {
        Some(Value::Bool(value)) => *value,
        _ => return Err("ack_rollback_succeeded_missing_or_invalid"),
    };
    let rolled_back = match object.get("rolledBack") {
        Some(Value::Bool(value)) => *value,
        _ => return Err("ack_rolled_back_missing_or_invalid"),
    };
    if rollback_attempted && !rollback_succeeded {
        return Err("ack_rollback_failed");
    }
    if rollback_attempted != rollback_succeeded || rollback_attempted != rolled_back {
        return Err("ack_rollback_inconsistent");
    }

    for (key, missing_reason, present_reason) in [
        ("closeError", "ack_close_error_missing", "ack_close_error_present"),
        (
            "rollbackError",
            "ack_rollback_error_missing",
            "ack_rollback_error_present",
        ),
        (
            "checkpointError",
            "ack_checkpoint_error_missing",
            "ack_checkpoint_error_present",
        ),
    ] {
        match object.get(key) {
            Some(Value::Null) => {}
            Some(_) => return Err(present_reason),
            None => return Err(missing_reason),
        }
    }
    match object.get("errors") {
        Some(Value::Array(items)) if items.is_empty() => {}
        Some(Value::Array(_)) => return Err("ack_errors_present"),
        Some(_) => return Err("ack_errors_not_array"),
        None => return Err("ack_errors_missing"),
    }

    let Some(checkpoint) = object.get("checkpoint") else {
        return Err("ack_checkpoint_missing");
    };
    let Some(checkpoint) = checkpoint.as_object() else {
        return Err("ack_checkpoint_not_object");
    };
    let busy = match checkpoint.get("busy").and_then(Value::as_u64) {
        Some(value) => value,
        None => return Err("ack_checkpoint_busy_invalid"),
    };
    if busy != 0 {
        return Err("ack_checkpoint_busy_not_zero");
    }
    let checkpointed = match checkpoint.get("checkpointed").and_then(Value::as_u64) {
        Some(value) => value,
        None => return Err("ack_checkpoint_checkpointed_invalid"),
    };
    let log = match checkpoint.get("log").and_then(Value::as_u64) {
        Some(value) => value,
        None => return Err("ack_checkpoint_log_invalid"),
    };
    if checkpointed != log {
        return Err("ack_checkpoint_incomplete");
    }
    Ok(())
}

fn handle_stdout_line(
    shared: &Arc<Shared>,
    generation: u64,
    bytes: &[u8],
    ready_tx: &mut Option<mpsc::Sender<Result<Value, RpcError>>>,
) -> Result<(), RpcError> {
    let message: Value = serde_json::from_slice(bytes).map_err(|_| {
        protocol_error(
            "stdout_invalid_json",
            bytes.len(),
            "sidecar stdout line is not valid JSON",
        )
    })?;
    match message.get("type").and_then(Value::as_str) {
        Some("ready") => {
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Ok(message));
            }
            return Ok(());
        }
        Some("fatal") => {
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Err(parse_error(message.get("error"))));
            }
            return Ok(());
        }
        Some("shutdown_complete") => {
            {
                let mut info = shared
                    .shutdown_info
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *info = Some(message.clone());
            }
            let flag = |name: &str| message.get(name).and_then(Value::as_bool).unwrap_or(false);
            let already_rejected = shared.shutdown_rejected.load(Ordering::SeqCst);
            let validation = validate_shutdown_ack(&message);
            if let Ok(()) = validation {
                if !already_rejected {
                    shared.shutdown_confirmed.store(true, Ordering::SeqCst);
                    log_app(
                        shared,
                        "info",
                        "sidecar_shutdown_complete",
                        json!({
                            "generation": generation,
                            "ok": true,
                            "dbClosed": true,
                            "rolledBack": flag("rolledBack"),
                            "rollbackAttempted": flag("rollbackAttempted"),
                            "rollbackSucceeded": flag("rollbackSucceeded"),
                            "checkpointed": true,
                            "drained": true,
                            "actorOk": flag("actorOk"),
                        }),
                    );
                    return Ok(());
                }
            }
            let reason = validation.err().unwrap_or("ack_after_rejection");
            shared.shutdown_confirmed.store(false, Ordering::SeqCst);
            shared.shutdown_rejected.store(true, Ordering::SeqCst);
            {
                let mut inner = lock_inner(shared);
                inner.last_error = Some(format!("sidecar shutdown rejected: {reason}"));
            }
            log_app(
                shared,
                "error",
                "sidecar_shutdown_rejected",
                json!({
                    "generation": generation,
                    "reason": reason,
                    "ok": flag("ok"),
                    "dbClosed": flag("dbClosed"),
                    "rolledBack": flag("rolledBack"),
                    "rollbackAttempted": flag("rollbackAttempted"),
                    "rollbackSucceeded": flag("rollbackSucceeded"),
                    "checkpointed": flag("checkpointed"),
                    "drained": flag("drained"),
                    "actorOk": flag("actorOk"),
                }),
            );
            return Ok(());
        }
        _ => {}
    }
    let id = message.get("id").and_then(Value::as_u64).ok_or_else(|| {
        protocol_error(
            "stdout_unexpected_message",
            bytes.len(),
            "sidecar stdout message has no recognized type/id",
        )
    })?;
    let ok = message.get("ok").and_then(Value::as_bool).ok_or_else(|| {
        protocol_error(
            "stdout_malformed_response",
            bytes.len(),
            "sidecar response has no boolean ok field",
        )
    })?;
    let outcome = if ok {
        PendingResult::Value(message.get("result").cloned().unwrap_or(Value::Null))
    } else {
        PendingResult::Error(parse_error(message.get("error")))
    };
    let mut pending = lock_pending(shared);
    if let Some(sender) = pending.remove(&id) {
        let _ = sender.send(outcome);
    }
    Ok(())
}

fn spawn_process(shared: &Arc<Shared>, generation: u64) -> Result<LiveProcess, RpcError> {
    let spec = shared.spec.clone();
    shared.shutdown_confirmed.store(false, Ordering::SeqCst);
    shared.shutdown_rejected.store(false, Ordering::SeqCst);
    {
        let mut info = shared
            .shutdown_info
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *info = None;
    }
    let mut command = Command::new(&spec.node_bin);
    command.arg(&spec.entry);
    command.args(&spec.args);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command.env("D0B_DESKTOP_SHELL", "tauri");
    if spec.clear_path {
        // Production: the bundled Node/sidecar must work with an empty PATH.
        command.env("PATH", "");
        command.env_remove("NODE_OPTIONS");
    }
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }

    let mut child = command.spawn().map_err(|error| {
        RpcError::new(
            "SIDECAR_SPAWN_FAILED",
            format!("failed to spawn `{}`: {error}", spec.node_bin.display()),
        )
    })?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| RpcError::new("SIDECAR_SPAWN_FAILED", "sidecar stdin pipe unavailable"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| RpcError::new("SIDECAR_SPAWN_FAILED", "sidecar stdout pipe unavailable"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| RpcError::new("SIDECAR_SPAWN_FAILED", "sidecar stderr pipe unavailable"))?;
    let pid = child.id();
    let stdin = Arc::new(Mutex::new(Some(stdin)));
    let (ready_tx, ready_rx) = mpsc::channel::<Result<Value, RpcError>>();

    // stderr pump: sanitize sidecar diagnostics to allowlisted metadata -> logs/sidecar.log.
    let shared_stderr = Arc::clone(shared);
    let _ = thread::Builder::new()
        .name(format!("d0b-stderr-{generation}"))
        .spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut line_bytes: Vec<u8> = Vec::new();
            loop {
                line_bytes.clear();
                match reader.read_until(b'\n', &mut line_bytes) {
                    Ok(0) => break,
                    Ok(_) => {
                        if line_bytes.len() > MAX_STDERR_LINE {
                            log_app(
                                &shared_stderr,
                                "warn",
                                "sidecar_stderr_oversized",
                                json!({ "generation": generation, "bytes": line_bytes.len() }),
                            );
                            continue;
                        }
                        let text = String::from_utf8_lossy(&line_bytes);
                        let sanitized = sanitize_sidecar_line(generation, &text);
                        if !sanitized.is_empty() {
                            if let Ok(record) = serde_json::from_str::<Value>(&sanitized) {
                                append_log_line(&shared_stderr, &format!("sidecar.log"), &record);
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });

    // stdout pump: bounded streaming line parser (max MAX_IPC_BYTES excluding LF).
    let shared_reader = Arc::clone(shared);
    let reader_spawn = thread::Builder::new()
        .name(format!("d0b-stdout-{generation}"))
        .spawn(move || {
            let mut stdout = stdout;
            let mut chunk = [0u8; STDOUT_CHUNK];
            let mut line: Vec<u8> = Vec::with_capacity(4096);
            let mut ready_tx = Some(ready_tx);
            let mut violation: Option<RpcError> = None;
            'read: loop {
                match stdout.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        let mut i = 0;
                        while i < n {
                            let byte = chunk[i];
                            if byte == b'\n' {
                                let trimmed_len = if line.last() == Some(&b'\r') {
                                    line.len() - 1
                                } else {
                                    line.len()
                                };
                                if trimmed_len > 0 {
                                    let line_slice = &line[..trimmed_len];
                                    if let Err(error) = handle_stdout_line(
                                        &shared_reader,
                                        generation,
                                        line_slice,
                                        &mut ready_tx,
                                    ) {
                                        violation = Some(error);
                                        break 'read;
                                    }
                                }
                                line.clear();
                            } else {
                                if line.len() >= MAX_IPC_BYTES {
                                    violation = Some(protocol_error(
                                        "stdout_line_limit",
                                        line.len() + 1,
                                        "sidecar stdout line exceeds the IPC limit",
                                    ));
                                    break 'read;
                                }
                                line.push(byte);
                            }
                            i += 1;
                        }
                    }
                    Err(_) => break,
                }
            }
            if let Some(error) = violation {
                let stage = error
                    .details
                    .as_ref()
                    .and_then(|details| details.get("stage"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let bytes = error
                    .details
                    .as_ref()
                    .and_then(|details| details.get("bytes"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                log_app(
                    &shared_reader,
                    "error",
                    "ipc_protocol_violation",
                    json!({ "generation": generation, "stage": stage, "bytes": bytes }),
                );
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(Err(error.clone()));
                }
                disconnect(&shared_reader, generation, error);
                return;
            }
            if !line.is_empty() {
                let error = protocol_error(
                    "stdout_missing_lf",
                    line.len(),
                    "sidecar stdout ended with an unterminated line",
                );
                log_app(
                    &shared_reader,
                    "error",
                    "ipc_protocol_violation",
                    json!({ "generation": generation, "stage": "stdout_missing_lf", "bytes": line.len() }),
                );
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(Err(error.clone()));
                }
                disconnect(&shared_reader, generation, error);
                return;
            }
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Err(RpcError::new(
                    "SIDECAR_EXITED",
                    "sidecar exited before becoming ready",
                )));
            }
            disconnect(
                &shared_reader,
                generation,
                RpcError::new("SIDECAR_EXITED", "sidecar process exited unexpectedly"),
            );
        });

    if let Err(error) = reader_spawn {
        let _ = child.kill();
        let _ = child.wait();
        return Err(RpcError::new(
            "SIDECAR_SPAWN_FAILED",
            format!("failed to start stdout reader thread: {error}"),
        ));
    }

    match ready_rx.recv_timeout(READY_TIMEOUT) {
        Ok(Ok(ready)) => Ok(LiveProcess {
            child,
            stdin,
            pid,
            ready,
            generation,
        }),
        Ok(Err(error)) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(error)
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(RpcError::new(
                "SIDECAR_READY_TIMEOUT",
                format!("sidecar did not become ready within {}s", READY_TIMEOUT.as_secs()),
            ))
        }
    }
}

/// Called from a stdout pump thread at EOF or protocol violation: fail pending
/// requests with `pending_error`, reap the child and restart with backoff
/// unless shutdown was requested or a newer generation is live.
fn disconnect(shared: &Arc<Shared>, generation: u64, pending_error: RpcError) {
    {
        let mut inner = lock_inner(shared);
        if inner.shutting_down.load(Ordering::SeqCst) || inner.generation != generation {
            return;
        }
        let live_generation = inner.live.as_ref().map(|live| live.generation);
        match live_generation {
            Some(live_generation) if live_generation == generation => {
                if let Some(mut dead) = inner.live.take() {
                    let _ = dead.child.try_wait();
                    let _ = dead.child.kill();
                    let _ = dead.child.wait();
                }
            }
            Some(_) => return,
            None => {}
        }
        {
            let mut pending = lock_pending(shared);
            for (_, sender) in pending.drain() {
                let _ = sender.send(PendingResult::Error(pending_error.clone()));
            }
        }
        inner.restarts = inner.restarts.saturating_add(1);
        let restarts = inner.restarts;
        inner.state = "restarting".to_string();
        inner.last_error = Some(format!(
            "sidecar generation {generation} disconnected ({}); restart attempt #{restarts}",
            pending_error.code
        ));
        log_app(
            shared,
            "warn",
            "sidecar_disconnected",
            json!({ "generation": generation, "code": pending_error.code, "restarts": restarts }),
        );
        let shift = restarts.saturating_sub(1).min(4);
        let backoff = INITIAL_BACKOFF
            .saturating_mul(1u32 << shift)
            .min(MAX_BACKOFF);
        drop(inner);
        thread::sleep(backoff);
    }

    let mut inner = lock_inner(shared);
    if inner.shutting_down.load(Ordering::SeqCst) || inner.live.is_some() || inner.generation != generation {
        return;
    }
    let next_generation = generation.saturating_add(1);
    match spawn_process(shared, next_generation) {
        Ok(live) => {
            let pid = live.pid;
            inner.live = Some(live);
            inner.generation = next_generation;
            inner.state = "running".to_string();
            log_app(
                shared,
                "info",
                "sidecar_restarted",
                json!({ "generation": next_generation, "pid": pid }),
            );
        }
        Err(error) => {
            inner.state = "restarting".to_string();
            inner.last_error = Some(format!("restart failed: {}", error.code));
            log_app(
                shared,
                "error",
                "sidecar_restart_failed",
                json!({ "generation": generation, "code": error.code }),
            );
            drop(inner);
            let shared_retry = Arc::clone(shared);
            let _ = thread::Builder::new()
                .name("d0b-restart-retry".to_string())
                .spawn(move || {
                    thread::sleep(RESTART_RETRY_DELAY);
                    disconnect(
                        &shared_retry,
                        generation,
                        RpcError::new("SIDECAR_EXITED", "sidecar process exited unexpectedly"),
                    );
                });
        }
    }
}

impl SidecarManager {
    fn from_spec(spec: SpawnSpec, shutdown_budget: Duration) -> Self {
        let shared = Shared {
            inner: Mutex::new(Inner {
                live: None,
                state: "stopped".to_string(),
                restarts: 0,
                last_error: None,
                next_id: 1,
                generation: 0,
                shutting_down: AtomicBool::new(false),
            }),
            pending: Mutex::new(HashMap::new()),
            spec,
            shutdown_budget,
            log_dir: None,
            shutdown_confirmed: AtomicBool::new(false),
            shutdown_rejected: AtomicBool::new(false),
            shutdown_info: Mutex::new(None),
        };
        Self {
            shared: Arc::new(shared),
        }
    }

    /// Explicit constructor used by tests with a fake or development sidecar.
    pub fn new(
        node_bin: impl Into<String>,
        entry: PathBuf,
        db_path: Option<PathBuf>,
        cwd: Option<PathBuf>,
    ) -> Self {
        let mut args = Vec::new();
        if let Some(db_path) = db_path {
            args.push("--db".to_string());
            args.push(db_path.to_string_lossy().into_owned());
        }
        Self::from_spec(
            SpawnSpec {
                node_bin: PathBuf::from(node_bin.into()),
                entry,
                args,
                cwd,
                clear_path: false,
            },
            DEFAULT_SHUTDOWN_BUDGET,
        )
    }

    /// Production constructor: bundled node.exe + staged production sidecar
    /// bundle under `<resource_dir>/resources/...`; storage is passed with
    /// `--storage` and PATH is cleared for the sidecar process. No system Node
    /// lookup, no env overrides, no temp fallback.
    pub fn production(
        resource_dir: &Path,
        storage_dir: &Path,
        app_version: &str,
    ) -> Result<Self, RpcError> {
        let node_bin = resource_dir.join("resources").join("node").join("node.exe");
        let entry = resource_dir
            .join("resources")
            .join("sidecar")
            .join("index.mjs");
        if !node_bin.is_file() {
            return Err(RpcError::new(
                "BUNDLED_NODE_MISSING",
                format!("bundled Node runtime not found at {}", node_bin.display()),
            ));
        }
        if !entry.is_file() {
            return Err(RpcError::new(
                "SIDECAR_BUNDLE_MISSING",
                format!("production sidecar bundle not found at {}", entry.display()),
            ));
        }
        let mut manager = Self::from_spec(
            SpawnSpec {
                node_bin,
                entry,
                args: vec![
                    "--storage".to_string(),
                    storage_dir.to_string_lossy().into_owned(),
                    "--app-version".to_string(),
                    app_version.to_string(),
                ],
                cwd: None,
                clear_path: true,
            },
            DEFAULT_SHUTDOWN_BUDGET,
        );
        if let Some(shared) = Arc::get_mut(&mut manager.shared) {
            shared.log_dir = Some(storage_dir.join("logs"));
        }
        Ok(manager)
    }

    /// Test hook: override the unified shutdown grace period.
    pub fn with_shutdown_budget(mut self, budget: Duration) -> Self {
        if let Some(shared) = Arc::get_mut(&mut self.shared) {
            shared.shutdown_budget = budget;
        }
        self
    }

    /// Test hook / explicit log directory for sanitized diagnostics.
    pub fn with_log_dir(mut self, dir: Option<PathBuf>) -> Self {
        if let Some(shared) = Arc::get_mut(&mut self.shared) {
            shared.log_dir = dir;
        }
        self
    }

    /// Starts the sidecar if it is not running and waits for the ready handshake.
    pub fn start(&self) -> Result<SidecarStatus, RpcError> {
        self.ensure_started()
    }

    fn ensure_started(&self) -> Result<SidecarStatus, RpcError> {
        let mut inner = lock_inner(&self.shared);
        if inner.live.is_some() {
            return Ok(status_from(&inner));
        }
        if inner.shutting_down.load(Ordering::SeqCst) {
            return Err(RpcError::new("SHUTTING_DOWN", "sidecar manager is shutting down"));
        }
        let generation = inner.generation.saturating_add(1);
        match spawn_process(&self.shared, generation) {
            Ok(live) => {
                inner.live = Some(live);
                inner.generation = generation;
                inner.state = "running".to_string();
                inner.last_error = None;
                Ok(status_from(&inner))
            }
            Err(error) => {
                inner.state = "failed".to_string();
                inner.last_error = Some(error.code.clone());
                Err(error)
            }
        }
    }

    /// Current supervision state.
    pub fn status(&self) -> SidecarStatus {
        status_from(&lock_inner(&self.shared))
    }

    /// Last shutdown confirmation frame received from the sidecar (if any).
    pub fn last_shutdown(&self) -> Option<Value> {
        self.shared
            .shutdown_info
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Whether the sidecar sent a valid `shutdown_complete` acknowledgement
    /// during shutdown. A rejected or incomplete acknowledgement keeps this false.
    pub fn shutdown_confirmed(&self) -> bool {
        self.shared.shutdown_confirmed.load(Ordering::SeqCst)
    }

    /// Whether a `shutdown_complete` frame was explicitly rejected.
    pub fn shutdown_rejected(&self) -> bool {
        self.shared.shutdown_rejected.load(Ordering::SeqCst)
    }

    /// Sends one RPC request and waits for its response.
    pub fn rpc(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        if self.shared.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).shutting_down.load(Ordering::SeqCst) {
            return Err(RpcError::new("SHUTTING_DOWN", "sidecar manager is shutting down"));
        }
        if method.is_empty() || method.len() > 100 {
            return Err(RpcError::new(
                "INVALID_REQUEST",
                "method must be a non-empty string up to 100 chars",
            ));
        }
        if !params.is_null() && !params.is_object() {
            return Err(RpcError::new("INVALID_REQUEST", "params must be a JSON object or null"));
        }

        let (id, stdin) = {
            let mut inner = lock_inner(&self.shared);
            if inner.live.is_none() {
                drop(inner);
                self.ensure_started()?;
                inner = lock_inner(&self.shared);
            }
            let id = inner.next_id;
            inner.next_id = inner.next_id.wrapping_add(1);
            let stdin = match inner.live.as_ref() {
                Some(live) => Arc::clone(&live.stdin),
                None => return Err(RpcError::new("SIDECAR_UNAVAILABLE", "sidecar is not running")),
            };
            (id, stdin)
        };

        let request = json!({ "id": id, "method": method, "params": params });
        let line = match serde_json::to_string(&request) {
            Ok(line) => line,
            Err(error) => {
                return Err(RpcError::new(
                    "SERIALIZATION_ERROR",
                    format!("failed to serialize request: {error}"),
                ));
            }
        };
        // Rust-side IPC limit: checked BEFORE registering/sending the request.
        check_request_size(line.len())?;

        let (tx, rx) = mpsc::channel::<PendingResult>();
        lock_pending(&self.shared).insert(id, tx);

        let write_result = {
            let mut guard = stdin.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            match guard.as_mut() {
                None => Err(RpcError::new("SHUTTING_DOWN", "sidecar stdin is closed")),
                Some(writer) => writer
                    .write_all(line.as_bytes())
                    .and_then(|_| writer.write_all(b"\n"))
                    .and_then(|_| writer.flush())
                    .map_err(|error| {
                        RpcError::new(
                            "SIDECAR_WRITE_FAILED",
                            format!("failed to write request to sidecar: {error}"),
                        )
                    }),
            }
        };
        if let Err(error) = write_result {
            lock_pending(&self.shared).remove(&id);
            return Err(error);
        }

        match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(PendingResult::Value(value)) => Ok(value),
            Ok(PendingResult::Error(error)) => Err(error),
            Err(_) => {
                lock_pending(&self.shared).remove(&id);
                Err(RpcError::new(
                    "SIDECAR_TIMEOUT",
                    format!("sidecar did not answer `{method}` within {}s", REQUEST_TIMEOUT.as_secs()),
                ))
            }
        }
    }

    /// Unified graceful shutdown. Rejects new RPCs, closes the sidecar's stdin
    /// (after any active writer releases it), waits up to `shutdown_budget` for
    /// both process exit and the `shutdown_complete` confirmation, kills the
    /// child only if the budget expires, and fails any still-pending calls.
    pub fn shutdown(&self) {
        let live = {
            let mut inner = lock_inner(&self.shared);
            if inner.shutting_down.swap(true, Ordering::SeqCst) {
                return;
            }
            inner.live.take()
        };
        let Some(LiveProcess { mut child, stdin, .. }) = live else {
            let mut inner = lock_inner(&self.shared);
            inner.state = "stopped".to_string();
            return;
        };

        // Close stdin only after any active request writer has released it.
        {
            let mut guard = stdin.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let _ = guard.take();
        }

        let deadline = Instant::now() + self.shared.shutdown_budget;
        let mut exited = false;
        loop {
            if !exited {
                match child.try_wait() {
                    Ok(Some(_)) => exited = true,
                    Ok(None) => {}
                    Err(_) => exited = true,
                }
            }
            let confirmed = self.shared.shutdown_confirmed.load(Ordering::SeqCst);
            let rejected = self.shared.shutdown_rejected.load(Ordering::SeqCst);
            if confirmed && exited {
                break;
            }
            // Policy: an explicit rejection ends the wait immediately; the child
            // is killed below if it has not already exited. Silence still waits
            // for the full grace budget.
            if rejected {
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        let forced_kill = if !exited {
            let _ = child.kill();
            let _ = child.wait();
            true
        } else {
            false
        };
        let confirmed = self.shared.shutdown_confirmed.load(Ordering::SeqCst);
        let rejected = self.shared.shutdown_rejected.load(Ordering::SeqCst);
        let shutdown = self.last_shutdown();
        let flag = |name: &str| {
            shutdown
                .as_ref()
                .and_then(|value| value.get(name).and_then(Value::as_bool))
                .unwrap_or(false)
        };
        log_app(
            &self.shared,
            if confirmed && !forced_kill && !rejected { "info" } else { "warn" },
            "shutdown_finished",
            json!({
                "confirmed": confirmed,
                "forcedKill": forced_kill,
                "reason": if rejected { Some("ack_rejected") } else if !confirmed { Some("ack_missing") } else { None },
                "budgetMs": self.shared.shutdown_budget.as_millis() as u64,
                "dbClosed": flag("dbClosed"),
                "rolledBack": flag("rolledBack"),
                "rollbackAttempted": flag("rollbackAttempted"),
                "rollbackSucceeded": flag("rollbackSucceeded"),
                "checkpointed": flag("checkpointed"),
                "drained": flag("drained"),
            }),
        );
        {
            let mut pending = lock_pending(&self.shared);
            for (_, sender) in pending.drain() {
                let _ = sender.send(PendingResult::Error(RpcError::new(
                    "SHUTTING_DOWN",
                    "sidecar manager is shutting down",
                )));
            }
        }
        let mut inner = lock_inner(&self.shared);
        inner.state = if confirmed {
            "stopped".to_string()
        } else {
            "shutdown_failed".to_string()
        };
        if !confirmed && inner.last_error.is_none() {
            inner.last_error = Some(if rejected {
                "sidecar shutdown acknowledgement was rejected".to_string()
            } else {
                "sidecar shutdown was not confirmed".to_string()
            });
        }
    }
}
