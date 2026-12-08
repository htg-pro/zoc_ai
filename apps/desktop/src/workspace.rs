//! Workspace + legacy-migration helpers.
//!
//! The frontend's onboarding flow asks the user to pick a workspace, then
//! we persist that choice in `~/.zoc-studio/desktop.json` and check the
//! `legacy/` directory for an old Zoc AI config we can import.
//!
//! Additionally exposes a `WorkspaceState` shared via Tauri-managed state
//! holding the currently-active workspace root. All filesystem and patch
//! commands consult this state to ensure they only ever read/write inside
//! the user's chosen workspace — never anywhere else on disk.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::sidecar::{AgentRuntimeSupervisor, AgentSupervisor};

/// Shared, mutable handle to the active workspace root. Filesystem and
/// patch commands take this as `tauri::State` and reject any operation
/// whose target path escapes the canonicalized root.
#[derive(Default)]
pub struct WorkspaceState {
    pub root: Mutex<Option<PathBuf>>,
    pub(crate) language_servers: Mutex<crate::language_servers::Sessions>,
}

impl WorkspaceState {
    pub fn get(&self) -> Option<PathBuf> {
        self.root.lock().clone()
    }

    pub fn set(&self, p: Option<PathBuf>) {
        let mut selected = self.root.lock();
        if *selected != p {
            self.language_servers.lock().revoke();
        }
        *selected = p;
    }
}

/// Resolve `target` against the active workspace root and ensure the
/// resulting path stays inside it. Accepts both absolute and relative
/// inputs. For paths that don't exist yet (e.g. a file we're about to
/// create), the parent directory must exist and be inside the root.
pub fn ensure_within_workspace(state: &WorkspaceState, target: &Path) -> Result<PathBuf, String> {
    let root = state
        .get()
        .ok_or_else(|| "no workspace root configured".to_string())?;
    ensure_within_root(&root, target)
}

/// The same confinement, against a root the caller names.
///
/// Split out for ui-rebuild UR9: an isolated Run's paths resolve against its own
/// worktree, not against the process-wide workspace root, and there must be
/// exactly **one** implementation of "is this path inside that directory" for both
/// cases. A second copy is the shape a confinement bypass takes — a fix applied to
/// one caller and not the other.
pub fn ensure_within_root(root: &Path, target: &Path) -> Result<PathBuf, String> {
    let root_canon =
        std::fs::canonicalize(root).map_err(|e| format!("workspace root invalid: {e}"))?;

    let joined = if target.is_absolute() {
        target.to_path_buf()
    } else {
        root_canon.join(target)
    };

    let resolved = if joined.exists() {
        std::fs::canonicalize(&joined).map_err(|e| e.to_string())?
    } else {
        // Canonicalize the nearest existing ancestor, then reattach every
        // missing component. This permits transaction writes to create nested
        // parents without weakening confinement or accepting `..` escapes.
        let mut ancestor = joined.as_path();
        while !ancestor.exists() {
            ancestor = ancestor
                .parent()
                .ok_or_else(|| format!("bad path: {}", joined.display()))?;
        }
        let ancestor_canon = std::fs::canonicalize(ancestor)
            .map_err(|e| format!("ancestor of {}: {e}", joined.display()))?;
        let suffix = joined
            .strip_prefix(ancestor)
            .map_err(|e| format!("bad path {}: {e}", joined.display()))?;
        if suffix.components().any(|component| {
            matches!(
                component,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        }) {
            return Err(format!(
                "path {} contains unsafe traversal",
                joined.display()
            ));
        }
        ancestor_canon.join(suffix)
    };

    if !resolved.starts_with(&root_canon) {
        return Err(format!(
            "path {} is outside the active workspace ({})",
            resolved.display(),
            root_canon.display()
        ));
    }
    // Defence in depth against TOCTOU: reject paths whose components
    // include a symlink. A malicious actor could re-target the symlink
    // between this canonicalize() and the eventual fs op, escaping the
    // workspace even though our canonical-form check passed. We accept
    // the workspace root itself being a symlink (we already followed it
    // above), but no link inside it.
    let mut walk = root_canon.clone();
    let relative = if target.is_absolute() {
        target
            .strip_prefix(root)
            .or_else(|_| joined.strip_prefix(&root_canon))
            .or_else(|_| resolved.strip_prefix(&root_canon))
    } else {
        joined
            .strip_prefix(&root_canon)
            .or_else(|_| resolved.strip_prefix(&root_canon))
    };
    if let Ok(rel) = relative {
        for comp in rel.components() {
            match comp {
                std::path::Component::CurDir => continue,
                std::path::Component::Normal(name) => walk.push(name),
                _ => {
                    return Err(format!(
                        "path {} contains unsafe traversal",
                        joined.display()
                    ));
                }
            }
            match std::fs::symlink_metadata(&walk) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return Err(format!(
                        "path {} traverses a symlink ({}); refusing for safety",
                        resolved.display(),
                        walk.display()
                    ));
                }
                _ => {}
            }
        }
    }
    Ok(resolved)
}

/// One settings scope as stored: a flat map of setting key → JSON value.
///
/// A `Map` rather than a struct because the registry that gives these keys meaning
/// is the renderer's — see [`DesktopConfig::settings_user`].
pub type SettingsMap = serde_json::Map<String, serde_json::Value>;

