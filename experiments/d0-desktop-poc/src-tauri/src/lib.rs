pub mod sidecar;

use serde_json::{json, Value};
use sidecar::{RpcError, SidecarManager, SidecarStatus};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;
use url::Url;

/// Forwards one RPC call to the bundled Node sidecar. Blocking stdio I/O runs
/// on a blocking worker thread so the async runtime stays responsive.
#[tauri::command]
async fn rpc(
    state: tauri::State<'_, Arc<SidecarManager>>,
    method: String,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    let manager = Arc::clone(&state);
    let params = params.unwrap_or(Value::Null);
    match tauri::async_runtime::spawn_blocking(move || manager.rpc(&method, params)).await {
        Ok(result) => result,
        Err(error) => Err(RpcError::new(
            "IPC_JOIN_ERROR",
            format!("rpc task failed: {error}"),
        )),
    }
}

#[tauri::command]
fn sidecar_status(state: tauri::State<'_, Arc<SidecarManager>>) -> SidecarStatus {
    state.status()
}

/// Resolves and prepares the persistent storage directory:
/// `%LOCALAPPDATA%\StalcraftCompanion\` with user.db, content/, media/,
/// backups/, logs/. There is NO fallback: any error is returned to the caller.
fn resolve_storage_dir(app: &tauri::AppHandle) -> Result<PathBuf, RpcError> {
    let local = app.path().local_data_dir().map_err(|error| {
        RpcError::new(
            "STORAGE_PATH_UNAVAILABLE",
            format!("cannot resolve local app data directory: {error}"),
        )
    })?;
    let dir = local.join("StalcraftCompanion");
    if !dir.is_absolute() {
        return Err(RpcError::new(
            "STORAGE_PATH_UNAVAILABLE",
            "resolved storage directory is not absolute",
        ));
    }
    for sub in ["content", "media", "backups", "logs"] {
        let sub_dir = dir.join(sub);
        std::fs::create_dir_all(&sub_dir).map_err(|error| {
            RpcError::new(
                "STORAGE_UNAVAILABLE",
                format!("cannot create storage directory {}: {error}", sub_dir.display()),
            )
        })?;
    }
    // Writability probe; failure must surface, never silently fall back to TEMP.
    let probe = dir
        .join("logs")
        .join(format!(".write-probe-{}", std::process::id()));
    std::fs::write(&probe, b"ok").map_err(|error| {
        RpcError::new(
            "STORAGE_UNAVAILABLE",
            format!("storage directory is not writable ({}): {error}", dir.display()),
        )
    })?;
    let _ = std::fs::remove_file(&probe);
    Ok(dir)
}

fn resolve_resource_dir(app: &tauri::AppHandle) -> Result<PathBuf, RpcError> {
    app.path().resource_dir().map_err(|error| {
        RpcError::new(
            "RESOURCE_DIR_UNAVAILABLE",
            format!("cannot resolve application resource directory: {error}"),
        )
    })
}

fn build_production_manager(app: &tauri::AppHandle) -> Result<(Arc<SidecarManager>, PathBuf), RpcError> {
    let storage_dir = resolve_storage_dir(app)?;
    let resource_dir = resolve_resource_dir(app)?;
    let version = app.package_info().version.to_string();
    let manager = SidecarManager::production(&resource_dir, &storage_dir, &version)?;
    Ok((Arc::new(manager), storage_dir))
}

fn print_json_line(value: &Value) {
    println!("{value}");
    let _ = std::io::stdout().flush();
}

#[derive(Debug)]
enum HeadlessMode {
    Version,
    Rpc { method: String, params_file: String },
    Update { endpoint: String },
    RestartProbe,
    Unknown(String),
}

fn parse_headless(args: &[String]) -> Option<HeadlessMode> {
    if args.get(1).map(String::as_str) != Some("--headless") {
        return None;
    }
    let command = args.get(2).map(String::as_str).unwrap_or("");
    match command {
        "version" => Some(HeadlessMode::Version),
        "rpc" => Some(HeadlessMode::Rpc {
            method: args.get(3).cloned().unwrap_or_default(),
            params_file: args.get(4).cloned().unwrap_or_else(|| "-".to_string()),
        }),
        "update" => Some(HeadlessMode::Update {
            endpoint: args.get(3).cloned().unwrap_or_default(),
        }),
        "restart-probe" => Some(HeadlessMode::RestartProbe),
        other => Some(HeadlessMode::Unknown(other.to_string())),
    }
}

