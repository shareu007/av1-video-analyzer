//! OpenVideoAnalyzer Tauri 2 desktop application library.

pub mod backend;
pub mod job_object;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

use crate::backend::{resolve_runtime_paths, spawn_backend, BackendStatusPayload, RunningBackend};

struct DesktopState {
    status: BackendStatusPayload,
    backend: Option<RunningBackend>,
    starting: bool,
}

impl Default for DesktopState {
    fn default() -> Self {
        Self {
            status: BackendStatusPayload::starting("Initializing OpenVideoAnalyzer desktop…"),
            backend: None,
            starting: false,
        }
    }
}

type SharedDesktopState = Arc<Mutex<DesktopState>>;

#[tauri::command]
fn get_backend_status(state: State<'_, SharedDesktopState>) -> BackendStatusPayload {
    state
        .lock()
        .map(|guard| guard.status.clone())
        .unwrap_or_else(|_| {
            BackendStatusPayload::failed("Internal state lock poisoned.", None, None)
        })
}

#[tauri::command]
fn retry_backend_start(app: AppHandle, state: State<'_, SharedDesktopState>) -> Result<(), String> {
    start_backend_async(app, Arc::clone(state.inner()));
    Ok(())
}

fn dev_repo_root() -> Option<PathBuf> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir.parent()?.parent().map(Path::to_path_buf)
}

fn start_backend_async(app: AppHandle, shared: SharedDesktopState) {
    {
        let Ok(mut guard) = shared.lock() else {
            return;
        };
        if guard.starting {
            return;
        }
        if let Some(mut old) = guard.backend.take() {
            old.shutdown();
        }
        guard.starting = true;
        guard.status = BackendStatusPayload::starting("Starting local OpenVideoAnalyzer analysis service…");
        let _ = app.emit("backend-status", guard.status.clone());
    }

    thread::spawn(move || {
        let resource_dir = app.path().resource_dir().ok();
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf));
        let snapshot_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| std::env::temp_dir().join("open-video-analyzer-desktop"))
            .join("snapshots");

        let resolution = match resolve_runtime_paths(
            resource_dir.as_deref(),
            exe_dir.as_deref(),
            snapshot_dir,
            dev_repo_root().as_deref(),
        ) {
            Ok(res) => res,
            Err(err) => {
                publish_status(
                    &app,
                    &shared,
                    BackendStatusPayload::failed(err, None, None),
                    None,
                );
                return;
            }
        };

        match spawn_backend(resolution.clone()) {
            Ok(running) => {
                let target_url = running.url.clone();
                let payload =
                    BackendStatusPayload::ready(target_url.to_string(), &running.resolution);
                publish_status(&app, &shared, payload, Some(running));

                if let Some(window) = app.get_webview_window("main") {
                    if let Err(nav_err) = window.navigate(target_url) {
                        eprintln!("open-video-analyzer-desktop: window.navigate failed: {nav_err}");
                    }
                }
            }
            Err((err, stderr_tail)) => {
                publish_status(
                    &app,
                    &shared,
                    BackendStatusPayload::failed(err, Some(&resolution), Some(stderr_tail)),
                    None,
                );
            }
        }
    });
}

fn publish_status(
    app: &AppHandle,
    shared: &SharedDesktopState,
    payload: BackendStatusPayload,
    running: Option<RunningBackend>,
) {
    if let Ok(mut guard) = shared.lock() {
        guard.starting = false;
        guard.backend = running;
        guard.status = payload.clone();
    }
    let _ = app.emit("backend-status", payload);
}

fn shutdown_backend(shared: &SharedDesktopState) {
    if let Ok(mut guard) = shared.lock() {
        if let Some(mut running) = guard.backend.take() {
            running.shutdown();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared_state: SharedDesktopState = Arc::new(Mutex::new(DesktopState::default()));
    let setup_state = Arc::clone(&shared_state);
    let exit_state = Arc::clone(&shared_state);

    let app = tauri::Builder::default()
        .manage(shared_state)
        .invoke_handler(tauri::generate_handler![
            get_backend_status,
            retry_backend_start
        ])
        .setup(move |app| {
            start_backend_async(app.handle().clone(), setup_state);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building OpenVideoAnalyzer desktop application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            shutdown_backend(&exit_state);
        }
    });
}