#[derive(Serialize, Deserialize, Default, Debug, Clone)]
pub struct DesktopConfig {
    pub workspace_root: Option<String>,
    pub first_run_done: bool,
    pub telemetry_opt_in: bool,
    #[serde(default)]
    pub legacy_imported: bool,
    /// The installed local-model list — zoc-agent-chat-rebuild R13.6, task 22.1.
    ///
    /// Held as opaque JSON objects rather than a typed struct on purpose. The
    /// `LocalModel` shape is the renderer's (`lib/local-models.ts`), it carries a
    /// dozen optional llama.cpp tuning fields, and Desktop_Core is a *store* for
    /// it, not a validator: a typed mirror here would be a second definition to
    /// keep in step, and every field added on the TypeScript side would silently
    /// drop out of the file until someone remembered this struct.
    ///
    /// Written only by [`local_models_set`]. [`desktop_config_set`] carries the
    /// stored value across untouched, so a renderer config write can never wipe
    /// the model list by omitting it.
    #[serde(default)]
    pub local_models: Vec<serde_json::Value>,
    /// The **user** settings scope — ui-rebuild UR4.1, UR4.3, designs §5.
    ///
    /// Opaque for exactly the reason `local_models` is. `lib/settings.ts` owns
    /// `SETTINGS_REGISTRY` and validates every value against it on both read and
    /// write, so a typed mirror here would be a second copy of that schema and
    /// every setting added on the TypeScript side would silently vanish on the
    /// next write.
    ///
    /// Written only by [`settings_scope_set`], and carried across untouched by
    /// [`desktop_config_set`] — a renderer config write must not be able to erase
    /// the user's settings by omitting them, which is how the model list is
    /// protected too.
    ///
    /// The *workspace* scope is not here: it lives in `<root>/.zoc/settings.json`
    /// so it travels with the project and can be read without a `$HOME`.
    #[serde(default)]
    pub settings_user: SettingsMap,
    /// Is the Hugging Face model catalog allowed to reach the network?
    /// (doc/requirements.md R8.2, task 7.1)
    ///
    /// `#[serde(default)]` on a `bool` gives `false`, which is the ship default
    /// design §11 asks for: a "local-first" app does not make its first outbound
    /// request because a user opened Settings. Every existing install therefore
    /// reads as opted-out without a migration.
    ///
    /// Unlike `local_models`, this **is** carried from the incoming config by
    /// [`desktop_config_set`] — it is a user-facing toggle whose only writer is
    /// the Settings page, so honouring the renderer's value is the point.
    #[serde(default)]
    pub catalog_enabled: bool,
    /// User-controlled half of ui-rebuild UR8's enforced offline policy.
    /// The `ZOC_OFFLINE` environment variable is deliberately not persisted;
    /// `net_guard` resolves it above this value and reports the effective state.
    #[serde(default)]
    pub offline_enabled: bool,
    /// Which downloaded `llama.cpp` build the next model load should spawn, by
    /// [`crate::engine_install::InstalledEngine`] id — `None` for the bundled
    /// sidecar, which is the default and the only option until someone installs
    /// one.
    ///
    /// Owned by `engine_select`, and carried across by [`desktop_config_set`] for
    /// the same reason as the model list: the renderer's config writers send a
    /// whole object built from an earlier read, so honouring their copy would let
    /// a stale Settings page deselect an engine chosen since it loaded.
    #[serde(default)]
    pub engine_selected: Option<String>,
}

fn config_path() -> PathBuf {
    let base = dirs::home_dir()
        .map(|h| h.join(".zoc-studio"))
        .unwrap_or_else(|| PathBuf::from("."));
    let _ = std::fs::create_dir_all(&base);
    base.join("desktop.json")
}

/// Read a config file by path. Missing or unparseable is [`DesktopConfig::default`].
///
/// Split from [`load_config`] so the read-modify-write below can be exercised
/// against a temp file rather than against `$HOME` — the same split
/// `hardware_fit.rs` makes for the same reason, and the only way these tests can
/// run without mutating the process environment.
fn read_config_at(path: &Path) -> DesktopConfig {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => DesktopConfig::default(),
    }
}

fn write_config_at(path: &Path, config: &DesktopConfig) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "The desktop configuration path has no parent.".to_string())?;
    let temporary = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    serde_json::to_writer_pretty(temporary.as_file(), config).map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

/// Persist the complete Desktop_Core configuration.
///
/// Kept crate-visible for policy owners such as `net_guard`; renderer writes
/// still go through the narrower commands below so stale UI state cannot erase
/// independently-owned fields.
pub(crate) fn write_config(config: &DesktopConfig) -> Result<(), String> {
    write_config_at(&config_path(), config)
}

/// Replace the stored model list, leaving every other config field as it was.
///
/// Read-modify-write rather than a whole-config write from the renderer: the
/// model list and the workspace root are edited from different surfaces at
/// different times, and a full-object write from either one would take the
/// other's stale copy with it.
fn set_local_models_at(
    path: &Path,
    models: Vec<serde_json::Value>,
) -> Result<Vec<serde_json::Value>, String> {
    let mut cfg = read_config_at(path);
    cfg.local_models = models;
    write_config_at(path, &cfg)?;
    Ok(cfg.local_models)
}

/// Replace the stored user settings, leaving every other config field as it was.
///
/// Read-modify-write for the same reason [`set_local_models_at`] is: the settings
/// page and the workspace picker write at different times from different surfaces.
fn set_settings_user_at(path: &Path, values: SettingsMap) -> Result<SettingsMap, String> {
    let mut cfg = read_config_at(path);
    cfg.settings_user = values;
    write_config_at(path, &cfg)?;
    Ok(cfg.settings_user)
}

/// Where the workspace scope lives: `<root>/.zoc/settings.json` (designs §5).
///
/// In the project rather than in the config dir because that is what makes it a
/// *workspace* setting: it travels with the folder, survives a machine change, and
/// — the reason it is a file and not another `desktop.json` field — the Rust side
/// and the gateway can read it straight off disk without asking the renderer.
///
/// Derived entirely from the confined root, never from a caller-supplied path, so
/// there is nothing here for [`ensure_within_workspace`] to check.
fn workspace_settings_path(state: &WorkspaceState) -> Result<PathBuf, String> {
    let root = state
        .get()
        .ok_or_else(|| "no workspace root configured".to_string())?;
    Ok(root.join(".zoc").join("settings.json"))
}

