//! Tauri shell entry point. Owns the agent-sidecar supervisor, exposes IPC
//! commands for the frontend (sidecar status, secrets, filesystem ops,
//! patch application, workspace onboarding, telemetry), and forwards FS
//! watcher + sidecar status events on `fs://changed` / `agent://status`.

mod backend_lease;
mod canonical_runtime_descriptor;
mod checks;
mod command_sandbox;
mod engine_install;
mod engine_registry;
mod fs_commands;
mod gguf;
mod git;
mod hardware_fit;
mod language_servers;
mod llama_server;
mod model_catalog;
mod net_guard;
mod patch;
mod preflight;
mod provenance;
mod runtime_bridge;
mod search_commands;
mod secrets;
mod share;
mod sidecar;
mod task_command_limits;
mod updater;
mod workspace;
mod worktree;

use std::sync::Arc;

use crate::fs_commands::WatcherState;
use crate::llama_server::LlamaPool;
use crate::share::ShareState;
use crate::sidecar::{AgentRuntimeSupervisor, AgentStatus, AgentSupervisor};
use crate::workspace::WorkspaceState;

#[tauri::command]
fn agent_port(state: tauri::State<'_, Arc<AgentSupervisor>>) -> Option<u16> {
    state.status.lock().port
}

#[tauri::command]
fn agent_status(state: tauri::State<'_, Arc<AgentSupervisor>>) -> AgentStatus {
    state.current()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,zoc_studio_desktop=debug".into()),
        )
        .init();

    let supervisor: Arc<AgentSupervisor> = Arc::new(AgentSupervisor::default());
    let runtime_supervisor: Arc<AgentRuntimeSupervisor> =
        Arc::new(AgentRuntimeSupervisor::default());
    let watcher: Arc<WatcherState> = Arc::new(WatcherState::default());
    let workspace: Arc<WorkspaceState> = Arc::new(WorkspaceState::default());
    // UR10.1: one supervisor per resident model, not one global server. The
    // single-model default lives in `llamacpp_load`, not here.
    let llama_server: Arc<LlamaPool> = Arc::new(LlamaPool::default());
    let net_guard: Arc<net_guard::NetGuard> = Arc::new(net_guard::NetGuard::from_process());
    let guarded_updater: Arc<updater::GuardedUpdaterState> =
        Arc::new(updater::GuardedUpdaterState::default());
    let share: Arc<ShareState> = Arc::new(ShareState::default());
    // The Secret_Vault probes its backend at construction (R14.7), so the
    // degraded state is known before the first key is entered rather than
    // discovered on the first save.
    let vault: Arc<secrets::SecretVault> = Arc::new(secrets::SecretVault::system());
    // The loopback transport the Agent_Runtime reaches Desktop_Core through
    // (R6.1, R14.10): a separate OS process cannot invoke a Tauri command.
    let bridge: Arc<runtime_bridge::RuntimeBridge> =
        Arc::new(runtime_bridge::RuntimeBridge::new(llama_server.clone()));
    // One checkpoint store for both callers (zoc-agent-chat-rebuild R10.5–R10.7): the
    // Agent_Runtime captures a checkpoint through the loopback bridge when it applies hunks, and
    // the renderer rolls one back through `workspace_rollback` from the receipt on the plan card.
    // Two stores would mean a checkpoint the control offering to undo it could not see.
    let checkpoints: Arc<zoc_studio_hotpath::checkpoint::CheckpointStore> = Arc::new(
        zoc_studio_hotpath::checkpoint::CheckpointStore::new(runtime_bridge::checkpoint_dir()),
    );
    // One `run_id → worktree` registry for both callers (ui-rebuild UR9.1): the
    // `worktree_create` command binds a Run, and the loopback bridge resolves that Run's
    // paths against the binding. Two registries would mean a Run isolated by the command
    // whose writes still landed in the main checkout.
    let run_roots: Arc<worktree::RunRoots> = Arc::new(worktree::RunRoots::default());
    // Seed the in-memory workspace state from any persisted desktop.json so
    // FS commands work immediately after boot, even before the UI explicitly
    // pushes a workspace root via `set_workspace_root`.
    {
        let cfg = workspace::load_config();
        // Validated rather than trusted (plan §5). This is the boot seed, so an invalid persisted root
        // used to be installed before anything could refuse it — and every later confinement check is a
        // prefix comparison against whatever landed here.
        workspace.set(workspace::validated_config_root(
            cfg.workspace_root.as_ref(),
        ));
    }

    // NOTE: we deliberately do NOT register `tauri_plugin_log` here. Both it
    // and the `tracing_subscriber` above install a global `log` logger, and
    // `log::set_logger` panics if called twice. The desktop code logs via the
    // `tracing` macros, so `tracing_subscriber` is the single source of truth.
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}))
        // The native updater commands enforce release qualification and signed
        // provenance. The renderer has no direct updater plugin capability.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(supervisor.clone())
        .manage(runtime_supervisor.clone())
        .manage(watcher.clone())
        .manage(workspace.clone())
        .manage(llama_server.clone())
        .manage(net_guard.clone())
        .manage(guarded_updater)
        .manage(share.clone())
        .manage(vault.clone())
        .manage(git::github::PullRequests::default())
        .manage(bridge.clone())
        .manage(checkpoints.clone())
        .manage(run_roots.clone())
        // Model_Catalog downloads (doc/requirements.md R3). Managed rather than
        // module-static so the cancel command and the streaming task reach the
        // same handle map — a second manager would leave cancels writing to a
        // flag nobody polls.
        .manage(Arc::new(model_catalog::DownloadManager::default()))
        // Engine installs (Settings → Runtime). One slot rather than a map: only one engine can be
        // selected, so a second concurrent install has nothing to be for — and the cancel command has
        // to reach the same handle the streaming task polls.
        .manage(Arc::new(engine_install::EngineInstaller::default()))
        .setup({
            let supervisor = supervisor.clone();
            let runtime_supervisor = runtime_supervisor.clone();
            let vault = vault.clone();
            let bridge = bridge.clone();
            let checkpoints = checkpoints.clone();
            let run_roots = run_roots.clone();
            move |app| {
                let handle = app.handle().clone();
                // Before anything is spawned: kill whatever a previous run left behind (P3 item 19).
                // A `SIGKILL`'d app tells its children nothing, so they keep holding their loopback
                // ports — and the next launch's runtime then waits at `starting` for a port that is
                // taken. Identity-checked, so a recycled pid is dropped rather than signalled.
                backend_lease::adopt_this_run();
                // Preflight second, and logged rather than acted on (P3 item 18).
                //
                // It does not block the spawns below, deliberately: a machine with no engine still
                // has a working editor, a source-control panel and a settings surface, and refusing
                // to start the supervisors would turn one missing binary into an app that does
                // nothing. What it buys is the *record* — when the runtime then sits at `starting`,
                // the reason is the line above it in the log instead of a guess.
                preflight::log_report(&preflight::preflight());
                // Start the bridge before the runtime, so the first spawn already
                // has a URL to be given.
                runtime_bridge::start(
                    bridge.clone(),
                    vault.clone(),
                    runtime_supervisor.clone(),
                    workspace.clone(),
                    run_roots.clone(),
                    checkpoints.clone(),
                    net_guard.clone(),
                );
                sidecar::supervise(handle.clone(), supervisor.clone());
                // The runtime is supervised alongside the Python sidecar rather
                // than after it. It reads Workspace_Services' port on every
                // spawn, so it tolerates starting first and needs no ordering
                // guarantee between the two.
                sidecar::supervise_runtime(
                    handle.clone(),
                    runtime_supervisor.clone(),
                    supervisor.clone(),
                );
                // R14.8: the vault owns *when* there is something to say about
                // its backend; the shell owns the emit. Installing the publisher
                // announces the probed backend once, so the renderer's degraded
                // notice does not wait for a first write, and every later tier
                // change — a keychain that goes away mid-session, or comes back —
                // reaches the same subscriber without a restart.
                {
                    let events = handle.clone();
                    vault.set_status_publisher(Box::new(move |status| {
                        use tauri::Emitter;
                        let _ = events.emit(secrets::STATUS_EVENT, status);
                    }));
                }
                Ok(())
            }
        })
        .on_window_event({
            let supervisor = supervisor.clone();
            let runtime_supervisor = runtime_supervisor.clone();
            let bridge = bridge.clone();
            let llama_server = llama_server.clone();
            let share = share.clone();
            move |_window, event| {
                if let tauri::WindowEvent::Destroyed = event {
                    supervisor.shutdown();
                    // R3.7: no orphan. Same proven path as the Python sidecar.
                    runtime_supervisor.shutdown();
                    bridge.shutdown();
                    llama_server.shutdown();
                    // Never leave a LAN listener behind after the window closes.
                    share.stop();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            agent_port,
            agent_status,
            secrets::secret_get,
            secrets::secret_set,
            secrets::secret_clear,
            secrets::secret_has,
            secrets::secret_backend_status,
            secrets::runtime_secret_get,
            fs_commands::fs_list_dir,
            fs_commands::fs_read_text,
            fs_commands::fs_write_text,
            fs_commands::workspace_read_document,
            fs_commands::workspace_save_document,
            command_sandbox::execution_sandbox_status,
            fs_commands::fs_watch_start,
            fs_commands::fs_watch_stop,
            fs_commands::fs_stat,
            fs_commands::fs_create_file,
            fs_commands::fs_create_dir,
            fs_commands::fs_rename,
            fs_commands::fs_move,
            fs_commands::fs_delete,
            fs_commands::fs_duplicate,
            fs_commands::fs_reveal,
            search_commands::fs_search,
            search_commands::fs_search_paths,
            search_commands::workspace_replace_preview,
            search_commands::workspace_replace_apply,
            git::git_status,
            git::git_workspace_snapshot,
            git::git_workspace_action,
            git::github::github_pr_status,
            git::github::github_pr_credential,
            git::github::github_pr_preview,
            git::github::github_pr_discard,
            git::github::github_pr_publish,
            worktree::review::worktree_review_preview,
            worktree::review::worktree_review_apply,
            git::git_diff,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            git::git_branches,
            git::git_pull,
            git::git_push,
            git::git_log,
            git::git_conflicts,
            git::git_blame,
            checks::run_check,
            language_servers::lsp_workspace_trust,
            language_servers::lsp_open,
            language_servers::lsp_read,
            language_servers::lsp_write,
            language_servers::lsp_close,
            // Settings → Developer's inspector switch (tauri `devtools` feature).
            checks::toggle_devtools,
            checks::devtools_open,
            checks::run_task,
            patch::workspace_rollback,
            patch::workspace_checkpoints,
            patch::workspace_checkpoint_preview,
            provenance::provenance_query,
            provenance::provenance_export,
            provenance::provenance_commit_trailer,
            net_guard::offline_status,
            net_guard::offline_set,
            net_guard::network_check,
            updater::updater_check,
            updater::updater_status,
            updater::updater_install,
            updater::updater_acknowledge_recovery,
            workspace::desktop_config_get,
            workspace::desktop_config_set,
            workspace::local_models_get,
            workspace::local_models_set,
            workspace::settings_scope_get,
            workspace::settings_scope_set,
            workspace::set_workspace_root,
            workspace::legacy_detect,
            workspace::legacy_import,
            workspace::telemetry_log,
            workspace::telemetry_event,
            workspace::telemetry_stats,
            workspace::telemetry_drain,
            workspace::telemetry_clear,
            workspace::agent_feedback_append,
            llama_server::llamacpp_load,
            llama_server::llamacpp_unload,
            llama_server::llamacpp_status,
            llama_server::llamacpp_devices,
            share::share_session,
            share::share_session_stop,
            share::share_session_status,
            sidecar::agent_crash_reports,
            sidecar::agent_crash_reports_clear,
            sidecar::agent_restart,
            // ── Agent_Runtime (zoc-agent-chat-rebuild R3.4, R3.8, R13.6) ──
            sidecar::agent_runtime_endpoint,
            sidecar::agent_runtime_status,
            sidecar::runtime_restart,
            hardware_fit::local_model_hardware_fit,
            hardware_fit::probe_hardware,
            // Engine, loopback, data directory, disk and memory, before the shell claims ready
            // (P3 item 18).
            preflight::preflight,
            // The header facts a placement decision needs — block count, and whether the model is
            // Mixture-of-Experts and so has the `--cpu-moe` option a dense model does not.
            gguf::gguf_metadata,
            // ── Model_Catalog (doc/requirements.md R1, R2) ──
            model_catalog::model_catalog_search,
            model_catalog::model_catalog_repo_files,
            // ── Model_Catalog downloads (doc/requirements.md R3) ──
            model_catalog::model_catalog_download_start,
            model_catalog::model_catalog_download_cancel,
            // ── Model_Catalog resume & disk (doc/requirements.md R5, R6) ──
            model_catalog::model_catalog_list_paused,
            model_catalog::model_catalog_download_resume,
            model_catalog::model_catalog_discard_paused,
            model_catalog::model_catalog_disk_usage,
            model_catalog::model_catalog_delete_weights,
            // ── Model_Catalog registration (doc/requirements.md R4.3) ──
            model_catalog::model_catalog_context_length,
            // ── Engine registry (Settings → Runtime §5.9) ──
            engine_registry::engine_registry_list,
            engine_install::engine_inventory,
            engine_install::engine_install,
            engine_install::engine_install_cancel,
            engine_install::engine_select,
            engine_install::engine_uninstall,
            // ── Per-Run worktree isolation (doc/ui-rebuild UR9) ──
            worktree::worktree_create,
            worktree::worktree_remove,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