fn headless_error(code: &str, message: impl Into<String>, details: Option<Value>) -> i32 {
    let error = RpcError {
        code: code.to_string(),
        message: message.into(),
        details,
    };
    print_json_line(&json!({ "ok": false, "error": error.to_json() }));
    1
}

fn read_params_file(params_file: &str) -> Result<Value, RpcError> {
    let raw = if params_file == "-" {
        let mut buffer = String::new();
        std::io::stdin().read_to_string(&mut buffer).map_err(|error| {
            RpcError::new("INVALID_INPUT", format!("cannot read params from stdin: {error}"))
        })?;
        buffer
    } else {
        std::fs::read_to_string(params_file).map_err(|error| {
            RpcError::new(
                "INVALID_INPUT",
                format!("cannot read params file {params_file}: {error}"),
            )
        })?
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    let parsed: Value = serde_json::from_str(trimmed)
        .map_err(|error| RpcError::new("INVALID_INPUT", format!("params file is not valid JSON: {error}")))?;
    if !parsed.is_null() && !parsed.is_object() {
        return Err(RpcError::new(
            "INVALID_REQUEST",
            "params must be a JSON object or null",
        ));
    }
    Ok(parsed)
}

fn run_headless_version(app: &tauri::AppHandle) -> i32 {
    let version = app.package_info().version.to_string();
    let storage = resolve_storage_dir(app).ok();
    let resource = resolve_resource_dir(app).ok();
    print_json_line(&json!({
        "ok": true,
        "version": version,
        "storageDir": storage,
        "resourceDir": resource,
    }));
    0
}

fn run_headless_rpc(app: &tauri::AppHandle, method: String, params_file: String) -> i32 {
    let (manager, _storage) = match build_production_manager(app) {
        Ok(value) => value,
        Err(error) => return headless_error(&error.code, error.message, error.details),
    };
    if let Err(error) = manager.start() {
        manager.shutdown();
        return headless_error(&error.code, error.message, error.details);
    }
    let params = match read_params_file(&params_file) {
        Ok(value) => value,
        Err(error) => {
            manager.shutdown();
            return headless_error(&error.code, error.message, error.details);
        }
    };
    let result = manager.rpc(&method, params);
    manager.shutdown();
    match result {
        Ok(value) => {
            print_json_line(&json!({ "ok": true, "result": value }));
            0
        }
        Err(error) => headless_error(&error.code, error.message, error.details),
    }
}

fn run_headless_restart_probe(app: &tauri::AppHandle) -> i32 {
    let (manager, _storage) = match build_production_manager(app) {
        Ok(value) => value,
        Err(error) => return headless_error(&error.code, error.message, error.details),
    };
    if let Err(error) = manager.start() {
        manager.shutdown();
        return headless_error(&error.code, error.message, error.details);
    }
    let health_before = match manager.rpc("health", json!({})) {
        Ok(value) => value,
        Err(error) => {
            manager.shutdown();
            return headless_error(&error.code, error.message, error.details);
        }
    };
    let pid_before = health_before.get("pid").and_then(Value::as_u64).unwrap_or(0);
    if pid_before == 0 {
        manager.shutdown();
        return headless_error("RESTART_PROBE_FAILED", "health did not report a sidecar pid", None);
    }
    let started = std::time::Instant::now();
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid_before.to_string(), "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid_before.to_string()])
            .status();
    }
    let deadline = started + std::time::Duration::from_secs(10);
    loop {
        match manager.rpc("health", json!({})) {
            Ok(value) => {
                let elapsed = started.elapsed().as_millis() as u64;
                let pid_after = value.get("pid").and_then(Value::as_u64).unwrap_or(0);
                manager.shutdown();
                print_json_line(&json!({
                    "ok": true,
                    "restartMs": elapsed,
                    "pidBefore": pid_before,
                    "pidAfter": pid_after,
                    "restarts": manager.status().restarts,
                }));
                return 0;
            }
            Err(_) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(error) => {
                manager.shutdown();
                return headless_error(
                    "RESTART_PROBE_FAILED",
                    format!("sidecar did not recover within 10s: {}", error.code),
                    Some(error.to_json()),
                );
            }
        }
    }
}

