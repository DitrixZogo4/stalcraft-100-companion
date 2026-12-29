//! Sidecar supervisor for the D0a desktop PoC.
//!
//! The Node sidecar is spawned directly (no shell plugin, no command string),
//! speaks JSONL over stdin/stdout and writes diagnostics to stderr. This module:
//! - resolves the sidecar entry from `D0A_SIDECAR_ENTRY` or a bundled relative path,
//! - spawns `node <entry> --db <dbPath>` with piped stdio,
//! - reads stdout lines, routes responses to waiting callers by request id and
//!   handles the `{"type":"ready", ...}` / `{"type":"fatal", ...}` handshake,
//! - restarts the sidecar with capped exponential backoff after unexpected exit,
//! - fails pending calls when the process dies,
//! - shuts down gracefully (close stdin, wait up to SHUTDOWN_GRACE, then kill).

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);
const INITIAL_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(4);
const RESTART_RETRY_DELAY: Duration = Duration::from_secs(2);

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

struct SpawnSpec {
    node_bin: String,
    entry: PathBuf,
    db_path: Option<PathBuf>,
    cwd: Option<PathBuf>,
}

impl Clone for SpawnSpec {
    fn clone(&self) -> Self {
        Self {
            node_bin: self.node_bin.clone(),
            entry: self.entry.clone(),
            db_path: self.db_path.clone(),
            cwd: self.cwd.clone(),
        }
    }
}

struct LiveProcess {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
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
}

/// Owns the sidecar process lifecycle. Cheap to clone via `Arc<SidecarManager>`.
pub struct SidecarManager {
    shared: Arc<Shared>,
}

fn env_or(name: &str, default: Option<&str>) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| default.map(str::to_string))
}

/// Default sidecar entry lookup:
/// 1. `D0A_SIDECAR_ENTRY` when set,
/// 2. `<exe dir>/../sidecar/src/index.mjs` (bundled/resources layout),
/// 3. `<crate dir>/../sidecar/src/index.mjs` (repo layout for `tauri dev` and tests).
fn default_sidecar_entry() -> PathBuf {
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(dir) = current_exe.parent() {
            let candidate = dir.join("..").join("sidecar").join("src").join("index.mjs");
            if candidate.exists() {
                return candidate;
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("sidecar")
        .join("src")
        .join("index.mjs")
}

fn truncate(text: &str, max_chars: usize) -> String {
    let mut out: String = text.chars().take(max_chars).collect();
    if text.chars().count() > max_chars {
        out.push_str("...");
    }
    out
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

fn lock_inner(shared: &Shared) -> std::sync::MutexGuard<'_, Inner> {
    shared.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Spawns one sidecar process, starts its stderr/stdout pump threads and waits
/// for the ready handshake. On failure the child is killed and reaped.
fn spawn_process(shared: &Arc<Shared>, generation: u64) -> Result<LiveProcess, RpcError> {
    let spec = &shared.spec;
    let mut command = Command::new(&spec.node_bin);
    command.arg(&spec.entry);
    if let Some(db_path) = &spec.db_path {
        command.arg("--db").arg(db_path);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command.env("D0A_DESKTOP_SHELL", "tauri");
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }

    let mut child = command.spawn().map_err(|error| {
        RpcError::new(
            "SIDECAR_SPAWN_FAILED",
            format!("failed to spawn `{}`: {error}", spec.node_bin),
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
    let stdin = Arc::new(Mutex::new(stdin));
    let (ready_tx, ready_rx) = mpsc::channel::<Result<Value, RpcError>>();

    // stderr pump: forward JSONL diagnostics to the host's stderr, prefixed with the generation.
    let _ = thread::Builder::new()
        .name(format!("d0a-stderr-{generation}"))
        .spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    eprintln!("[d0a-sidecar:{generation}] {line}");
                }
            }
        });

    // stdout pump: ready/fatal handshake, response routing by id, EOF -> disconnect handling.
    let shared_reader = Arc::clone(shared);
    let reader_spawn = thread::Builder::new()
        .name(format!("d0a-stdout-{generation}"))
        .spawn(move || {
            let mut ready_tx = Some(ready_tx);
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                let message: Value = match serde_json::from_str(&line) {
                    Ok(value) => value,
                    Err(_) => {
                        eprintln!(
                            "[d0a-sidecar:{generation}] ignoring non-JSON stdout line: {}",
                            truncate(&line, 200)
                        );
                        continue;
                    }
                };
                match message.get("type").and_then(Value::as_str) {
                    Some("ready") => {
                        if let Some(tx) = ready_tx.take() {
                            let _ = tx.send(Ok(message));
                        }
                        continue;
                    }
                    Some("fatal") => {
                        if let Some(tx) = ready_tx.take() {
                            let _ = tx.send(Err(parse_error(message.get("error"))));
                        }
                        continue;
                    }
                    _ => {}
                }
                if let Some(id) = message.get("id").and_then(Value::as_u64) {
                    let outcome = if message.get("ok").and_then(Value::as_bool) == Some(true) {
                        PendingResult::Value(message.get("result").cloned().unwrap_or(Value::Null))
                    } else {
                        PendingResult::Error(parse_error(message.get("error")))
                    };
                    let mut map = shared_reader
                        .pending
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(sender) = map.remove(&id) {
                        let _ = sender.send(outcome);
                    }
                }
            }
            // stdout EOF: if the ready handshake never arrived, fail it explicitly.
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Err(RpcError::new(
                    "SIDECAR_EXITED",
                    "sidecar exited before becoming ready",
                )));
            }
            handle_disconnect(&shared_reader, generation);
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

/// Called from a stdout pump thread when the sidecar's stdout reached EOF.
/// Fails pending requests and restarts the process with capped exponential
/// backoff unless shutdown was requested or a newer generation is live.
fn handle_disconnect(shared: &Arc<Shared>, generation: u64) {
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
            let mut pending = shared
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for (_, sender) in pending.drain() {
                let _ = sender.send(PendingResult::Error(RpcError::new(
                    "SIDECAR_EXITED",
                    "sidecar process exited unexpectedly",
                )));
            }
        }
        inner.restarts = inner.restarts.saturating_add(1);
        let restarts = inner.restarts;
        inner.state = "restarting".to_string();
        inner.last_error = Some(format!(
            "sidecar generation {generation} exited unexpectedly; restart attempt #{restarts}"
        ));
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
            eprintln!(
                "[d0a-sidecar] restarted as generation {next_generation} (pid {pid}) after unexpected exit"
            );
        }
        Err(error) => {
            inner.state = "restarting".to_string();
            inner.last_error = Some(format!("restart failed: {}: {}", error.code, error.message));
            drop(inner);
            let shared_retry = Arc::clone(shared);
            let _ = thread::Builder::new()
                .name("d0a-restart-retry".to_string())
                .spawn(move || {
                    thread::sleep(RESTART_RETRY_DELAY);
                    handle_disconnect(&shared_retry, generation);
                });
        }
    }
}