/// Missing, unreadable or malformed all read as "no overrides", which is the same
/// answer the renderer's own `sanitizeScope` gives that file.
fn read_settings_file(path: &Path) -> SettingsMap {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_settings_file(path: &Path, values: &SettingsMap) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(values).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

pub fn load_config() -> DesktopConfig {
    read_config_at(&config_path())
}

/// Persist just the workspace root into `desktop.json`, merging with the
/// existing config.
///
/// The gateway's `WorkspaceBinder` re-reads `desktop.json` on every request
/// (R1.2), so writing the switch here is what lets a running sidecar rebind to
/// a new workspace **without a restart**. `set_workspace_root` no longer relies
/// on a respawn to hand the gateway the new root through the environment.
fn persist_workspace_root(next: Option<&Path>) -> Result<(), String> {
    let mut cfg = load_config();
    cfg.workspace_root = next.map(|p| p.to_string_lossy().into_owned());
    write_config(&cfg)
}

/// Whether the workspace changed from unset to selected during onboarding.
fn is_onboarding_selection(previous: &Option<PathBuf>, next: &Option<PathBuf>) -> bool {
    previous.is_none() && next.is_some()
}

/// Python reads desktop.json on each request. The Node launch captures one
/// workspace for the task coordinator, tool scope and run admission.
fn rebind_workspace_services(
    previous: &Option<PathBuf>,
    next: &Option<PathBuf>,
    python: &AgentSupervisor,
    runtime: &AgentRuntimeSupervisor,
) {
    if is_onboarding_selection(previous, next) {
        python.restart();
    }
    if previous != next {
        runtime.restart();
    }
}

#[tauri::command]
pub fn desktop_config_get(state: tauri::State<'_, Arc<WorkspaceState>>) -> DesktopConfig {
    DesktopConfig {
        workspace_root: state.get().map(|root| root.to_string_lossy().into_owned()),
        ..load_config()
    }
}

#[tauri::command]
pub fn desktop_config_set(
    state: tauri::State<'_, Arc<WorkspaceState>>,
    supervisor: tauri::State<'_, Arc<AgentSupervisor>>,
    runtime: tauri::State<'_, Arc<AgentRuntimeSupervisor>>,
    config: DesktopConfig,
) -> Result<DesktopConfig, String> {
    // Canonicalize before persisting so the stored value and the in-memory root
    // agree, and so a bad folder is refused at the point the user chose it
    // rather than on the first file operation.
    let next = match config.workspace_root.as_deref() {
        Some(raw) => Some(canonical_workspace_root(raw)?),
        None => None,
    };
    let mut selected = state.root.lock();
    let stored = load_config();
    let config = DesktopConfig {
        workspace_root: next.as_ref().map(|p| p.to_string_lossy().into_owned()),
        // The model list and the user settings are owned by their own command
        // pairs and are never taken from the incoming config: the renderer's
        // config writers all send a whole object built from an earlier read, so
        // honouring their copy would let a stale Settings page delete a model
        // added since it loaded — or every setting changed since it loaded.
        local_models: stored.local_models,
        settings_user: stored.settings_user,
        // Same argument, one page later: `engine_select` owns this, and a Settings page that loaded
        // before an engine was chosen would otherwise send `null` and unselect it.
        engine_selected: stored.engine_selected,
        ..config
    };
    write_config(&config)?;
    let previous = std::mem::replace(&mut *selected, next.clone());
    if previous != next {
        state.language_servers.lock().revoke();
    }
    rebind_workspace_services(&previous, &next, &supervisor, &runtime);
    Ok(config)
}

/// The installed local-model list — zoc-agent-chat-rebuild R13.6, task 22.1.
///
/// Desktop_Core rather than `localStorage` because R13.6 requires the
/// hardware-fit state to come from Desktop_Core, and two stores for one list
/// guarantees they disagree: the picker would offer a model the fit probe has
/// never seen, or hide one it can measure.
#[tauri::command]
pub fn local_models_get() -> Vec<serde_json::Value> {
    load_config().local_models
}

/// Replace the stored model list, returning what was stored.
///
/// Returns the list rather than `()` so the caller's cache is seeded from the
/// file it was just written to rather than from what it hoped it wrote.
#[tauri::command]
pub fn local_models_set(models: Vec<serde_json::Value>) -> Result<Vec<serde_json::Value>, String> {
    set_local_models_at(&config_path(), models)
}

/// Read one persisted settings scope — ui-rebuild UR4.1, UR4.3, UR4.4.
///
/// One command pair for both scopes rather than two, because the renderer's job is
/// identical either way: whole-scope read, whole-scope write. Which *store* answers
/// is this function's business — the config file for `user`, the project's own
/// `.zoc/settings.json` for `workspace` — and is precisely what the caller should
/// not have to know.
///
/// An unknown scope reads as empty. A workspace read with no workspace open reads
/// as empty too: no project is open, so there are no project overrides, and that is
/// a fact rather than a failure.
#[tauri::command]
pub fn settings_scope_get(
    state: tauri::State<'_, Arc<WorkspaceState>>,
    scope: String,
) -> SettingsMap {
    match scope.as_str() {
        "user" => load_config().settings_user,
        "workspace" => workspace_settings_path(&state)
            .map(|path| read_settings_file(&path))
            .unwrap_or_default(),
        _ => SettingsMap::new(),
    }
}

/// Replace one settings scope, returning what was stored.
///
/// Returns the map rather than `()` so the caller's synchronous cache is seeded
/// from the file it was just written to, the way `local_models_set` does.
///
/// Unlike the read, an unknown scope is an **error**: a write that silently landed
/// in the wrong store would be a setting the user changed and cannot find again.
#[tauri::command]
pub fn settings_scope_set(
    state: tauri::State<'_, Arc<WorkspaceState>>,
    scope: String,
    values: SettingsMap,
) -> Result<SettingsMap, String> {
    match scope.as_str() {
        "user" => set_settings_user_at(&config_path(), values),
        "workspace" => {
            let path = workspace_settings_path(&state)?;
            write_settings_file(&path, &values)?;
            Ok(values)
        }
        other => Err(format!("unknown settings scope: {other}")),
    }
}

/// Directories that are never a workspace, resolved against `$HOME` — the plan's §5 hardening.
///
/// A workspace root is the jail every path check is measured against, so rooting at one of these would
/// put its whole contents inside the agent's reach: `workspace_list` would enumerate it, `workspace_grep`
/// would read it, and a prompt-injected model asking for `id_rsa` would be asking for a file that is
/// legitimately inside the workspace. That is the reference's bug
/// (`builtin-tools.ts:589` — a model set `workingDirectory` to `.ssh` and enumerated it) with the
/// renderer rather than the model choosing the root.
///
/// `$HOME` itself is on the list for the same reason and is the likeliest mistake: it is a directory the
/// file picker opens in, it is not a project, and accepting it turns every credential the user owns into
/// a workspace file.
///
/// Deliberately a short, explicit list rather than "refuse any dot-directory": `~/.dotfiles` is a real
/// repository people work in, and a rule that refused it would be worked around rather than obeyed.
const NEVER_A_WORKSPACE: &[&str] = &[".ssh", ".gnupg", ".aws", ".kube", ".zoc-studio"];

/// Reject a root that is a filesystem root, the home directory, or one of [`NEVER_A_WORKSPACE`].
///
/// Takes `home` as an argument so the refusals are testable without touching the developer's own home.
fn refuse_sensitive_root(canonical: &Path, home: Option<&Path>) -> Result<(), String> {
    if canonical.parent().is_none() {
        return Err(
            "the filesystem root is not a workspace: pick the project folder you want the agent to work in"
                .to_string(),
        );
    }
    let Some(home) = home else { return Ok(()) };
    if canonical == home {
        return Err(
            "your home directory is not a workspace: every file in it — keys, credentials, other \
             projects — would be inside the agent's reach. Pick a project folder."
                .to_string(),
        );
    }
    for name in NEVER_A_WORKSPACE {
        if canonical == home.join(name) {
            return Err(format!(
                "{} is not a workspace: the agent may read anything inside its root.",
                home.join(name).display()
            ));
        }
    }
    Ok(())
}

/// Resolve a user-supplied workspace root to an absolute, canonical directory.
///
/// Canonicalizing here — at the one place a root enters the shell — is what
/// makes every later confinement check a cheap prefix comparison. Storing the
/// raw string instead (the previous behaviour) meant a root given as a relative
/// path, with a trailing slash, or through a symlink produced a different string
/// than the canonical paths derived from it, so the same folder could be
/// accepted by one check and rejected by another.
///
/// A path that is not an existing directory is rejected rather than stored: a
/// file or a deleted folder is not a workspace, and accepting one only defers
/// the failure to the first operation that tries to use it.
///
/// And a *sensitive* directory is rejected outright — see [`refuse_sensitive_root`]. Canonicalising
/// first is what makes that check meaningful: `~/projects/../.ssh` and a symlink to `.ssh` both resolve
/// to the same path before it is compared.
fn canonical_workspace_root(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("workspace path is empty".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    let canonical = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("workspace not found: {trimmed} ({e})"))?;
    if !canonical.is_dir() {
        return Err(format!("workspace is not a directory: {trimmed}"));
    }
    refuse_sensitive_root(&canonical, dirs::home_dir().as_deref())?;
    Ok(canonical)
}

/// The persisted root, validated — every seed site's single entry point.
///
/// `desktop.json` is a file on disk: it survives a folder being deleted or renamed, it can be edited by
/// hand, and it is written by an older build that validated less. Three call sites used to install its
/// string with a bare `PathBuf::from`, so a stale or hand-edited config became the live jail root with no
/// check at all — which is the boundary the plan's §5 says the Rust side, not its caller, must enforce.
///
/// An invalid persisted root is dropped rather than repaired: "no workspace" is a state the whole shell
/// already handles (the runtime waits for one), and guessing a replacement would be the app choosing a
/// directory for the agent to work in.
pub fn validated_config_root(raw: Option<&String>) -> Option<PathBuf> {
    let raw = raw?;
    match canonical_workspace_root(raw) {
        Ok(root) => Some(root),
        Err(reason) => {
            tracing::warn!(%reason, "ignoring the persisted workspace root");
            None
        }
    }
}

#[tauri::command]
pub fn set_workspace_root(
    state: tauri::State<'_, Arc<WorkspaceState>>,
    supervisor: tauri::State<'_, Arc<AgentSupervisor>>,
    runtime: tauri::State<'_, Arc<AgentRuntimeSupervisor>>,
    root: Option<String>,
) -> Result<(), String> {
    let next = match root {
        Some(ref r) => Some(canonical_workspace_root(r)?),
        None => None,
    };
    let mut selected = state.root.lock();
    // Persist the switch so the gateway rebinds via desktop.json without a
    // restart. A failed save leaves the previous native workspace active.
    persist_workspace_root(next.as_deref())?;
    let previous = std::mem::replace(&mut *selected, next.clone());
    if previous != next {
        state.language_servers.lock().revoke();
    }
    rebind_workspace_services(&previous, &next, &supervisor, &runtime);
    Ok(())
}

#[derive(Serialize, Debug)]
pub struct LegacyDetection {
    pub present: bool,
    pub path: Option<String>,
    pub session_count: usize,
}

fn detect_legacy_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = dirs::home_dir() {
        for cand in [".zoc-studio-legacy", ".llamastudio", ".config/zoc-studio"] {
            let p = home.join(cand);
            if p.exists() {
                out.push(p);
            }
        }
    }
    let local = PathBuf::from("legacy");
    if local.exists() {
        out.push(local);
    }
    out
}