/// Version/backup context for the final fail-closed updater control path.
#[derive(Debug, Clone)]
pub struct PreparedUpdate {
    pub current_version: String,
    pub remote_version: String,
    pub endpoint: String,
    pub pre_update_backup: Value,
    pub remote_notes: Option<String>,
}

/// Requires both the supervisor confirmation flag and a fully valid
/// `shutdown_complete` payload before any installer code may run.
fn confirm_shutdown_for_update(manager: &SidecarManager) -> Result<Value, RpcError> {
    let shutdown = manager.last_shutdown();
    if !manager.shutdown_confirmed() {
        let reason = if shutdown.is_some() {
            "shutdown_confirmation_rejected"
        } else {
            "shutdown_confirmation_missing"
        };
        return Err(RpcError::with_details(
            "PRE_UPDATE_SHUTDOWN_FAILED",
            "sidecar did not confirm safe shutdown before update install",
            json!({ "reason": reason, "shutdown": shutdown }),
        ));
    }
    let Some(shutdown) = shutdown else {
        return Err(RpcError::with_details(
            "PRE_UPDATE_SHUTDOWN_FAILED",
            "sidecar did not return a shutdown acknowledgement",
            json!({ "reason": "shutdown_ack_missing" }),
        ));
    };
    if let Err(reason) = sidecar::validate_shutdown_ack(&shutdown) {
        return Err(RpcError::with_details(
            "PRE_UPDATE_SHUTDOWN_FAILED",
            "sidecar shutdown acknowledgement failed validation",
            json!({ "reason": reason, "shutdown": shutdown }),
        ));
    }
    Ok(shutdown)
}

/// Real updater control path: shut the sidecar down, fail closed unless the
/// acknowledgement is complete, and only then prepare/report and invoke the
/// install closure (which calls `update.download_and_install` in production).
pub async fn finish_prepared_install<F, Fut>(
    manager: &SidecarManager,
    prepared: &PreparedUpdate,
    install: F,
) -> Result<(), RpcError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    manager.shutdown();
    let shutdown = confirm_shutdown_for_update(manager)?;

    // Report the install intent before calling the updater: on Windows the plugin
    // runs the NSIS installer and terminates this process itself.
    print_json_line(&json!({
        "ok": true,
        "updated": true,
        "stage": "installing",
        "currentVersion": prepared.current_version.clone(),
        "remoteVersion": prepared.remote_version.clone(),
        "endpoint": prepared.endpoint.clone(),
        "preUpdateBackup": prepared.pre_update_backup.clone(),
        "sidecarShutdown": shutdown,
    }));
    install().await.map_err(|message| {
        RpcError::with_details(
            "UPDATE_INSTALL_FAILED",
            format!("update download/verify/install failed: {message}"),
            json!({
                "currentVersion": prepared.current_version.clone(),
                "remoteVersion": prepared.remote_version.clone(),
                "remoteNotes": prepared.remote_notes.clone(),
            }),
        )
    })?;
    print_json_line(&json!({
        "ok": true,
        "updated": true,
        "stage": "installed",
        "currentVersion": prepared.current_version.clone(),
        "remoteVersion": prepared.remote_version.clone(),
    }));
    Ok(())
}

