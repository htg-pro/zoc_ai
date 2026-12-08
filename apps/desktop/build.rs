//! Tauri build script — zoc-agent-chat-rebuild R3.4, R14.2.
//!
//! Declares the **application ACL manifest**, which is what makes
//! `capabilities/default.json` an allowlist for our own commands rather than
//! only for plugin commands.
//!
//! Why this exists at all: in Tauri v2 the ACL gates plugin commands by
//! default, and application commands registered through `generate_handler!` are
//! reachable from the webview whether or not any capability mentions them —
//! `tauri`'s IPC layer only consults the ACL for an app command once the app has
//! declared a manifest (`RuntimeAuthority::has_app_manifest`). So without this
//! file, listing `agent_runtime_endpoint` in a capability would be decoration,
//! and R14.2's later revocation of `secret_get` (task 26.2) would revoke
//! nothing.
//!
//! Consequences a reader needs to know before editing the list:
//!
//! - Every command in `lib.rs`'s `generate_handler!` must appear **here**, or
//!   `tauri-macros` removes it from the handler at compile time.
//! - Every command the renderer invokes must also appear in
//!   `capabilities/default.json` as `allow-<kebab-case-name>`, or the invoke is
//!   refused at runtime.
//! - A command declared here and *omitted* from the capability is registered in
//!   Rust and unreachable from the webview. That is the point for
//!   `runtime_secret_get`, which is a runtime-facing credential path and must
//!   never be callable from the renderer.
//!
//! `tests/capability_allowlist.rs` asserts all three, so a drift between the
//! handler, this list, and the capability fails `cargo test` rather than a user's
//! session.

/// Every `#[tauri::command]` registered in `lib.rs`'s `generate_handler!`.
///
/// Order mirrors the handler so the two lists can be diffed by eye.
const COMMANDS: &[&str] = &[
    // sidecar / status
    "agent_port",
    "agent_status",
    // Secret_Vault (R14)
    "secret_get",
    "secret_set",
    "secret_clear",
    "secret_has",
    "secret_backend_status",
    // Runtime-facing only: deliberately absent from the capability set.
    "runtime_secret_get",
    // filesystem
    "fs_list_dir",
    "fs_read_text",
    "fs_write_text",
    "workspace_read_document",
    "workspace_save_document",
    "execution_sandbox_status",
    "fs_watch_start",
    "fs_watch_stop",
    "fs_stat",
    "fs_create_file",
    "fs_create_dir",
    "fs_rename",
    "fs_move",
    "fs_delete",
    "fs_duplicate",
    "fs_reveal",
    // search & replace
    "fs_search",
    "fs_search_paths",
    "workspace_replace_preview",
    "workspace_replace_apply",
    // source control
    "git_status",
    "git_workspace_snapshot",
    "git_workspace_action",
    "github_pr_status",
    "github_pr_credential",
    "github_pr_preview",
    "github_pr_discard",
    "github_pr_publish",
    "git_diff",
    "git_stage",
    "git_unstage",
    "git_discard",
    "git_commit",
    "git_branches",
    "git_pull",
    "git_push",
    "git_log",
    "git_conflicts",
    "git_blame",
    // checks & tasks
    "run_check",
    "lsp_workspace_trust",
    "lsp_open",
    "lsp_read",
    "lsp_write",
    "lsp_close",
    // Settings → Developer's inspector switch.
    "toggle_devtools",
    "devtools_open",
    "run_task",
    // patch application
    "workspace_rollback",
    "workspace_checkpoints",
    "workspace_checkpoint_preview",
    // Local provenance ledger (ui-rebuild UR7)
    "provenance_query",
    "provenance_export",
    "provenance_commit_trailer",
    // workspace, onboarding, telemetry
    "desktop_config_get",
    "desktop_config_set",
    // Local-model list, Desktop_Core-owned (R13.6, task 22.1)
    "local_models_get",
    "local_models_set",
    // Settings scopes on disk (ui-rebuild UR4.1, UR4.3, task 6.2)
    "settings_scope_get",
    "settings_scope_set",
    "set_workspace_root",
    "legacy_detect",
    "legacy_import",
    "telemetry_log",
    "telemetry_event",
    "telemetry_stats",
    "telemetry_drain",
    "telemetry_clear",
    // Response feedback, written to ~/.zoc-studio/feedback.jsonl (02-main-screens.md §2.6)
    "agent_feedback_append",
    // Central network policy and guarded updater (ui-rebuild UR8)
    "offline_status",
    "offline_set",
    "network_check",
    "updater_check",
    "updater_status",
    "updater_install",
    "updater_acknowledge_recovery",
    // local model server
    "llamacpp_load",
    "llamacpp_unload",
    "llamacpp_status",
    // The accelerators the resolved engine can offload to (05-settings-pages.md §5.10).
    "llamacpp_devices",
    // Downloadable llama.cpp builds, over the project's own releases (§5.9). All six were registered in
    // `generate_handler!` and declared in neither this list nor `capabilities/default.json`, so
    // tauri-macros stripped them at compile time and the renderer's calls resolved to nothing: Settings
    // → Runtime's "Check llama.cpp releases" and every install button were dead in the shipped app, and
    // the Hardware page's device probe with them. `tests/capability_allowlist.rs` is the guard.
    "engine_registry_list",
    "engine_inventory",
    "engine_install",
    "engine_install_cancel",
    "engine_select",
    "engine_uninstall",
    // read-only LAN share
    "share_session",
    "share_session_stop",
    "share_session_status",
    // crash reporting & restart
    "agent_crash_reports",
    "agent_crash_reports_clear",
    "agent_restart",
    // Agent_Runtime endpoint handoff (R3.4, R3.8) and hardware-fit probe (R13.6)
    "agent_runtime_endpoint",
    "agent_runtime_status",
    "runtime_restart",
    "local_model_hardware_fit",
    // The machine's own figures, no model in hand (03-onboarding.md §3.2)
    "probe_hardware",
    // Startup preflight (P3 item 18)
    "preflight",
    // GGUF header facts: block count, and whether the model is MoE (`--cpu-moe` eligibility).
    "gguf_metadata",
    // Model_Catalog browse (doc/requirements.md R1, R2)
    "model_catalog_search",
    "model_catalog_repo_files",
    // Model_Catalog downloads (doc/requirements.md R3)
    "model_catalog_download_start",
    "model_catalog_download_cancel",
    // Model_Catalog resume & disk management (doc/requirements.md R5, R6)
    "model_catalog_list_paused",
    "model_catalog_download_resume",
    "model_catalog_discard_paused",
    "model_catalog_disk_usage",
    "model_catalog_delete_weights",
    // Model_Catalog registration into the existing model system (R4.3)
    "model_catalog_context_length",
    // Per-Run worktree isolation (ui-rebuild UR9)
    "worktree_create",
    "worktree_review_preview",
    "worktree_review_apply",
    "worktree_remove",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