#[tauri::command]
pub fn legacy_detect() -> LegacyDetection {
    let dirs = detect_legacy_dirs();
    let path = dirs.first().cloned();
    let session_count = path.as_ref().map(|p| count_legacy_sessions(p)).unwrap_or(0);
    LegacyDetection {
        present: path.is_some(),
        path: path.map(|p| p.to_string_lossy().into_owned()),
        session_count,
    }
}

fn count_legacy_sessions(dir: &Path) -> usize {
    let sessions_dir = dir.join("sessions");
    if let Ok(rd) = std::fs::read_dir(&sessions_dir) {
        return rd.filter_map(|e| e.ok()).count();
    }
    0
}

#[derive(Serialize, Debug)]
pub struct LegacyImportResult {
    pub imported_sessions: usize,
    pub imported_settings: bool,
}

/// Import legacy config (best-effort). Conservative in Phase 4: flips
/// `legacy_imported` and copies any legacy `settings.json` into our
/// config dir as `legacy.settings.json`. Full session migration is owned
/// by the agent sidecar on first boot.
#[tauri::command]
pub fn legacy_import(
    state: tauri::State<'_, Arc<WorkspaceState>>,
) -> Result<LegacyImportResult, String> {
    let detection = legacy_detect();
    if !detection.present {
        return Ok(LegacyImportResult {
            imported_sessions: 0,
            imported_settings: false,
        });
    }
    let selected = state.root.lock();
    let mut cfg = load_config();
    cfg.workspace_root = selected
        .as_ref()
        .map(|root| root.to_string_lossy().into_owned());
    let mut imported_settings = false;
    if let Some(p) = detection.path.as_ref() {
        let settings = Path::new(p).join("settings.json");
        if settings.exists() {
            let dest = config_path()
                .parent()
                .map(|d| d.join("legacy.settings.json"));
            if let Some(dest) = dest {
                let _ = std::fs::copy(&settings, &dest);
                imported_settings = true;
            }
        }
    }
    cfg.legacy_imported = true;
    write_config(&cfg)?;
    Ok(LegacyImportResult {
        imported_sessions: detection.session_count,
        imported_settings,
    })
}

#[derive(Serialize, Deserialize, Debug)]
pub struct TelemetryEvent {
    pub kind: String,
    #[serde(default)]
    pub meta: serde_json::Value,
}

/// Rotate `telemetry.jsonl` once it exceeds this size (§11.2).
const TELEMETRY_MAX_BYTES: u64 = 10 * 1024 * 1024;

/// Path of the append-only telemetry store (`~/.zoc-studio/telemetry.jsonl`).
pub fn telemetry_path() -> Result<PathBuf, String> {
    let dir = dirs::home_dir()
        .map(|h| h.join(".zoc-studio"))
        .ok_or_else(|| "no home dir".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("telemetry.jsonl"))
}

/// Rotate the store to `telemetry.jsonl.1` when it grows past the size cap.
///
/// A single generation is kept deliberately: telemetry is disposable, and the
/// point of the cap is to bound disk use, not to preserve history.
fn rotate_if_needed(path: &Path) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() < TELEMETRY_MAX_BYTES {
        return;
    }
    let rotated = path.with_extension("jsonl.1");
    let _ = std::fs::rename(path, rotated);
}

