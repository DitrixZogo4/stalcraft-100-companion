pub mod sidecar;

use serde_json::Value;
use sidecar::{RpcError, SidecarManager, SidecarStatus};
use std::sync::Arc;

/// Forwards one RPC call to the Node sidecar. Blocking stdio I/O runs on a
/// blocking worker thread so the async runtime stays responsive (health,
/// window events and sidecar_status never wait behind a slow sidecar call).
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
        Err(error) => Err(RpcError::new("IPC_JOIN_ERROR", format!("rpc task failed: {error}"))),
    }
}

#[tauri::command]
fn sidecar_status(state: tauri::State<'_, Arc<SidecarManager>>) -> SidecarStatus {
    state.status()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let manager = Arc::new(SidecarManager::from_env());
    // Start eagerly; if Node or the sidecar script is missing the window still
    // opens and later rpc calls retry the start, returning structured errors.
    if let Err(error) = manager.start() {
        eprintln!("[d0a] sidecar failed to start: {}: {}", error.code, error.message);
    }
    let shutdown_manager = Arc::clone(&manager);
    tauri::Builder::default()
        .manage(manager)
        .invoke_handler(tauri::generate_handler![rpc, sidecar_status])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |_app_handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                shutdown_manager.shutdown();
            }
        });
}