impl SidecarManager {
    /// Explicit constructor (used by tests with a fake sidecar entry).
    pub fn new(
        node_bin: impl Into<String>,
        entry: PathBuf,
        db_path: Option<PathBuf>,
        cwd: Option<PathBuf>,
    ) -> Self {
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
            spec: SpawnSpec {
                node_bin: node_bin.into(),
                entry,
                db_path,
                cwd,
            },
        };
        Self {
            shared: Arc::new(shared),
        }
    }

    /// Reads configuration from the environment:
    /// - `D0A_NODE_BIN` (default `node` on PATH)
    /// - `D0A_SIDECAR_ENTRY` (default: bundled/repo relative `sidecar/src/index.mjs`)
    /// - `D0A_DB_PATH` (optional; the sidecar falls back to a per-user temp path)
    pub fn from_env() -> Self {
        let node_bin = env_or("D0A_NODE_BIN", Some("node")).unwrap_or_else(|| "node".to_string());
        let entry = env_or("D0A_SIDECAR_ENTRY", None)
            .map(PathBuf::from)
            .unwrap_or_else(default_sidecar_entry);
        let db_path = env_or("D0A_DB_PATH", None).map(PathBuf::from);
        Self::new(node_bin, entry, db_path, None)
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
                inner.last_error = Some(format!("{}: {}", error.code, error.message));
                Err(error)
            }
        }
    }

    /// Current supervision state (never blocks on sidecar I/O for long).
    pub fn status(&self) -> SidecarStatus {
        status_from(&lock_inner(&self.shared))
    }

    /// Sends one RPC request and waits for its response.
    /// Returns the sidecar's structured error unchanged in `Err(RpcError)`.
    pub fn rpc(&self, method: &str, params: Value) -> Result<Value, RpcError> {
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

        let (tx, rx) = mpsc::channel::<PendingResult>();
        self.shared
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id, tx);

        let request = json!({ "id": id, "method": method, "params": params });
        let line = match serde_json::to_string(&request) {
            Ok(line) => line,
            Err(error) => {
                self.shared
                    .pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&id);
                return Err(RpcError::new(
                    "SERIALIZATION_ERROR",
                    format!("failed to serialize request: {error}"),
                ));
            }
        };
        {
            let mut writer = stdin.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let write_result = writer
                .write_all(line.as_bytes())
                .and_then(|_| writer.write_all(b"\n"))
                .and_then(|_| writer.flush());
            if let Err(error) = write_result {
                self.shared
                    .pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&id);
                return Err(RpcError::new(
                    "SIDECAR_WRITE_FAILED",
                    format!("failed to write request to sidecar: {error}"),
                ));
            }
        }

        match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(PendingResult::Value(value)) => Ok(value),
            Ok(PendingResult::Error(error)) => Err(error),
            Err(_) => {
                self.shared
                    .pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&id);
                Err(RpcError::new(
                    "SIDECAR_TIMEOUT",
                    format!("sidecar did not answer `{method}` within {}s", REQUEST_TIMEOUT.as_secs()),
                ))
            }
        }
    }

    /// Graceful shutdown: closes the sidecar's stdin, waits up to SHUTDOWN_GRACE
    /// for a clean exit (the sidecar drains in-flight work and exits 0), then
    /// force-kills if needed. Fails any still-pending requests. Idempotent.
    pub fn shutdown(&self) {
        let live = {
            let mut inner = lock_inner(&self.shared);
            if inner.shutting_down.swap(true, Ordering::SeqCst) {
                return;
            }
            inner.live.take()
        };
        if let Some(LiveProcess {
            mut child, stdin, ..
        }) = live
        {
            // Dropping the last stdin sender closes the pipe; the sidecar sees EOF.
            drop(stdin);
            let deadline = Instant::now() + SHUTDOWN_GRACE;
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => {
                        if Instant::now() >= deadline {
                            let _ = child.kill();
                            let _ = child.wait();
                            break;
                        }
                        thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => {
                        let _ = child.kill();
                        break;
                    }
                }
            }
        }
        {
            let mut pending = self
                .shared
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for (_, sender) in pending.drain() {
                let _ = sender.send(PendingResult::Error(RpcError::new(
                    "SHUTTING_DOWN",
                    "sidecar manager is shutting down",
                )));
            }
        }
        let mut inner = lock_inner(&self.shared);
        inner.state = "stopped".to_string();
    }
}