/// Append one *local diagnostic* line to `~/.zoc-studio/logs/telemetry.log`.
///
/// This is the legacy, never-uploaded channel: its payloads may contain tool
/// names, file paths and other workspace detail, so it deliberately writes to a
/// different file from [`telemetry_event`] and is not readable by
/// [`telemetry_drain`]. Nothing from this file can leave the machine.
#[tauri::command]
pub fn telemetry_log(event: TelemetryEvent) -> Result<(), String> {
    let cfg = load_config();
    if !cfg.telemetry_opt_in {
        return Ok(());
    }
    let dir = dirs::home_dir()
        .map(|h| h.join(".zoc-studio").join("logs"))
        .ok_or_else(|| "no home dir".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("telemetry.log");
    append_event_line(&path, &event)
}

/// Append one *anonymous usage* event to `~/.zoc-studio/telemetry.jsonl` (§11.2).
///
/// Only events from the closed frontend schema reach this file, and only this
/// file is eligible for batch upload — that separation is what makes the
/// "no code, no file names, no personal data" promise checkable.
#[tauri::command]
pub fn telemetry_event(event: TelemetryEvent) -> Result<(), String> {
    let cfg = load_config();
    if !cfg.telemetry_opt_in {
        return Ok(());
    }
    let path = telemetry_path()?;
    rotate_if_needed(&path);
    append_event_line(&path, &event)
}

fn append_event_line(path: &Path, event: &TelemetryEvent) -> Result<(), String> {
    let line = serde_json::json!({
        "at": chrono::Utc::now().to_rfc3339(),
        "kind": event.kind,
        "meta": event.meta,
    });
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    use std::io::Write;
    writeln!(f, "{line}").map_err(|e| e.to_string())?;
    Ok(())
}

/// Local telemetry store stats, used to decide whether a batch upload is due.
#[derive(Serialize, Debug, Default)]
pub struct TelemetryStats {
    pub opted_in: bool,
    pub events: u64,
    pub bytes: u64,
    pub path: String,
}

#[tauri::command]
pub fn telemetry_stats() -> TelemetryStats {
    let cfg = load_config();
    let Ok(path) = telemetry_path() else {
        return TelemetryStats::default();
    };
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let events = std::fs::read_to_string(&path)
        .map(|text| text.lines().filter(|l| !l.trim().is_empty()).count() as u64)
        .unwrap_or(0);
    TelemetryStats {
        opted_in: cfg.telemetry_opt_in,
        events,
        bytes,
        path: path.to_string_lossy().to_string(),
    }
}

/// Read and clear the pending events, returning them for upload.
///
/// Refuses when the user has not opted in, so a caller cannot obtain a payload
/// to transmit without consent. Clearing on read is what makes the upload
/// at-most-once; a failed upload loses that batch, which is the correct
/// trade-off for disposable usage counters.
#[tauri::command]
pub fn telemetry_drain(limit: Option<usize>) -> Result<Vec<serde_json::Value>, String> {
    let cfg = load_config();
    if !cfg.telemetry_opt_in {
        return Ok(Vec::new());
    }
    let path = telemetry_path()?;
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(Vec::new());
    };
    let cap = limit.unwrap_or(usize::MAX);
    let events: Vec<serde_json::Value> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str(line).ok())
        .take(cap)
        .collect();
    let _ = std::fs::remove_file(&path);
    Ok(events)
}

/// Delete every locally stored telemetry event.
#[tauri::command]
pub fn telemetry_clear() -> Result<(), String> {
    let path = telemetry_path()?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    let rotated = path.with_extension("jsonl.1");
    if rotated.exists() {
        let _ = std::fs::remove_file(rotated);
    }
    Ok(())
}

/// One rating of one agent response — 02-main-screens.md §2.6.
///
/// `sessionId` is absent, and its absence is the honest answer rather than an omission: nothing in
/// this app produces one. `postAgentRun` returns `{ runId }` and nothing else, the agent-chat store
/// has no such field, and the only `sessionId` in the tree belongs to the ACP transport, which is a
/// different protocol carrying a different identifier. A field filled with a fabricated id would
/// make every stored rating unjoinable to anything.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackEntry {
    pub run_id: String,
    /// The model that produced the response, when the run recorded one.
    #[serde(default)]
    pub model: Option<String>,
    /// `"up"` or `"down"`. Anything else is refused rather than stored as an unknown verdict.
    pub verdict: String,
    #[serde(default)]
    pub reasons: Vec<String>,
    #[serde(default)]
    pub note: Option<String>,
}

/// Caps on what one rating may carry.
///
/// Not a guess at what the UI sends — a bound on what this file can be made to hold. The UI offers
/// four reason chips and a textarea, so these are far above any real rating and far below anything
/// that could fill a disk. Exceeded means refused, never truncated: silently storing half of what
/// somebody typed is worse than telling them it did not fit.
const FEEDBACK_MAX_REASONS: usize = 12;
const FEEDBACK_MAX_REASON_LEN: usize = 64;
const FEEDBACK_MAX_NOTE_LEN: usize = 4000;
const FEEDBACK_MAX_ID_LEN: usize = 128;

/// Validate one rating at the trust boundary. Pure, so the caps are testable without a home dir.
fn checked_feedback(entry: &FeedbackEntry) -> Result<(), String> {
    if entry.run_id.trim().is_empty() || entry.run_id.len() > FEEDBACK_MAX_ID_LEN {
        return Err("feedback needs the run it belongs to".to_string());
    }
    if entry.verdict != "up" && entry.verdict != "down" {
        return Err(format!("unknown verdict: {}", entry.verdict));
    }
    if entry.reasons.len() > FEEDBACK_MAX_REASONS {
        return Err("too many reasons for one rating".to_string());
    }
    if let Some(reason) = entry
        .reasons
        .iter()
        .find(|r| r.len() > FEEDBACK_MAX_REASON_LEN)
    {
        return Err(format!("reason is too long: {reason}"));
    }
    if entry
        .note
        .as_ref()
        .is_some_and(|n| n.len() > FEEDBACK_MAX_NOTE_LEN)
    {
        return Err(format!(
            "note is longer than {FEEDBACK_MAX_NOTE_LEN} characters"
        ));
    }
    Ok(())
}