async fn run_headless_update(app: &tauri::AppHandle, endpoint: String) -> i32 {
    let current_version = app.package_info().version.to_string();
    let url = match Url::parse(&endpoint) {
        Ok(url) => url,
        Err(error) => return headless_error("INVALID_ENDPOINT", format!("invalid update endpoint: {error}"), None),
    };
    let updater = match app
        .updater_builder()
        .endpoints(vec![url])
        .and_then(|builder| builder.restart_after_install(false).build())
    {
        Ok(updater) => updater,
        Err(error) => {
            return headless_error("UPDATE_INIT_FAILED", format!("cannot initialize updater: {error}"), None);
        }
    };
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => {
            // By default the updater only offers versions strictly greater than
            // the current one, so a lower/equal version is rejected as a downgrade.
            print_json_line(&json!({
                "ok": true,
                "updated": false,
                "reason": "no_update_or_downgrade_rejected",
                "currentVersion": current_version,
                "endpoint": endpoint,
            }));
            return 0;
        }
        Err(error) => {
            return headless_error("UPDATE_CHECK_FAILED", format!("update check failed: {error}"), None);
        }
    };
    let remote_version = update.version.clone();
    let remote_body = update.body.clone();

    // Sidecar lifecycle: pre-update backup, then graceful shutdown BEFORE the executable is replaced.
    let (manager, _storage) = match build_production_manager(app) {
        Ok(value) => value,
        Err(error) => return headless_error(&error.code, error.message, error.details),
    };
    if let Err(error) = manager.start() {
        manager.shutdown();
        return headless_error(&error.code, error.message, error.details);
    }
    let backup = match manager.rpc("backups.create", json!({ "kind": "pre-update" })) {
        Ok(value) => value,
        Err(error) => {
            manager.shutdown();
            return headless_error(
                "PRE_UPDATE_BACKUP_FAILED",
                format!("pre-update backup failed: {}", error.message),
                error.details,
            );
        }
    };
    let prepared = PreparedUpdate {
        current_version: current_version.clone(),
        remote_version: remote_version.clone(),
        endpoint: endpoint.clone(),
        pre_update_backup: backup,
        remote_notes: remote_body,
    };
    match finish_prepared_install(&manager, &prepared, move || async move {
        update
            .download_and_install(|_chunk, _total| {}, || {})
            .await
            .map_err(|error| format!("{error}"))
    })
    .await
    {
        Ok(()) => 0,
        Err(error) => headless_error(&error.code, error.message, error.details),
    }
}

fn run_headless(app: &tauri::AppHandle, mode: HeadlessMode) -> i32 {
    match mode {
        HeadlessMode::Version => run_headless_version(app),
        HeadlessMode::Rpc { method, params_file } => run_headless_rpc(app, method, params_file),
        HeadlessMode::Update { endpoint } => {
            tauri::async_runtime::block_on(run_headless_update(app, endpoint))
        }
        HeadlessMode::RestartProbe => run_headless_restart_probe(app),
        HeadlessMode::Unknown(command) => headless_error(
            "UNKNOWN_HEADLESS_COMMAND",
            format!("unknown headless command: {command}"),
            None,
        ),
    }
}

fn setup_gui(app: &mut tauri::App) -> Result<Arc<SidecarManager>, String> {
    let handle = app.handle().clone();
    let (manager, _storage) =
        build_production_manager(&handle).map_err(|error| format!("{}: {}", error.code, error.message))?;
    if let Err(error) = manager.start() {
        // Window still opens; rpc calls retry the start and surface structured errors.
        let log_dir = handle
            .path()
            .local_data_dir()
            .ok()
            .map(|dir| dir.join("StalcraftCompanion").join("logs"));
        if let Some(dir) = log_dir {
            let _ = std::fs::create_dir_all(&dir);
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("app.log"))
            {
                let _ = writeln!(
                    file,
                    "{}",
                    json!({ "level": "error", "event": "sidecar_start_failed", "code": error.code })
                );
            }
        }
    }
    app.manage(Arc::clone(&manager));
    tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
        .title("Stalcraft Companion")
        .inner_size(1200.0, 840.0)
        .min_inner_size(900.0, 640.0)
        .build()
        .map_err(|error| format!("failed to create main window: {error}"))?;
    Ok(manager)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let headless = parse_headless(&args);
    let is_headless = headless.is_some();
    let shutdown_holder: Arc<Mutex<Option<Arc<SidecarManager>>>> = Arc::new(Mutex::new(None));
    let holder_setup = Arc::clone(&shutdown_holder);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![rpc, sidecar_status]);

    let builder = if is_headless {
        let headless_mode = headless;
        builder.setup(move |app| {
            let handle = app.handle().clone();
            let mode = headless_mode.unwrap_or(HeadlessMode::Version);
            let code = run_headless(&handle, mode);
            std::process::exit(code)
        })
    } else {
        builder.setup(move |app| {
            let manager = setup_gui(app)
                .map_err(|message| -> Box<dyn std::error::Error> { Box::new(std::io::Error::other(message)) })?;
            *holder_setup
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(manager);
            Ok(())
        })
    };

    let holder_run = Arc::clone(&shutdown_holder);
    builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |_app_handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let manager = holder_run
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                if let Some(manager) = manager {
                    manager.shutdown();
                }
            }
        });
}