/// Append one rating to `~/.zoc-studio/feedback.jsonl` and return the path written.
///
/// §2.6 requires this to be a command and never a network call — "Nothing leaves this machine" is
/// printed under the composer, so the write has to be somewhere that promise is enforceable rather
/// than merely intended. Three things make it so:
///
/// **The path is fixed here, not passed in.** A caller cannot name a file, so there is no path to
/// traverse out of.
///
/// **The line is built by `serde_json`, not by formatting.** A note containing a newline — or a
/// `}` and a fresh `{` — is escaped into one string, so no rating can forge a second record in an
/// append-only file that other code reads back a line at a time.
///
/// **It is not gated on `telemetry_opt_in`.** The two telemetry appenders above are, because they
/// exist to be uploaded. This is a local note the user deliberately wrote about their own run, and
/// making it disappear silently when telemetry is off would lose their words while showing them a
/// confirmation that it was saved.
///
/// §2.6 writes `~/.zoc/feedback.jsonl`. `~/.zoc-studio` is this app's home — `desktop.json`,
/// `telemetry.jsonl`, the checkpoints and the llama logs all live there — while `.zoc/` in this
/// codebase is workspace-relative (`provenance.rs`, `worktree.rs`). Writing `~/.zoc/` would create
/// a second app home one directory over from the real one.
///
/// ponytail: no rotation. Telemetry rotates at 10 MB because a program writes it; this is one line
/// per response a human rated. Add `rotate_if_needed` if a rating ever becomes automatic.
#[tauri::command]
pub fn agent_feedback_append(entry: FeedbackEntry) -> Result<String, String> {
    checked_feedback(&entry)?;
    let dir = dirs::home_dir()
        .map(|h| h.join(".zoc-studio"))
        .ok_or_else(|| "no home dir".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("feedback.jsonl");

    // Stamped here rather than accepted from the caller: one clock for the file, and a rating's
    // time is a fact about when it was stored.
    let line = serde_json::json!({
        "ts": chrono::Utc::now().to_rfc3339(),
        "runId": entry.run_id,
        "model": entry.model,
        "verdict": entry.verdict,
        "reasons": entry.reasons,
        "note": entry.note,
    });
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    use std::io::Write;
    writeln!(f, "{line}").map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sidecar::AgentPhase;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_workspace(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("zoc-workspace-{label}-{nanos}"));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn only_first_selection_is_onboarding() {
        // R1.2: only the first workspace selection (no previous) restarts the
        // sidecar. A switch between two workspaces, or clearing the workspace,
        // rebinds via desktop.json with no restart.
        let a = Some(PathBuf::from("/a"));
        let b = Some(PathBuf::from("/b"));
        assert!(is_onboarding_selection(&None, &a)); // first pick → restart
        assert!(!is_onboarding_selection(&a, &b)); // switch → no restart
        assert!(!is_onboarding_selection(&a, &None)); // clear → no restart
        assert!(!is_onboarding_selection(&None, &None)); // nothing → no restart
    }

    fn feedback(verdict: &str) -> FeedbackEntry {
        FeedbackEntry {
            run_id: "4e7c1a02-9f3b-4c1e-a1b2-c3d4e5f60718".to_string(),
            model: Some("qwen3-coder-30b".to_string()),
            verdict: verdict.to_string(),
            reasons: vec!["Wrong fix".to_string()],
            note: None,
        }
    }

    #[test]
    fn feedback_refuses_what_it_cannot_store_honestly() {
        assert!(checked_feedback(&feedback("up")).is_ok());
        assert!(checked_feedback(&feedback("down")).is_ok());
        // Any other verdict would sit in the file as a rating nobody can read back.
        assert!(checked_feedback(&feedback("maybe")).is_err());
        assert!(checked_feedback(&feedback("")).is_err());

        // A rating with no run is unjoinable to the thing it rates.
        let mut orphan = feedback("up");
        orphan.run_id = "   ".to_string();
        assert!(checked_feedback(&orphan).is_err());

        let mut long = feedback("up");
        long.note = Some("x".repeat(FEEDBACK_MAX_NOTE_LEN + 1));
        assert!(checked_feedback(&long).is_err());

        let mut many = feedback("down");
        many.reasons = vec!["r".to_string(); FEEDBACK_MAX_REASONS + 1];
        assert!(checked_feedback(&many).is_err());

        let mut wordy = feedback("down");
        wordy.reasons = vec!["r".repeat(FEEDBACK_MAX_REASON_LEN + 1)];
        assert!(checked_feedback(&wordy).is_err());
    }

    #[test]
    fn a_note_cannot_forge_a_second_record() {
        // Why the line is serialized rather than formatted: `feedback.jsonl` is read back one line
        // at a time, so a note containing a newline has to stay one record.
        let line = serde_json::json!({
            "note": "looks fine\n{\"verdict\": \"up\", \"runId\": \"forged\"}",
        })
        .to_string();
        assert_eq!(line.lines().count(), 1);
        assert!(line.contains("\\n"));
    }

    /// Two supervisors that both look healthy, so a helper that restarts nothing
    /// fails these tests instead of passing on a default value that already reads
    /// `starting`.
    fn healthy_pair() -> (AgentSupervisor, AgentRuntimeSupervisor) {
        let python = AgentSupervisor::default();
        let runtime = AgentRuntimeSupervisor::default();
        {
            let mut status = python.status.lock();
            status.status = AgentPhase::Running;
            status.running = true;
        }
        {
            let mut status = runtime.status.lock();
            status.status = AgentPhase::Running;
            status.running = true;
        }
        (python, runtime)
    }

    /// `[Guard]` ui-rebuild 12.2: the first selection restarts **both** supervisors.
    ///
    /// The runtime one was omitted, so on a first run the TS runtime only picked up
    /// the new root when its crash-backoff loop next fired — up to 30s of no agent
    /// after the folder was chosen.
    #[test]
    fn the_first_selection_restarts_both_supervisors() {
        let (python, runtime) = healthy_pair();

        rebind_workspace_services(&None, &Some(PathBuf::from("/a")), &python, &runtime);

        assert_eq!(python.current().status, AgentPhase::Starting);
        assert_eq!(
            runtime.current().status,
            AgentPhase::Starting,
            "the runtime supervisor was left to find the workspace by crashing"
        );
        assert!(!runtime.current().running);
    }

    #[test]
    fn a_workspace_switch_or_clear_restarts_only_the_workspace_bound_runtime() {
        for next in [Some(PathBuf::from("/b")), None] {
            let (python, runtime) = healthy_pair();
            rebind_workspace_services(&Some(PathBuf::from("/a")), &next, &python, &runtime);
            assert!(python.current().running);
            assert!(!runtime.current().running);
        }
        let (python, runtime) = healthy_pair();
        let unchanged = Some(PathBuf::from("/a"));
        rebind_workspace_services(&unchanged, &unchanged, &python, &runtime);
        assert!(python.current().running);
        assert!(runtime.current().running);
    }

    /// A config file in a temp directory, so nothing here reads or writes `$HOME`.
    fn temp_config(label: &str) -> PathBuf {
        temp_workspace(label).join("desktop.json")
    }

    #[cfg(unix)]
    #[test]
    fn a_config_write_leaves_preexisting_readers_on_the_previous_document() {
        use std::io::Read;

        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("desktop.json");
        let config = |workspace_root: &str| DesktopConfig {
            workspace_root: Some(workspace_root.into()),
            ..DesktopConfig::default()
        };
        write_config_at(&path, &config("/previous")).unwrap();
        let mut reader = std::fs::File::open(&path).unwrap();
        write_config_at(&path, &config("/next")).unwrap();
        let mut previous = String::new();
        reader.read_to_string(&mut previous).unwrap();
        assert_eq!(
            serde_json::from_str::<DesktopConfig>(&previous)
                .unwrap()
                .workspace_root
                .as_deref(),
            Some("/previous")
        );
        assert_eq!(
            read_config_at(&path).workspace_root.as_deref(),
            Some("/next")
        );
    }

    #[test]
    fn local_models_round_trip_through_the_config_file() {
        // Task 22.1: the list survives the write verbatim, including the optional
        // llama.cpp tuning fields Desktop_Core knows nothing about. That is the
        // whole reason the field is opaque JSON.
        let path = temp_config("models-roundtrip");
        let models = vec![serde_json::json!({
            "id": "local:abc",
            "name": "Qwen2.5-Coder-32B",
            "path": "/models/qwen.gguf",
            "n_gpu_layers": 99,
            "readiness_deadline_secs": 300,
        })];

        let stored = set_local_models_at(&path, models.clone()).unwrap();
        assert_eq!(stored, models);
        assert_eq!(read_config_at(&path).local_models, models);

        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn writing_models_leaves_every_other_field_alone() {
        // The read-modify-write's reason for existing: the model list is edited
        // from Settings → Models while the workspace root and the telemetry
        // choice are owned elsewhere, and a whole-object write would carry a
        // stale copy of both.
        let path = temp_config("models-preserve");
        write_config_at(
            &path,
            &DesktopConfig {
                workspace_root: Some("/work/proj".to_string()),
                first_run_done: true,
                telemetry_opt_in: true,
                legacy_imported: true,
                local_models: vec![],
                settings_user: SettingsMap::new(),
                catalog_enabled: true,
                offline_enabled: false,
                engine_selected: None,
            },
        )
        .unwrap();

        set_local_models_at(&path, vec![serde_json::json!({ "id": "local:x" })]).unwrap();

        let cfg = read_config_at(&path);
        assert_eq!(cfg.workspace_root.as_deref(), Some("/work/proj"));
        assert!(cfg.first_run_done);
        assert!(cfg.telemetry_opt_in);
        assert!(cfg.legacy_imported);
        // The catalog toggle is one of the "every other field" this test names:
        // a user who enabled the catalog and then added a model must not find it
        // switched off again (doc/requirements.md R8.2).
        assert!(cfg.catalog_enabled);
        assert_eq!(cfg.local_models.len(), 1);

        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn a_config_written_before_the_field_existed_still_loads() {
        // R23.5: an existing install's desktop.json has no `local_models` key.
        // Without `#[serde(default)]` that file would fail to parse and the
        // user's workspace root would silently reset to none.
        let path = temp_config("models-legacy");
        std::fs::write(
            &path,
            br#"{"workspace_root":"/work/proj","first_run_done":true,"telemetry_opt_in":false}"#,
        )
        .unwrap();

        let cfg = read_config_at(&path);
        assert_eq!(cfg.workspace_root.as_deref(), Some("/work/proj"));
        assert!(cfg.local_models.is_empty());
        // Same clause, same reason, for the settings scope added in ui-rebuild 6.2.
        assert!(cfg.settings_user.is_empty());

        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    /// ui-rebuild UR4.1, UR4.3, task 6.2 — the user scope's half of the durability
    /// claim. The renderer's half (a cleared `localStorage`) is
    /// `lib/__tests__/settings-durability.test.ts`; this is the part only a real
    /// file can answer.
    #[test]
    fn user_settings_round_trip_and_do_not_disturb_their_neighbours() {
        let path = temp_config("settings-user");
        write_config_at(
            &path,
            &DesktopConfig {
                workspace_root: Some("/work/proj".to_string()),
                first_run_done: true,
                telemetry_opt_in: true,
                legacy_imported: true,
                local_models: vec![serde_json::json!({ "id": "local:kept" })],
                settings_user: SettingsMap::new(),
                catalog_enabled: true,
                offline_enabled: false,
                engine_selected: None,
            },
        )
        .unwrap();

        let mut values = SettingsMap::new();
        values.insert("editor.fontSize".into(), serde_json::json!(15));
        values.insert("agent.autonomy".into(), serde_json::json!("Low"));

        let stored = set_settings_user_at(&path, values.clone()).unwrap();
        assert_eq!(stored, values);

        let cfg = read_config_at(&path);
        assert_eq!(cfg.settings_user, values);
        // The read-modify-write's whole point: a settings write is not a config
        // write, and the model list is the field a whole-object write would eat.
        assert_eq!(cfg.local_models.len(), 1);
        assert_eq!(cfg.workspace_root.as_deref(), Some("/work/proj"));
        assert!(cfg.catalog_enabled);

        // And the converse, which is the one a reviewer should check: writing the
        // *models* must leave the settings alone.
        set_local_models_at(&path, vec![]).unwrap();
        assert_eq!(read_config_at(&path).settings_user, values);

        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn workspace_settings_live_in_the_project_and_survive_a_missing_file() {
        // designs §5: the workspace scope is a file inside the project, so it
        // travels with the folder and the Rust side can read it without the
        // renderer. A project that has never had one reads as no overrides rather
        // than as an error — that is the state every existing workspace is in.
        let root = temp_workspace("settings-workspace");
        let state = WorkspaceState::default();
        state.set(Some(root.clone()));

        let path = workspace_settings_path(&state).unwrap();
        assert_eq!(path, root.join(".zoc").join("settings.json"));
        assert!(read_settings_file(&path).is_empty());
        // Not created by a read: an app that has only ever *looked* at settings
        // should not leave a directory behind in the user's project.
        assert!(!root.join(".zoc").exists());

        let mut values = SettingsMap::new();
        values.insert("editor.minimap".into(), serde_json::json!(true));
        write_settings_file(&path, &values).unwrap();
        assert_eq!(read_settings_file(&path), values);

        // Garbage in the file is somebody hand-editing it, and it costs the
        // overrides rather than the launch.
        std::fs::write(&path, b"{ not json").unwrap();
        assert!(read_settings_file(&path).is_empty());

        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_workspace_settings_path_needs_a_workspace() {
        let state = WorkspaceState::default();
        assert!(workspace_settings_path(&state).is_err());
    }

    #[test]
    fn an_unreadable_config_reads_as_default_rather_than_panicking() {
        let path = temp_config("models-garbage");
        std::fs::write(&path, b"{ not json").unwrap();
        let cfg = read_config_at(&path);
        assert!(cfg.workspace_root.is_none());
        assert!(cfg.local_models.is_empty());
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn canonicalizes_a_workspace_root() {
        // A root given with redundant components must be stored in exactly one
        // form, so later confinement checks are a simple prefix comparison.
        let root = temp_workspace("canon");
        let messy = root.join(".").join("..").join(root.file_name().unwrap());
        let resolved = canonical_workspace_root(messy.to_str().unwrap()).unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&root).unwrap());
        assert!(resolved.is_absolute());
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn resolves_a_symlinked_workspace_root() {
        #[cfg(unix)]
        {
            let real = temp_workspace("symlink-real");
            let link = real.with_file_name("zoc-workspace-symlink-link");
            std::fs::remove_file(&link).ok();
            std::os::unix::fs::symlink(&real, &link).unwrap();

            let resolved = canonical_workspace_root(link.to_str().unwrap()).unwrap();
            assert_eq!(resolved, std::fs::canonicalize(&real).unwrap());

            std::fs::remove_file(&link).ok();
            std::fs::remove_dir_all(real).ok();
        }
    }

    #[test]
    fn rejects_a_missing_or_non_directory_root() {
        let root = temp_workspace("notdir");
        let file = root.join("a-file.txt");
        std::fs::write(&file, b"x").unwrap();

        assert!(canonical_workspace_root(file.to_str().unwrap()).is_err());
        assert!(canonical_workspace_root(root.join("missing").to_str().unwrap()).is_err());
        assert!(canonical_workspace_root("   ").is_err());
        assert!(canonical_workspace_root("").is_err());

        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn accepts_a_root_with_surrounding_whitespace() {
        let root = temp_workspace("trim");
        let padded = format!("  {}  ", root.to_str().unwrap());
        assert_eq!(
            canonical_workspace_root(&padded).unwrap(),
            std::fs::canonicalize(&root).unwrap()
        );
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn canonical_root_is_confinement_ready() {
        // The point of canonicalizing at entry: paths derived from the stored
        // root land inside it without any further normalisation.
        let root = temp_workspace("confine");
        let state = WorkspaceState::default();
        state.set(Some(
            canonical_workspace_root(root.to_str().unwrap()).unwrap(),
        ));

        assert!(ensure_within_workspace(&state, Path::new("src/main.rs")).is_ok());
        assert!(ensure_within_workspace(&state, Path::new("../escape.txt")).is_err());
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn allows_nested_missing_paths_inside_workspace() {
        let root = temp_workspace("nested");
        let state = WorkspaceState::default();
        state.set(Some(root.clone()));

        let resolved = ensure_within_workspace(&state, Path::new("new/deep/file.txt")).unwrap();
        assert_eq!(resolved, root.join("new/deep/file.txt"));
        assert!(!root.join("new").exists());
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn rejects_sibling_prefix_and_parent_traversal() {
        let root = temp_workspace("boundary");
        let sibling = root.with_file_name(format!(
            "{}-sibling",
            root.file_name().unwrap().to_string_lossy()
        ));
        std::fs::create_dir_all(&sibling).unwrap();
        let state = WorkspaceState::default();
        state.set(Some(root.clone()));

        assert!(ensure_within_workspace(&state, &sibling.join("file.txt")).is_err());
        assert!(ensure_within_workspace(&state, Path::new("../escape.txt")).is_err());
        std::fs::remove_dir_all(root).ok();
        std::fs::remove_dir_all(sibling).ok();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_internal_symlink_components() {
        use std::os::unix::fs::symlink;

        let root = temp_workspace("symlink");
        std::fs::create_dir_all(root.join("real")).unwrap();
        symlink(root.join("real"), root.join("link")).unwrap();
        let state = WorkspaceState::default();
        state.set(Some(root.clone()));

        assert!(ensure_within_workspace(&state, Path::new("link/file.txt")).is_err());
        std::fs::remove_dir_all(root).ok();
    }
}

/// The workspace root as a trust boundary — the plan's §5.
///
/// The reference's bug was a *model* choosing the jail root and enumerating `~/.ssh`. ZOC's renderer
/// chooses it instead, which is better and not sufficient: the root is what every path check is measured
/// against, so the check that matters is the one that refuses a root no project lives at. These assert
/// the refusals against a fabricated home rather than the developer's own.
#[cfg(test)]
mod root_validation_tests {
    use super::*;

    #[test]
    fn the_filesystem_root_is_refused() {
        let error = refuse_sensitive_root(Path::new("/"), Some(Path::new("/home/u")))
            .expect_err("the filesystem root is not a workspace");
        assert!(error.contains("filesystem root"), "{error}");
    }

    #[test]
    fn the_home_directory_is_refused_and_the_reason_says_why() {
        let home = Path::new("/home/u");
        let error = refuse_sensitive_root(home, Some(home)).expect_err("home is not a workspace");
        // The message has to be actionable: a user who picked their home in the folder dialog needs to
        // be told what to pick instead, not that the path was "invalid".
        assert!(error.contains("Pick a project folder"), "{error}");
    }

    #[test]
    fn the_sensitive_directories_are_refused() {
        let home = Path::new("/home/u");
        for name in NEVER_A_WORKSPACE {
            let candidate = home.join(name);
            assert!(
                refuse_sensitive_root(&candidate, Some(home)).is_err(),
                "{} was accepted as a workspace",
                candidate.display()
            );
        }
    }

    #[test]
    fn an_ordinary_project_is_accepted() {
        let home = Path::new("/home/u");
        // Including a dot-directory that is not on the list: `~/.dotfiles` is a real repository, and a
        // blanket "no dot-directories" rule would be worked around rather than obeyed.
        for path in ["/home/u/projects/zoc", "/home/u/.dotfiles", "/srv/checkout"] {
            refuse_sensitive_root(Path::new(path), Some(home))
                .unwrap_or_else(|error| panic!("{path} should be a workspace: {error}"));
        }
    }

    #[test]
    fn a_machine_with_no_home_directory_still_refuses_the_filesystem_root() {
        assert!(refuse_sensitive_root(Path::new("/"), None).is_err());
        // And accepts an ordinary path: a container with no `$HOME` is not a reason to refuse everything.
        assert!(refuse_sensitive_root(Path::new("/work/repo"), None).is_ok());
    }

    #[test]
    fn a_relative_or_traversing_path_is_canonicalised_before_it_is_judged() {
        let dir = tempfile::tempdir().expect("temp");
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).expect("mkdir");
        let traversing = format!("{}/other/../project", dir.path().display());
        std::fs::create_dir_all(dir.path().join("other")).expect("mkdir");

        let resolved = canonical_workspace_root(&traversing).expect("a real directory");
        // Canonical, so the sensitive-root comparison above cannot be walked around with `..` — and so
        // every later confinement check is a prefix match on one spelling of the path.
        assert_eq!(
            resolved,
            std::fs::canonicalize(&project).expect("canonicalize")
        );
    }

    #[test]
    fn a_missing_directory_and_a_file_are_both_refused() {
        let dir = tempfile::tempdir().expect("temp");
        let file = dir.path().join("not-a-dir.txt");
        std::fs::write(&file, b"x").expect("write");

        assert!(canonical_workspace_root(&file.display().to_string()).is_err());
        assert!(
            canonical_workspace_root(&dir.path().join("absent").display().to_string()).is_err()
        );
        assert!(canonical_workspace_root("   ").is_err());
    }

    #[test]
    fn a_persisted_root_that_no_longer_exists_is_dropped_rather_than_installed() {
        let dir = tempfile::tempdir().expect("temp");
        let gone = dir.path().join("deleted-project").display().to_string();
        // The boot seed's case: `desktop.json` outlives the folder it names. Dropping it leaves the shell
        // in "no workspace", which every surface already handles; installing it would make the jail root
        // a path that cannot be canonicalised.
        assert_eq!(validated_config_root(Some(&gone)), None);
        assert_eq!(validated_config_root(None), None);

        let real = dir.path().display().to_string();
        assert_eq!(
            validated_config_root(Some(&real)),
            Some(std::fs::canonicalize(dir.path()).expect("canonicalize"))
        );
    }
}
