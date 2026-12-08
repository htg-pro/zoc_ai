//! Desktop_Core runtime bridge — zoc-agent-chat-rebuild R6.1, R6.5, R6.6,
//! R10.10, R10.15, R14.10. **Security-relevant.**
//!
//! One loopback HTTP listener carrying everything the Agent_Runtime needs from
//! Desktop_Core. It exists because of a gap between two facts the design states
//! separately: workspace mutation and key custody are Desktop_Core
//! responsibilities, and the Agent_Runtime is a separate OS process. A Tauri
//! command is reachable only from the webview, so the runtime cannot invoke one.
//!
//! ## Why here rather than in Workspace_Services
//!
//! The design's wording implies these calls land on the retained Python surface.
//! They land here instead, and the reason is that **the enforcement already lives
//! here**: `workspace::ensure_within_root` is the single path-confinement
//! check, `patch::apply_unified_fuzzy` plus `transaction::Transaction` is the
//! single atomic-write path, and `checkpoint::CheckpointStore` is the single
//! rollback point. Reimplementing any of the three in Python would create two
//! enforcement points for R10, and two enforcement points is how a confinement
//! bug ships — the second one is always the one nobody re-reads.
//!
//! Three properties this listener holds:
//!
//! - **Loopback only, checked before the credential is read** — the same ordering
//!   the runtime's own admission uses, for the same timing reason.
//! - **Every path passes `worktree::confine_for_run`.** The runtime is trusted with
//!   a token, not with the filesystem: a confused model that asks for
//!   `../../.ssh/id_rsa` is refused here, not upstream. Which root it is confined
//!   *to* is the Run's own worktree when it is isolated (ui-rebuild UR9.1) and the
//!   main checkout otherwise, but the check itself is the same one either way.
//! - **No error body carries a secret**, and no error body carries a value the
//!   caller did not already send.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use zoc_studio_hotpath::checkpoint::{CheckpointError, CheckpointStore, PlannedChange};
use zoc_studio_hotpath::patch::apply_unified_fuzzy;
use zoc_studio_hotpath::transaction::{Transaction, TransactionError};

use crate::git::GitError;
use crate::llama_server::LlamaPool;
use crate::net_guard::NetGuard;
use crate::provenance::{self, ProvenanceFile, ProvenanceRecord};
use crate::secrets::SecretVault;
use crate::sidecar::AgentRuntimeSupervisor;
use crate::workspace::{ensure_within_root, WorkspaceState};
use crate::worktree::{
    confine_for_run, isolate_at, root_for_run, RestoreWorktree, RunRoots, WorkspaceRef,
};

/// Where apply checkpoints live: `~/.zoc-studio/checkpoints`.
///
/// Outside the workspace on purpose. A checkpoint holds pre-apply copies of the
/// user's files, and putting them under the workspace root would put them in
/// `git status`, in the index, and in the next plan's search results — and would
/// make a rollback of a plan that touched the checkpoint directory a possibility
/// nobody should have to reason about.
pub fn checkpoint_dir() -> PathBuf {
    dirs::home_dir()
        .map(|home| home.join(".zoc-studio").join("checkpoints"))
        .unwrap_or_else(|| PathBuf::from(".zoc-checkpoints"))
}

/// Hard ceiling on a request body. A multi-file hunk batch is the largest thing
/// that arrives here, so this is generous rather than tight, but bounded.
const MAX_BODY: usize = 8 * 1024 * 1024;

/// Hard ceiling on the request line plus headers.
const MAX_HEAD: usize = 8 * 1024;

/// Ceiling on a single file read, so one enormous file cannot exhaust memory.
const MAX_READ_BYTES: usize = 2 * 1024 * 1024;

/// Fuzz factor for hunk application, matching `apply_patch`'s proven value.
const PATCH_FUZZ: u32 = 3;

/// The `base_digest` sentinel for a file that did not exist (R10.15).
///
/// Distinct from the digest of an empty file, so "did not exist" and "existed and
/// was empty" cannot be confused by a rollback.
pub const ABSENT_DIGEST: &str = "absent:0";

pub struct RuntimeBridge {
    port: Mutex<Option<u16>>,
    running: AtomicBool,
    models: Arc<LlamaPool>,
}

impl Default for RuntimeBridge {
    fn default() -> Self {
        Self::new(Arc::default())
    }
}

impl RuntimeBridge {
    pub fn new(models: Arc<LlamaPool>) -> Self {
        Self {
            port: Mutex::new(None),
            running: AtomicBool::new(false),
            models,
        }
    }

    pub fn port(&self) -> Option<u16> {
        *self.port.lock()
    }

    /// The base URL handed to the runtime in `ZOC_DESKTOP_BRIDGE_URL`.
    pub fn base_url(&self) -> Option<String> {
        self.port().map(|port| format!("http://127.0.0.1:{port}"))
    }

    /// Retained for the key path specifically, so the runtime's key module needs
    /// no knowledge of the bridge's other routes.
    pub fn secret_url(&self) -> Option<String> {
        self.base_url().map(|base| format!("{base}/secret"))
    }

    pub fn shutdown(&self) {
        self.running.store(false, Ordering::SeqCst);
    }
}

/// Start the listener. Returns the bound port, or `None` if it could not bind.
///
/// Binding failure is not fatal: the app still opens, and a Run then fails with
/// an accurate transport error rather than the window refusing to appear.
///
/// The checkpoint store is passed in rather than resolved here, because `lib.rs` shares the same one
/// with the renderer's `workspace_rollback` command — a checkpoint an apply took through this bridge
/// has to be visible to the control that offers to undo it. It also lets 18.7's tests point the store
/// at a temp directory instead of the developer's `~/.zoc-studio`.
pub fn start(
    bridge: Arc<RuntimeBridge>,
    vault: Arc<SecretVault>,
    runtime: Arc<AgentRuntimeSupervisor>,
    workspace: Arc<WorkspaceState>,
    roots: Arc<RunRoots>,
    checkpoints: Arc<CheckpointStore>,
    net_guard: Arc<NetGuard>,
) -> Option<u16> {
    let listener = match TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))) {
        Ok(listener) => listener,
        Err(err) => {
            tracing::warn!(error = %err, "runtime bridge could not bind loopback");
            return None;
        }
    };
    let port = listener.local_addr().ok()?.port();
    *bridge.port.lock() = Some(port);
    bridge.running.store(true, Ordering::SeqCst);
    tracing::info!(port, "runtime bridge listening on loopback");

    let services = Arc::new(BridgeServices {
        vault,
        runtime,
        workspace,
        roots,
        checkpoints,
        net_guard,
        models: bridge.models.clone(),
    });
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            if !bridge.running.load(Ordering::SeqCst) {
                break;
            }
            let Ok(stream) = stream else { continue };
            let services = services.clone();
            // One short-lived thread per connection. Traffic is a handful of
            // requests per Run from one local peer, so a pool would be
            // machinery for a load that does not exist.
            std::thread::spawn(move || {
                if let Err(err) = serve(stream, &services) {
                    tracing::debug!(error = %err, "runtime bridge connection ended");
                }
            });
        }
        tracing::info!("runtime bridge stopped");
    });

    Some(port)
}

// ── Wire shapes ───────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct SecretRequest {
    key: String,
}

#[derive(Deserialize)]
struct NetworkCheckRequest {
    url: String,
    #[serde(default)]
    cloud_inference: bool,
}

/// Enumerate a workspace directory — the tool an agent has no substitute for.
///
/// Until this existed the Agent_Runtime could read a file it already knew the path of and search an
/// *index* semantically, but it could not ask what files there are. A model asked to refactor across
/// files had to guess paths, and a stale or absent index made the semantic search silently useless. P2
/// item 14, with `builtin-tools.ts`'s `file_list` as the reference shape.
#[derive(Deserialize)]
struct ListRequest {
    /// Workspace-relative directory. Empty or `.` means the root.
    #[serde(default)]
    path: String,
    /// How many levels down to walk. Clamped to [`MAX_LIST_DEPTH`].
    #[serde(default)]
    depth: Option<usize>,
    #[serde(default)]
    run_id: String,
}

/// One entry, with a **workspace-relative** path.
///
/// Relative, unlike the UI's own tree, for two reasons that both matter here: the model works in
/// relative terms and would send an absolute path straight back to a jail that has to re-derive it
/// anyway, and an absolute path puts the user's home directory into the model's context — which, for a
/// cloud provider, means off the machine.
#[derive(Serialize)]
struct ListEntry {
    path: String,
    /// `"file"` or `"dir"`, matching `fs_commands::FileNode::kind` so one vocabulary describes both.
    kind: &'static str,
}

#[derive(Serialize)]
struct ListResponse {
    entries: Vec<ListEntry>,
    /// True when [`MAX_LIST_ENTRIES`] cut the walk. The model is told rather than left to assume it saw
    /// everything — an agent that believes a truncated listing is complete will delete what it did not see.
    truncated: bool,
}

/// Literal content search across the workspace.
///
/// "Find every call site of `foo`" is grep, not embeddings, and it is the operation a multi-file
/// refactor is built on. The engine is `zoc_studio_hotpath::search::grep`, already used by the UI's
/// search panel — gitignore-aware, bounded, and reporting its own truncation.
#[derive(Deserialize)]
struct GrepRequest {
    query: String,
    /// Glob filters passed straight to the search engine.
    #[serde(default)]
    includes: Vec<String>,
    #[serde(default)]
    excludes: Vec<String>,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    max_results: Option<usize>,
    #[serde(default)]
    run_id: String,
}

/// Deepest a listing walk goes, however deep the caller asks.
const MAX_LIST_DEPTH: usize = 6;
/// Most entries one listing returns. A monorepo root is thousands of files, and a tool result is a
/// prompt: an uncapped listing spends the whole context window on filenames.
const MAX_LIST_ENTRIES: usize = 2_000;
/// Most matches one grep returns, when the caller names no smaller number.
const MAX_GREP_RESULTS: usize = 200;

#[derive(Deserialize)]
struct ReadRequest {
    path: String,
    /// The Run this read belongs to (UR9.1). An isolated Run must read the file it
    /// last *wrote*, which lives in its worktree — a read that resolved against the
    /// main checkout would hand the model a stale body and every diff after it would
    /// be computed against the wrong base. Defaulted, so a caller with no Run reads
    /// the main checkout exactly as before.
    #[serde(default)]
    run_id: String,
}

#[derive(Deserialize)]
struct IsolateRequest {
    run_id: String,
    #[serde(default)]
    expected_workspace_root: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CaptureIsolationRequest {
    run_id: String,
    expected_workspace_root: String,
    #[serde(default)]
    expected_workspace: Option<WorkspaceRef>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RestoreIsolationRequest {
    run_id: String,
    owner_run_id: String,
    previous_run_id: String,
    #[serde(default)]
    checkpoint_run_id: Option<String>,
    read_only: bool,
    expected_workspace_root: String,
    #[serde(default)]
    expected_workspace: Option<WorkspaceRef>,
}

/// One user-level skill file, as `/user/skills` returns it (P4 item 22).
#[derive(Serialize)]
struct UserSkill {
    /// The directory name under `~/.zoc-studio/skills`, which is the skill's default name.
    dir: String,
    content: String,
}

#[derive(Serialize)]
struct UserSkillsResponse {
    /// Absolute, and only for display: the page tells the user where to put a skill.
    root: String,
    skills: Vec<UserSkill>,
}

#[derive(Serialize)]
struct ReadResponse {
    path: String,
    content: String,
    truncated: bool,
    /// `ABSENT_DIGEST` when the file does not exist (R10.15).
    digest: String,
}

/// One file's change. `action` mirrors the wire `HunkAction` (R10.10).
#[derive(Deserialize)]
struct HunkFile {
    path: String,
    action: String,
    #[serde(default)]
    source_path: Option<String>,
    #[serde(default)]
    unified_diff: String,
    /// The digest the diff was generated against. Compared before applying so a
    /// file that moved under the model is refused rather than clobbered (R10.8).
    #[serde(default)]
    base_digest: Option<String>,
}

#[derive(Deserialize)]
struct ApplyHunksRequest {
    #[serde(default)]
    plan_id: String,
    /// The Run this apply belongs to. R10.5 requires the checkpoint to identify it, so it rides on
    /// the request rather than being inferred — the bridge has no notion of a Run otherwise.
    #[serde(default)]
    run_id: String,
    /// Provenance is supplied by the Run rather than inferred in Desktop_Core:
    /// this bridge owns files and checkpoints, but not model selection or the
    /// immutable Conversation_Mode of the submitted turn (UR7.1).
    #[serde(default)]
    model_id: String,
    #[serde(default)]
    conversation_mode: String,
    #[serde(default)]
    prompt_hash: String,
    #[serde(default)]
    timestamp: String,
    #[serde(default)]
    transcript_uri: String,
    files: Vec<HunkFile>,
    /// When true, capture touched-file recovery state before applying anything.
    #[serde(default = "default_true")]
    checkpoint: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize)]
struct AppliedFile {
    path: String,
    action: String,
    created: bool,
    deleted: bool,
    bytes_written: usize,
}

#[derive(Serialize)]
struct ApplyHunksResponse {
    plan_id: String,
    applied: Vec<AppliedFile>,
    /// The touched-file recovery checkpoint, when one was taken.
    checkpoint_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provenance: Option<ProvenanceRecord>,
}

#[derive(Deserialize)]
struct RollbackRequest {
    checkpoint_id: String,
}

#[derive(Serialize)]
struct RollbackResponse {
    checkpoint_id: String,
    /// R10.7's figure: files restored. A rename is one file.
    restored_files: usize,
    /// Paths restored. A rename is two of them, so the two counts differ legitimately.
    restored_paths: usize,
}

#[derive(Deserialize)]
struct RunCommandRequest {
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    /// The Run this command belongs to (UR9.1): an isolated Run's `pnpm test` runs
    /// against its own worktree, not against the checkout another Run is editing.
    #[serde(default)]
    run_id: String,
    #[serde(default)]
    require_isolation: bool,
    #[serde(default)]
    expected_workspace_root: Option<String>,
    #[serde(default)]
    task_resources: Option<crate::task_command_limits::Budget>,
}

#[derive(Serialize)]
struct RunCommandResponse {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

#[derive(Serialize)]
struct BridgeError {
    code: &'static str,
    message: String,
}

// ── Server ────────────────────────────────────────────────────────────────

fn respond_json(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    body: &str,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         content-type: application/json; charset=utf-8\r\n\
         content-length: {len}\r\n\
         cache-control: no-store\r\n\
         connection: close\r\n\r\n{body}",
        len = body.len()
    );
    stream.write_all(response.as_bytes())?;
    stream.flush()
}

fn fail(
    stream: &mut TcpStream,
    status: u16,
    reason: &'static str,
    code: &'static str,
    message: impl Into<String>,
) -> std::io::Result<()> {
    let body = serde_json::to_string(&BridgeError {
        code,
        message: message.into(),
    })
    .unwrap_or_else(|_| r#"{"code":"internal","message":"error"}"#.to_string());
    respond_json(stream, status, reason, &body)
}

fn ok_json(stream: &mut TcpStream, value: &impl Serialize) -> std::io::Result<()> {
    match serde_json::to_string(value) {
        Ok(body) => respond_json(stream, 200, "OK", &body),
        Err(_) => fail(
            stream,
            500,
            "Internal Server Error",
            "internal",
            "serialisation failed",
        ),
    }
}

struct BridgeServices {
    vault: Arc<SecretVault>,
    runtime: Arc<AgentRuntimeSupervisor>,
    workspace: Arc<WorkspaceState>,
    roots: Arc<RunRoots>,
    checkpoints: Arc<CheckpointStore>,
    net_guard: Arc<NetGuard>,
    models: Arc<LlamaPool>,
}

fn serve(mut stream: TcpStream, services: &BridgeServices) -> std::io::Result<()> {
    let BridgeServices {
        vault,
        runtime,
        workspace,
        roots,
        checkpoints,
        net_guard,
        models,
    } = services;
    // Loopback first, before the credential is read. The listener is already
    // bound to 127.0.0.1 so this cannot currently fail; the check stays because
    // it is one line and it is what keeps the guarantee true if the bind address
    // is ever widened by accident.
    let peer_is_local = stream
        .peer_addr()
        .map(|addr| addr.ip().is_loopback())
        .unwrap_or(false);
    if !peer_is_local {
        return fail(
            &mut stream,
            403,
            "Forbidden",
            "remote_refused",
            "local connections only",
        );
    }

    stream.set_read_timeout(Some(std::time::Duration::from_secs(30)))?;
    let mut reader = BufReader::new(stream.try_clone()?);

    let mut request_line = String::new();
    reader.read_line(&mut request_line)?;

    let mut content_length = 0usize;
    let mut authorization = String::new();
    let mut head_bytes = request_line.len();
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line)?;
        head_bytes += read;
        if read == 0 || line == "\r\n" || line == "\n" || head_bytes > MAX_HEAD {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("content-length:") {
            content_length = rest.trim().parse().unwrap_or(0);
        } else if lower.starts_with("authorization:") {
            authorization = line
                .split_once(':')
                .map(|(_, value)| value.trim().to_string())
                .unwrap_or_default();
        }
    }

    let presented = authorization.strip_prefix("Bearer ").unwrap_or("");
    if !runtime.token_matches(presented) {
        // No detail. A caller that guessed wrong learns only that it was wrong.
        return fail(
            &mut stream,
            401,
            "Unauthorized",
            "unauthorized",
            "unauthorized",
        );
    }

    if content_length > MAX_BODY {
        return fail(
            &mut stream,
            413,
            "Payload Too Large",
            "too_large",
            "body too large",
        );
    }
    let mut body = vec![0u8; content_length];
    reader.read_exact(&mut body)?;

    let path = request_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("/")
        .to_string();
    let is_post = request_line.starts_with("POST ");
    if !is_post {
        return fail(
            &mut stream,
            405,
            "Method Not Allowed",
            "method_not_allowed",
            "POST only",
        );
    }

    match path.as_str() {
        "/secret" => handle_secret(&mut stream, &body, vault),
        "/models/ready" => ok_json(
            &mut stream,
            &serde_json::json!({ "resident_models": models.ready_for_inference() }),
        ),
        "/network/status" => ok_json(&mut stream, &net_guard.status()),
        "/network/check" => handle_network_check(&mut stream, &body, net_guard),
        "/workspace/read" => handle_read(&mut stream, &body, workspace, roots),
        "/workspace/list" => handle_list(&mut stream, &body, workspace, roots),
        "/workspace/grep" => handle_grep(&mut stream, &body, workspace, roots),
        "/workspace/isolate" => handle_isolate(&mut stream, &body, workspace, roots),
        "/workspace/capture-isolation" => {
            handle_capture_isolation(&mut stream, &body, workspace, roots)
        }
        "/workspace/restore-isolation" => {
            handle_restore_isolation(&mut stream, &body, workspace, roots)
        }
        "/workspace/apply-hunks" => {
            handle_apply_hunks(&mut stream, &body, workspace, roots, checkpoints)
        }
        "/workspace/rollback" => handle_rollback(&mut stream, &body, checkpoints),
        "/workspace/run-command" => handle_run_command(&mut stream, &body, workspace, roots),
        "/workspace/task-command-resources" => {
            ok_json(&mut stream, &crate::task_command_limits::status())
        }
        "/workspace/command-status" => handle_command_status(&mut stream, &body, workspace),
        "/user/skills" => handle_user_skills(&mut stream),
        _ => fail(&mut stream, 404, "Not Found", "not_found", "no such route"),
    }
}

fn handle_network_check(
    stream: &mut TcpStream,
    body: &[u8],
    guard: &NetGuard,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<NetworkCheckRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    let verdict = if request.cloud_inference {
        guard.check_cloud_inference(&request.url)
    } else {
        guard.check_url(&request.url)
    };
    match verdict {
        Ok(()) => ok_json(stream, &serde_json::json!({ "allowed": true })),
        Err(message) => fail(stream, 409, "Conflict", "offline", message),
    }
}

fn handle_secret(stream: &mut TcpStream, body: &[u8], vault: &SecretVault) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<SecretRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    let entry = crate::secrets::shared_credential_key(&request.key)
        .then(|| vault.get(&request.key))
        .flatten();
    match entry {
        Some(value) => ok_json(stream, &serde_json::json!({ "value": value.to_string() })),
        // 404 rather than `{"value": null}`: "there is no such key" and "the key
        // is empty" are different facts, and only the first maps to
        // `no_key_configured`.
        None => fail(stream, 404, "Not Found", "no_such_key", "no such key"),
    }
}

/// SHA-256 of file content, hex-encoded, matching the wire's `base_digest`.
fn digest_of(content: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(content);
    format!("sha256:{:x}", hasher.finalize())
}

/// Give a Run its own worktree — UR9.1, UR9.5, UR9.6.
///
/// **Agent_Runtime calls this, and the reason it is not the renderer is a race.** The
/// runtime mints the run id inside `POST /v1/runs`, so a renderer that isolated after
/// submitting would be creating the worktree while the Run was already streaming — and
/// the Run's first tool call would land in the main checkout. Called from the runtime's
/// admission point instead, the binding exists before the Run's stream is opened, which
/// is what makes UR9.1's "SHALL execute that Run against it" true rather than likely.
///
/// A workspace that is not a repository is **not** an error here: `create_with` answers
/// with a degraded `Isolation` carrying the sentence UR9.6 requires, and the Run streams
/// against the single checkout. Only a git command that actually failed refuses.
fn handle_isolate(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<IsolateRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    let root = workspace.root.lock();
    let Some(main) = root.as_ref() else {
        return fail(
            stream,
            409,
            "Conflict",
            "no_workspace",
            "no workspace root configured",
        );
    };
    if let Some(expected) = request.expected_workspace_root.as_deref() {
        if recovery_main(main, expected).is_err() {
            return fail(
                stream,
                409,
                "Conflict",
                "workspace_changed",
                "The selected workspace changed before isolation.",
            );
        }
    }
    match isolate_at(main, roots, &request.run_id) {
        Ok(isolation) => ok_json(stream, &isolation),
        Err(GitError::NoWorkspace) => fail(
            stream,
            409,
            "Conflict",
            "no_workspace",
            "no workspace root configured",
        ),
        Err(GitError::CommandFailed { subcommand, output }) => fail(
            stream,
            422,
            "Unprocessable Entity",
            "isolation_refused",
            format!("git {subcommand}: {output}"),
        ),
        // `create_with` degrades rather than returning these two, so reaching here at
        // all means the contract above changed.
        Err(other) => fail(
            stream,
            500,
            "Internal Server Error",
            "isolation_failed",
            format!("{other:?}"),
        ),
    }
}

fn recovery_main(main: &Path, expected: &str) -> Result<(), String> {
    if expected.is_empty()
        || Path::new(expected)
            .canonicalize()
            .map_err(|error| error.to_string())?
            != main.canonicalize().map_err(|error| error.to_string())?
    {
        return Err("The selected workspace changed before checkpoint recovery.".into());
    }
    Ok(())
}

fn handle_capture_isolation(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<CaptureIsolationRequest>(body) else {
        return fail(
            stream,
            422,
            "Unprocessable Entity",
            "bad_body",
            "bad recovery body",
        );
    };
    let main = workspace.root.lock();
    let Some(main) = main.as_ref() else {
        return fail(
            stream,
            409,
            "Conflict",
            "no_workspace",
            "no workspace root configured",
        );
    };
    if let Err(reason) = recovery_main(main, &request.expected_workspace_root) {
        return fail(stream, 409, "Conflict", "workspace_changed", reason);
    }
    match crate::worktree::capture_with(
        &crate::worktree::WorktreeGit,
        main,
        roots,
        &request.run_id,
        request.expected_workspace.as_ref(),
    ) {
        Ok(captured) => ok_json(stream, &captured),
        Err(error) => fail(
            stream,
            409,
            "Conflict",
            "isolation_recovery_unavailable",
            format!("The saved worktree cannot be inspected: {error:?}"),
        ),
    }
}

fn handle_restore_isolation(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<RestoreIsolationRequest>(body) else {
        return fail(
            stream,
            422,
            "Unprocessable Entity",
            "bad_body",
            "bad recovery body",
        );
    };
    let main = workspace.root.lock();
    let Some(main) = main.as_ref() else {
        return fail(
            stream,
            409,
            "Conflict",
            "no_workspace",
            "no workspace root configured",
        );
    };
    if let Err(reason) = recovery_main(main, &request.expected_workspace_root) {
        return fail(stream, 409, "Conflict", "workspace_changed", reason);
    }
    match crate::worktree::restore_with(
        &crate::worktree::WorktreeGit,
        main,
        roots,
        RestoreWorktree {
            run_id: &request.run_id,
            owner: &request.owner_run_id,
            previous: &request.previous_run_id,
            checkpoint_run: request
                .checkpoint_run_id
                .as_deref()
                .unwrap_or(&request.previous_run_id),
            read_only: request.read_only,
            expected: request.expected_workspace.as_ref(),
        },
    ) {
        Ok(restored) => ok_json(stream, &restored),
        Err(error) => fail(
            stream,
            409,
            "Conflict",
            "isolation_recovery_unavailable",
            format!("The saved worktree cannot be restored: {error:?}"),
        ),
    }
}

/// `/workspace/list` — a flat, capped, relative directory listing.
///
/// A bounded walk of its own rather than `fs_commands::list`: that one is nested, uncapped and absolute
/// because a file tree in the UI wants all three, and reusing it would mean building the whole
/// unbounded `Vec` before applying a cap — which is the cost the cap exists to avoid. The prune list is
/// shared, so `.git`, `node_modules` and `target` are skipped by the same rule either way.
fn handle_list(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<ListRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    // The jail, unchanged: the same `confine_for_run` every other workspace route uses, so an isolated
    // Run lists its own worktree and a `..` never escapes.
    let start = match confine_for_run(workspace, roots, &request.run_id, Path::new(&request.path)) {
        Ok(target) => target,
        Err(reason) => return fail(stream, 403, "Forbidden", "path_refused", reason),
    };
    let Some(root) = root_for_run(workspace, roots, &request.run_id) else {
        return fail(
            stream,
            409,
            "Conflict",
            "no_workspace",
            "no workspace root configured",
        );
    };

    let depth = request.depth.unwrap_or(2).clamp(1, MAX_LIST_DEPTH);
    let mut entries: Vec<ListEntry> = Vec::new();
    let truncated = walk_bounded(&start, &root, depth, &mut entries);
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    ok_json(stream, &ListResponse { entries, truncated })
}

/// Breadth-first so a cut listing is still useful: the shallow entries a model needs to orient are the
/// ones it gets, rather than everything under the alphabetically-first subdirectory.
///
/// Returns whether [`MAX_LIST_ENTRIES`] stopped it.
fn walk_bounded(start: &Path, root: &Path, depth: usize, out: &mut Vec<ListEntry>) -> bool {
    let mut queue: Vec<(PathBuf, usize)> = vec![(start.to_path_buf(), 0)];
    while let Some((dir, level)) = queue.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            if out.len() >= MAX_LIST_ENTRIES {
                return true;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if crate::fs_commands::is_ignored_name(&name) {
                continue;
            }
            let path = entry.path();
            // Relative to the run's root; an entry that will not relativise is outside it and dropped
            // rather than reported with an absolute path.
            let Ok(relative) = path.strip_prefix(root) else {
                continue;
            };
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let is_dir = file_type.is_dir();
            out.push(ListEntry {
                path: relative.to_string_lossy().replace('\\', "/"),
                kind: if is_dir { "dir" } else { "file" },
            });
            if is_dir && level + 1 < depth {
                queue.push((path, level + 1));
            }
        }
    }
    false
}

/// `/workspace/grep` — literal content search through the hot-path engine.
///
/// **Literal, not regex**, and that is the whole of the DoS story: `SearchOptions::is_regex` exists and
/// is left `false`, so a model cannot hand this a catastrophically-backtracking pattern and stall the
/// user's own machine. "Find every call site of `foo`" is a substring query, which is what a refactor
/// needs. Upgrade path if a real case turns up: accept `is_regex` behind a compiled-size and time bound.
fn handle_grep(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<GrepRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    if request.query.trim().is_empty() {
        return fail(
            stream,
            422,
            "Unprocessable Entity",
            "bad_query",
            "query is empty",
        );
    }
    let Some(root) = root_for_run(workspace, roots, &request.run_id) else {
        return fail(
            stream,
            409,
            "Conflict",
            "no_workspace",
            "no workspace root configured",
        );
    };
    let Ok(root) = std::fs::canonicalize(&root) else {
        return fail(
            stream,
            409,
            "Conflict",
            "no_workspace",
            "workspace root invalid",
        );
    };

    let options = zoc_studio_hotpath::search::SearchOptions {
        query: request.query,
        is_regex: false,
        case_sensitive: request.case_sensitive,
        whole_word: false,
        includes: request.includes,
        excludes: request.excludes,
        // Honoured, so a search never walks into a build directory the user already ignores.
        use_gitignore: true,
        max_results: request
            .max_results
            .unwrap_or(MAX_GREP_RESULTS)
            .clamp(1, MAX_GREP_RESULTS),
    };
    match zoc_studio_hotpath::search::grep(&root, &options, None) {
        Ok(results) => ok_json(stream, &results),
        Err(err) => fail(
            stream,
            500,
            "Internal Server Error",
            "grep_failed",
            format!("search failed: {err}"),
        ),
    }
}

fn handle_read(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<ReadRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    let target = match confine_for_run(workspace, roots, &request.run_id, Path::new(&request.path))
    {
        Ok(target) => target,
        Err(reason) => {
            return fail(stream, 403, "Forbidden", "path_refused", reason);
        }
    };

    let raw = match std::fs::read(&target) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return ok_json(
                stream,
                &ReadResponse {
                    path: request.path,
                    content: String::new(),
                    truncated: false,
                    digest: ABSENT_DIGEST.to_string(),
                },
            );
        }
        Err(err) => {
            // The message names the error kind, never the absolute path: the
            // caller sent a relative path and gets a relative path back.
            return fail(
                stream,
                500,
                "Internal Server Error",
                "read_failed",
                format!("could not read {}: {}", request.path, err.kind()),
            );
        }
    };

    let digest = digest_of(&raw);
    let truncated = raw.len() > MAX_READ_BYTES;
    let slice = if truncated {
        &raw[..MAX_READ_BYTES]
    } else {
        &raw[..]
    };
    ok_json(
        stream,
        &ReadResponse {
            path: request.path,
            content: String::from_utf8_lossy(slice).into_owned(),
            truncated,
            digest,
        },
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ApplyFileIdentity {
    mode: u32,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

fn apply_file_identity(metadata: &std::fs::Metadata) -> ApplyFileIdentity {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        ApplyFileIdentity {
            mode: metadata.permissions().mode(),
            device: metadata.dev(),
            inode: metadata.ino(),
        }
    }
    #[cfg(not(unix))]
    {
        ApplyFileIdentity {
            mode: u32::from(metadata.permissions().readonly()),
        }
    }
}

/// One immutable destination for the entire apply. Live run bindings are checked
/// again before commit; they never redirect a path that has already been staged.
struct FrozenApplyScope {
    root: PathBuf,
    run_id: String,
    isolation: Option<crate::worktree::Isolation>,
    identity: ApplyFileIdentity,
}

impl FrozenApplyScope {
    fn capture(main: Option<&PathBuf>, roots: &RunRoots, run_id: &str) -> Result<Self, String> {
        if roots.is_read_only(run_id) || roots.is_retired(run_id) {
            return Err("The recovered run workspace is read-only.".into());
        }
        let main = main.ok_or_else(|| "no workspace root is open".to_string())?;
        roots
            .validate_main(main, run_id)
            .map_err(|error| format!("{error:?}"))?;
        roots.validate_identity(run_id)?;
        let isolation = roots.get(run_id);
        let root = isolation
            .as_ref()
            .map(|bound| PathBuf::from(&bound.root))
            .unwrap_or_else(|| main.clone());
        let root = std::fs::canonicalize(root).map_err(|error| error.to_string())?;
        let metadata = std::fs::symlink_metadata(&root).map_err(|error| error.to_string())?;
        if !metadata.is_dir() {
            return Err("the apply workspace is not a directory".into());
        }
        Ok(Self {
            root,
            run_id: run_id.to_string(),
            isolation,
            identity: apply_file_identity(&metadata),
        })
    }

    fn validate(&self, roots: &RunRoots) -> Result<(), String> {
        if roots.is_read_only(&self.run_id) || roots.is_retired(&self.run_id) {
            return Err("The run workspace was retired or made read-only.".into());
        }
        roots.validate_identity(&self.run_id)?;
        if roots.get(&self.run_id) != self.isolation {
            return Err("the run workspace changed while the apply was staged".into());
        }
        self.validate_root()
    }

    fn validate_root(&self) -> Result<(), String> {
        let metadata = std::fs::symlink_metadata(&self.root).map_err(|error| error.to_string())?;
        if !metadata.is_dir()
            || apply_file_identity(&metadata) != self.identity
            || std::fs::canonicalize(&self.root).map_err(|error| error.to_string())? != self.root
        {
            return Err("the apply workspace changed while the apply was staged".into());
        }
        Ok(())
    }

    fn confine(&self, path: &Path) -> Result<PathBuf, String> {
        self.validate_root()?;
        ensure_within_root(&self.root, path)
    }
}

struct ApplyPreimage {
    requested: PathBuf,
    aliases: Vec<PathBuf>,
    resolved: PathBuf,
    original: Option<Vec<u8>>,
    identity: Option<ApplyFileIdentity>,
}

impl ApplyPreimage {
    fn capture(scope: &FrozenApplyScope, path: &Path) -> Result<Self, String> {
        Self::capture_with_open_hook(scope, path, || {})
    }

    fn capture_with_open_hook(
        scope: &FrozenApplyScope,
        path: &Path,
        before_open: impl FnOnce(),
    ) -> Result<Self, String> {
        let resolved = scope.confine(path)?;
        let (original, identity) = match std::fs::symlink_metadata(&resolved) {
            Ok(metadata) => {
                if !metadata.is_file() {
                    return Err(format!("{} is not a regular file", path.display()));
                }
                if metadata.len() > MAX_READ_BYTES as u64 {
                    return Err(format!(
                        "{} exceeds the apply preimage byte limit",
                        path.display()
                    ));
                }
                before_open();
                let mut options = std::fs::OpenOptions::new();
                options.read(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    // A leaf swapped after metadata must neither redirect the read
                    // through a symlink nor hang admission on a FIFO without a writer.
                    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
                }
                let mut opened = options.open(&resolved).map_err(|error| error.to_string())?;
                let opened_metadata = opened.metadata().map_err(|error| error.to_string())?;
                if !opened_metadata.is_file()
                    || opened_metadata.len() != metadata.len()
                    || apply_file_identity(&opened_metadata) != apply_file_identity(&metadata)
                {
                    return Err(format!("{} changed before it was read", path.display()));
                }
                let mut original = Vec::with_capacity(metadata.len() as usize);
                (&mut opened)
                    .take((MAX_READ_BYTES + 1) as u64)
                    .read_to_end(&mut original)
                    .map_err(|error| error.to_string())?;
                if original.len() > MAX_READ_BYTES {
                    return Err(format!(
                        "{} exceeds the apply preimage byte limit",
                        path.display()
                    ));
                }
                let after =
                    std::fs::symlink_metadata(&resolved).map_err(|error| error.to_string())?;
                if !after.is_file()
                    || after.len() != original.len() as u64
                    || after.len() != metadata.len()
                    || after.modified().ok() != opened_metadata.modified().ok()
                    || apply_file_identity(&after) != apply_file_identity(&metadata)
                {
                    return Err(format!("{} changed while it was read", path.display()));
                }
                (Some(original), Some(apply_file_identity(&after)))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (None, None),
            Err(error) => return Err(error.to_string()),
        };
        Ok(Self {
            requested: path.to_path_buf(),
            aliases: Vec::new(),
            resolved,
            original,
            identity,
        })
    }

    fn validate(&self, scope: &FrozenApplyScope) -> Result<(), String> {
        for alias in &self.aliases {
            if scope.confine(alias)? != self.resolved {
                return Err(format!(
                    "{} changed while the apply was staged",
                    alias.display()
                ));
            }
        }
        let current = Self::capture(scope, &self.requested)?;
        if current.resolved != self.resolved
            || current.identity != self.identity
            || current.original.as_deref().map(digest_of) != self.original.as_deref().map(digest_of)
        {
            return Err(format!(
                "{} changed while the apply was staged",
                self.requested.display()
            ));
        }
        Ok(())
    }

    fn unix_mode(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            self.identity.as_ref().map(|identity| identity.mode)
        }
        #[cfg(not(unix))]
        {
            None
        }
    }
}

fn validate_apply_preimages(
    scope: &FrozenApplyScope,
    roots: &RunRoots,
    preimages: &std::collections::HashMap<PathBuf, ApplyPreimage>,
) -> Result<(), String> {
    scope.validate(roots)?;
    for preimage in preimages.values() {
        preimage.validate(scope)?;
    }
    // The last file check may itself take time; check the run binding again.
    scope.validate(roots)
}

/// Append to the captured ledger bytes, never reopening a path that could have
/// been replaced by an external process since confinement. Existing rows use the
/// same typed record schema as the provenance reader.
fn apply_provenance_bytes(
    preimage: &ApplyPreimage,
    record: &ProvenanceRecord,
) -> Result<Vec<u8>, String> {
    let mut raw = preimage.original.clone().unwrap_or_default();
    if !raw.is_empty() && raw.last() != Some(&b'\n') {
        return Err("the provenance ledger ends with an incomplete record".into());
    }
    for line in raw
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
    {
        serde_json::from_slice::<ProvenanceRecord>(line)
            .map_err(|error| format!("could not decode a provenance record: {error}"))?;
    }
    serde_json::to_writer(&mut raw, record)
        .map_err(|error| format!("could not encode provenance: {error}"))?;
    raw.push(b'\n');
    Ok(raw)
}

fn apply_utf8_hunks(
    original: &[u8],
    unified_diff: &str,
) -> Result<zoc_studio_hotpath::patch::PatchResult, std::str::Utf8Error> {
    let before = std::str::from_utf8(original)?;
    Ok(apply_unified_fuzzy(before, unified_diff, PATCH_FUZZ))
}

const MAX_APPLY_FILES: usize = 1000;
const MAX_APPLY_PREIMAGE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug)]
struct ApplyRefusal {
    status: u16,
    status_label: &'static str,
    code: &'static str,
    detail: String,
}

fn apply_refusal<T>(
    status: u16,
    status_label: &'static str,
    code: &'static str,
    detail: impl Into<String>,
) -> Result<T, ApplyRefusal> {
    Err(ApplyRefusal {
        status,
        status_label,
        code,
        detail: detail.into(),
    })
}

/// Admission is bounded before collecting an unrestricted number of preimages.
/// Duplicate destinations and rename sources consume the byte budget only once.
fn capture_apply_preimages(
    scope: &FrozenApplyScope,
    files: &[HunkFile],
    checkpoint: bool,
    byte_limit: usize,
) -> Result<std::collections::HashMap<PathBuf, ApplyPreimage>, ApplyRefusal> {
    if files.len() > MAX_APPLY_FILES {
        return apply_refusal(
            413,
            "Payload Too Large",
            "apply_limit",
            "an apply exceeds the 1000-action limit",
        );
    }
    let mut preimages = std::collections::HashMap::<PathBuf, ApplyPreimage>::new();
    let mut total_bytes = 0usize;
    let ledger_path = scope
        .confine(Path::new(provenance::LEDGER_RELATIVE_PATH))
        .ok();
    let mut capture = |path: &str, reserved: bool| -> Result<(), ApplyRefusal> {
        let resolved = scope
            .confine(Path::new(path))
            .map_err(|detail| ApplyRefusal {
                status: 403,
                status_label: "Forbidden",
                code: "path_refused",
                detail,
            })?;
        if reserved && ledger_path.as_ref() == Some(&resolved) {
            return apply_refusal(
                409,
                "Conflict",
                "provenance_conflict",
                "an apply cannot edit its own provenance ledger",
            );
        }
        if !reserved && preimages.contains_key(&resolved) {
            return apply_refusal(
                409,
                "Conflict",
                "provenance_conflict",
                "an apply cannot edit its own provenance ledger",
            );
        }
        if let Some(preimage) = preimages.get_mut(&resolved) {
            if preimage.requested != Path::new(path)
                && !preimage
                    .aliases
                    .iter()
                    .any(|alias| alias == Path::new(path))
            {
                preimage.aliases.push(PathBuf::from(path));
            }
            return Ok(());
        }
        if preimages.len() >= MAX_APPLY_FILES {
            return apply_refusal(
                413,
                "Payload Too Large",
                "apply_limit",
                "an apply exceeds the 1000 touched-path limit including provenance",
            );
        }
        let preimage =
            ApplyPreimage::capture(scope, Path::new(path)).map_err(|detail| ApplyRefusal {
                status: 403,
                status_label: "Forbidden",
                code: "path_refused",
                detail,
            })?;
        if preimage.resolved != resolved {
            return apply_refusal(
                409,
                "Conflict",
                "hunk_stale",
                "an apply path changed during preimage admission",
            );
        }
        let bytes = preimage.original.as_ref().map_or(0, Vec::len);
        total_bytes = total_bytes
            .checked_add(bytes)
            .filter(|total| *total <= byte_limit)
            .ok_or_else(|| ApplyRefusal {
                status: 413,
                status_label: "Payload Too Large",
                code: "preimage_limit",
                detail: "an apply exceeds the aggregate preimage byte limit".into(),
            })?;
        preimages.insert(preimage.resolved.clone(), preimage);
        Ok(())
    };
    for file in files {
        capture(&file.path, true)?;
        if file.action == "rename" {
            let Some(source) = file.source_path.as_deref() else {
                return apply_refusal(
                    422,
                    "Unprocessable Entity",
                    "bad_body",
                    "a rename requires sourcePath",
                );
            };
            capture(source, true)?;
        }
    }
    if checkpoint {
        capture(provenance::LEDGER_RELATIVE_PATH, false)?;
    }
    Ok(preimages)
}

/// Resolve through the captured requested-path binding, then verify its live
/// confinement. An internal alias cannot redirect an approved edit or index a
/// different preimage after capture.
fn confine_apply_path(
    scope: &FrozenApplyScope,
    preimages: &std::collections::HashMap<PathBuf, ApplyPreimage>,
    path: &Path,
) -> Result<PathBuf, String> {
    let expected = preimages
        .values()
        .find(|preimage| {
            preimage.requested == path || preimage.aliases.iter().any(|alias| alias == path)
        })
        .ok_or_else(|| format!("{} has no captured apply preimage", path.display()))?;
    if scope.confine(path)? != expected.resolved {
        return Err(format!(
            "{} changed after its apply preimage was captured",
            path.display()
        ));
    }
    Ok(expected.resolved.clone())
}

struct StagedNativeApply {
    staged: std::collections::HashMap<PathBuf, Option<Vec<u8>>>,
    staged_modes: std::collections::HashMap<PathBuf, Option<u32>>,
    applied: Vec<AppliedFile>,
    planned: Vec<PlannedChange>,
}

/// Materialize the ordered batch's final state once per path. Intermediate
/// writes/deletes remain in review receipts but cannot become duplicate kernel operations.
fn transaction_from_staged(
    staged: &std::collections::HashMap<PathBuf, Option<Vec<u8>>>,
    modes: &std::collections::HashMap<PathBuf, Option<u32>>,
) -> Transaction {
    let mut transaction = Transaction::new();
    // Stable ordering also makes failures and checkpoint replay reproducible.
    let mut paths: Vec<_> = staged.keys().collect();
    paths.sort();
    for path in paths {
        match &staged[path] {
            Some(bytes) => transaction.add_write_with_mode(
                path.clone(),
                bytes.clone(),
                modes.get(path).copied().flatten(),
            ),
            None => transaction.add_delete(path.clone()),
        }
    }
    transaction
}

fn stage_apply_files(
    scope: &FrozenApplyScope,
    preimages: &std::collections::HashMap<PathBuf, ApplyPreimage>,
    files: &[HunkFile],
) -> Result<StagedNativeApply, ApplyRefusal> {
    let mut applied: Vec<AppliedFile> = Vec::with_capacity(files.len());
    let mut planned: Vec<PlannedChange> = Vec::with_capacity(files.len());

    // What the batch has made of each path so far: `Some(bytes)` for a staged write, `None` for a
    // staged delete, absent for "still whatever is on disk".
    //
    // A batch is an ordered sequence of changes, and a later change applies to what the earlier ones
    // produced rather than to what is on disk. Without this, the rename-then-create case the design
    // names as legal patches the *pre-rename* content: creating a new `a` after moving `a → b` reads
    // the old `a`, applies the create's hunk to it, and writes both bodies into one file. Property 84
    // found exactly that.
    let mut staged: std::collections::HashMap<PathBuf, Option<Vec<u8>>> =
        std::collections::HashMap::new();
    let mut staged_modes: std::collections::HashMap<PathBuf, Option<u32>> =
        std::collections::HashMap::new();

    for file in files {
        let target = match confine_apply_path(scope, preimages, Path::new(&file.path)) {
            Ok(target) => target,
            Err(reason) => return apply_refusal(403, "Forbidden", "path_refused", reason),
        };

        let (original, existed) = match staged.get(&target) {
            Some(Some(bytes)) => (bytes.clone(), true),
            Some(None) => (Vec::new(), false),
            None => match &preimages[&target].original {
                Some(bytes) => (bytes.clone(), true),
                None => (Vec::new(), false),
            },
        };

        // Staleness check (R10.8). A digest mismatch is refused rather than
        // force-applied: the diff was computed against content that is no longer
        // there, so applying it would produce a result nobody reviewed.
        if let Some(expected) = file.base_digest.as_deref() {
            let actual = if existed {
                digest_of(&original)
            } else {
                ABSENT_DIGEST.to_string()
            };
            if expected != actual {
                return apply_refusal(
                    409,
                    "Conflict",
                    "hunk_stale",
                    format!("{} changed since the diff was generated", file.path),
                );
            }
        }

        match file.action.as_str() {
            "rename" => {
                let Some(source) = file.source_path.as_deref() else {
                    return apply_refusal(
                        422,
                        "Unprocessable Entity",
                        "bad_body",
                        "a rename requires sourcePath",
                    );
                };
                let from = match confine_apply_path(scope, preimages, Path::new(source)) {
                    Ok(from) => from,
                    Err(reason) => return apply_refusal(403, "Forbidden", "path_refused", reason),
                };
                if from == target {
                    return apply_refusal(
                        422,
                        "Unprocessable Entity",
                        "bad_body",
                        "a rename requires distinct source and destination paths",
                    );
                }
                // The source's staged state, for the same reason the target reads one: a rename of a
                // file an earlier change in this batch modified must move the modified content.
                let content = match staged.get(&from) {
                    Some(Some(bytes)) => bytes.clone(),
                    Some(None) => {
                        return apply_refusal(
                            409,
                            "Conflict",
                            "hunk_stale",
                            "the rename source is no longer present",
                        )
                    }
                    None => match &preimages[&from].original {
                        Some(bytes) => bytes.clone(),
                        None => {
                            return apply_refusal(
                                409,
                                "Conflict",
                                "hunk_stale",
                                "the rename source is no longer present",
                            )
                        }
                    },
                };
                let mode = staged_modes
                    .get(&from)
                    .copied()
                    .unwrap_or_else(|| preimages[&from].unix_mode());
                let bytes = content.len();
                staged.insert(target.clone(), Some(content.clone()));
                staged.insert(from.clone(), None);
                staged_modes.insert(target.clone(), mode);
                staged_modes.insert(from.clone(), None);
                // Both ends recorded, because a rename is one file across two paths and rollback
                // has to restore the source as well as remove the target (R10.15).
                planned.push(PlannedChange {
                    path: file.path.clone(),
                    action: "rename".into(),
                    source_path: Some(source.to_string()),
                });
                applied.push(AppliedFile {
                    path: file.path.clone(),
                    action: "rename".into(),
                    created: true,
                    deleted: false,
                    bytes_written: bytes,
                });
            }
            "delete" => {
                staged.insert(target.clone(), None);
                staged_modes.insert(target.clone(), None);
                planned.push(PlannedChange {
                    path: file.path.clone(),
                    action: "delete".into(),
                    source_path: None,
                });
                applied.push(AppliedFile {
                    path: file.path.clone(),
                    action: "delete".into(),
                    created: false,
                    deleted: true,
                    bytes_written: 0,
                });
            }
            action @ ("create" | "modify") => {
                let result = match apply_utf8_hunks(&original, &file.unified_diff) {
                    Ok(result) => result,
                    Err(_) => {
                        return apply_refusal(
                            422,
                            "Unprocessable Entity",
                            "text_encoding_unsupported",
                            format!(
                                "{} contains invalid UTF-8 and cannot be modified as text",
                                file.path
                            ),
                        )
                    }
                };
                if !result.success {
                    let detail = if result.failed_hunks.is_empty() {
                        "patch did not apply".to_string()
                    } else {
                        result
                            .failed_hunks
                            .iter()
                            .map(|hunk| format!("hunk {}: {}", hunk.hunk_index, hunk.reason))
                            .collect::<Vec<_>>()
                            .join("; ")
                    };
                    return apply_refusal(
                        409,
                        "Conflict",
                        "hunk_failed",
                        format!("{}: {}", file.path, detail),
                    );
                }
                let content = result.new_content.unwrap_or_default();
                let bytes = content.len();
                staged.insert(target.clone(), Some(content.clone().into_bytes()));
                staged_modes
                    .entry(target.clone())
                    .or_insert_with(|| preimages[&target].unix_mode());
                planned.push(PlannedChange {
                    path: file.path.clone(),
                    // The *observed* action, not the requested one: a `create` whose target turned
                    // out to exist is a modify as far as rollback is concerned, and recording the
                    // request would make rollback delete a file the user already had.
                    action: if existed {
                        "modify".into()
                    } else {
                        "create".into()
                    },
                    source_path: None,
                });
                applied.push(AppliedFile {
                    path: file.path.clone(),
                    action: action.into(),
                    created: !existed,
                    deleted: false,
                    bytes_written: bytes,
                });
            }
            other => {
                return apply_refusal(
                    422,
                    "Unprocessable Entity",
                    "bad_body",
                    format!("unknown action {other}"),
                )
            }
        }
    }

    Ok(StagedNativeApply {
        staged,
        staged_modes,
        applied,
        planned,
    })
}

fn handle_apply_hunks(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
    checkpoints: &CheckpointStore,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<ApplyHunksRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    if request.files.is_empty() {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "no files");
    }

    let _effect = match roots.begin_effect(&request.run_id) {
        Ok(lease) => lease,
        Err(reason) => return fail(stream, 409, "Conflict", "read_only_workspace", reason),
    };

    // Hold root before document I/O, matching saves, checked Git actions and restore.
    // Frozen confinement does not call WorkspaceState.get while this guard is held.
    let root_guard = workspace.root.lock();
    let scope = match FrozenApplyScope::capture(root_guard.as_ref(), roots, &request.run_id) {
        Ok(scope) => scope,
        Err(reason) => return fail(stream, 409, "Conflict", "no_workspace", reason),
    };
    let _documents = crate::fs_commands::DOCUMENT_IO.lock();
    let root = scope.root.clone();

    if request.checkpoint
        && (request.run_id.is_empty()
            || request.model_id.is_empty()
            || !matches!(request.conversation_mode.as_str(), "ask" | "plan" | "agent")
            || !request.prompt_hash.starts_with("sha256:")
            || request.timestamp.is_empty())
    {
        return fail(
            stream,
            422,
            "Unprocessable Entity",
            "provenance_required",
            "a checkpointed apply requires Run, model, mode, prompt hash and timestamp",
        );
    }

    // Capture only admitted, unique target/source/ledger preimages before staging.
    let preimages = match capture_apply_preimages(
        &scope,
        &request.files,
        request.checkpoint,
        MAX_APPLY_PREIMAGE_BYTES,
    ) {
        Ok(preimages) => preimages,
        Err(error) => {
            return fail(
                stream,
                error.status,
                error.status_label,
                error.code,
                error.detail,
            )
        }
    };

    // The manifest checkpoint below records only touched files. Applying a proposal must never
    // stage or commit unrelated work; Git staging and commits are explicit checked user actions.
    let git_commit = None;

    let StagedNativeApply {
        mut staged,
        staged_modes,
        applied,
        planned,
    } = match stage_apply_files(&scope, &preimages, &request.files) {
        Ok(batch) => batch,
        Err(error) => {
            return fail(
                stream,
                error.status,
                error.status_label,
                error.code,
                error.detail,
            )
        }
    };

    // The checkpoint (R10.5, R10.15). Refused rather than skipped when it cannot be written: the
    // panel showed the user a review that promised the change was undoable, and writing files that
    // are not is the one outcome R10 exists to prevent. A caller that genuinely wants an
    // unrollbackable apply says so with `checkpoint: false`.
    if let Err(reason) = validate_apply_preimages(&scope, roots, &preimages) {
        return fail(stream, 409, "Conflict", "hunk_stale", reason);
    }
    let checkpoint_id = if request.checkpoint {
        match checkpoints.capture_checked(
            &root,
            &request.run_id,
            &request.plan_id,
            git_commit,
            &planned,
            |state| {
                let base = preimages
                    .get(&root.join(&state.path))
                    .ok_or_else(|| CheckpointError::PreimageChanged(state.path.clone()))?;
                let digest = base.original.as_deref().map(digest_of);
                state.require_preimage(digest.as_deref().unwrap_or(ABSENT_DIGEST), base.unix_mode())
            },
        ) {
            Ok(checkpoint) => Some(checkpoint.id),
            Err(error @ CheckpointError::PreimageChanged(_)) => {
                return fail(stream, 409, "Conflict", "hunk_stale", error.to_string())
            }
            Err(err) => {
                tracing::warn!(error = %err, "refusing to apply without a checkpoint");
                return fail(
                    stream,
                    500,
                    "Internal Server Error",
                    "checkpoint_failed",
                    "could not record a checkpoint, so nothing was applied",
                );
            }
        }
    } else {
        None
    };

    // UR7 is recorded at the same boundary as the checkpoint and file batch.
    // A provenance line appended after `commit()` could fail after the code had
    // already changed; a line appended before it could survive an apply that
    // failed. Staging the complete JSONL file in this transaction makes the
    // record and the edit one event, joined by the checkpoint id.
    let provenance = if let Some(checkpoint_id) = checkpoint_id.as_deref() {
        let mut files = Vec::new();
        for file in &request.files {
            // The same resolution as the write loop, and not an incidental detail: this
            // looks `staged` up by the resolved path, so a main-checkout resolution here
            // would miss every entry an isolated Run staged and record the digest of an
            // empty file.
            let target = match confine_apply_path(&scope, &preimages, Path::new(&file.path)) {
                Ok(target) => target,
                Err(reason) => return fail(stream, 403, "Forbidden", "path_refused", reason),
            };
            let post_content = staged
                .get(&target)
                .and_then(|state| state.as_ref())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let post_digest = if staged.get(&target).is_some_and(Option::is_none) {
                ABSENT_DIGEST.to_string()
            } else {
                digest_of(post_content)
            };
            for (start_line, end_line) in
                provenance::changed_ranges(&file.action, &file.unified_diff, post_content)
            {
                files.push(ProvenanceFile {
                    path: file.path.clone(),
                    start_line,
                    end_line,
                    post_digest: post_digest.clone(),
                });
            }
            if file.action == "rename" {
                if let Some(source) = file.source_path.as_ref() {
                    let from = match confine_apply_path(&scope, &preimages, Path::new(source)) {
                        Ok(from) => from,
                        Err(reason) => {
                            return fail(stream, 403, "Forbidden", "path_refused", reason)
                        }
                    };
                    let post_digest = staged
                        .get(&from)
                        .and_then(|state| state.as_deref())
                        .map(digest_of)
                        .unwrap_or_else(|| ABSENT_DIGEST.to_string());
                    files.push(ProvenanceFile {
                        path: source.clone(),
                        start_line: 0,
                        end_line: 0,
                        post_digest,
                    });
                }
            }
        }
        let record = ProvenanceRecord {
            checkpoint_id: checkpoint_id.to_string(),
            run_id: request.run_id.clone(),
            model_id: request.model_id.clone(),
            conversation_mode: request.conversation_mode.clone(),
            prompt_hash: request.prompt_hash.clone(),
            timestamp: request.timestamp.clone(),
            transcript_uri: if request.transcript_uri.is_empty() {
                format!("zoc://runs/{}", request.run_id)
            } else {
                request.transcript_uri.clone()
            },
            files,
            superseded: false,
        };
        let ledger = match confine_apply_path(
            &scope,
            &preimages,
            Path::new(provenance::LEDGER_RELATIVE_PATH),
        ) {
            Ok(ledger) => ledger,
            Err(reason) => return fail(stream, 403, "Forbidden", "path_refused", reason),
        };
        let ledger_bytes = match apply_provenance_bytes(&preimages[&ledger], &record) {
            Ok(bytes) => bytes,
            Err(reason) => {
                return fail(
                    stream,
                    500,
                    "Internal Server Error",
                    "provenance_failed",
                    format!("could not record local provenance, so nothing was applied: {reason}"),
                )
            }
        };
        staged.insert(ledger, Some(ledger_bytes));
        Some(record)
    } else {
        None
    };

    // Roll back a live failure across the batch. A process interruption
    // during the file commits is recoverable from the durable checkpoint.
    let tx = transaction_from_staged(&staged, &staged_modes);
    let mut stale = None;
    if let Err(err) = tx.commit_checked(|| {
        validate_apply_preimages(&scope, roots, &preimages).map_err(|reason| {
            stale = Some(reason.clone());
            TransactionError {
                path: scope.root.clone(),
                source: std::io::Error::other(reason),
            }
        })
    }) {
        if let Some(reason) = stale {
            return fail(stream, 409, "Conflict", "hunk_stale", reason);
        }
        return fail(
            stream,
            500,
            "Internal Server Error",
            "apply_failed",
            err.to_string(),
        );
    }

    drop(_documents);
    drop(root_guard);

    ok_json(
        stream,
        &ApplyHunksResponse {
            plan_id: request.plan_id,
            applied,
            checkpoint_id,
            provenance,
        },
    )
}

/// Restore one checkpoint (R10.6, R10.7).
///
/// The workspace root is read from the manifest rather than from current state, deliberately: a
/// checkpoint belongs to the workspace it was taken in, and rolling it back into whatever directory
/// happens to be open now would write a stranger's files. `CheckpointStore` confines every recorded
/// path to that root, so a tampered manifest cannot reach outside it either.
fn handle_rollback(
    stream: &mut TcpStream,
    body: &[u8],
    checkpoints: &CheckpointStore,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<RollbackRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };

    match checkpoints.rollback(&request.checkpoint_id) {
        Ok(report) => ok_json(
            stream,
            &RollbackResponse {
                checkpoint_id: report.checkpoint_id,
                restored_files: report.restored_files,
                restored_paths: report.restored_paths,
            },
        ),
        Err(CheckpointError::NotFound(_)) => fail(
            stream,
            404,
            "Not Found",
            "no_such_checkpoint",
            "no such checkpoint",
        ),
        // A refusal rather than a partial restore, and a 409 rather than a 500: the checkpoint is
        // unusable and retrying will not change that, which is what tells the surface to offer
        // something other than a retry.
        Err(CheckpointError::Corrupt(detail)) => fail(
            stream,
            409,
            "Conflict",
            "checkpoint_unusable",
            format!("the checkpoint cannot be replayed: {detail}"),
        ),
        Err(err) => fail(
            stream,
            500,
            "Internal Server Error",
            "rollback_failed",
            err.to_string(),
        ),
    }
}

/// The user's own skills — P4 item 22's second source.
///
/// `~/.zoc-studio/skills/<name>/SKILL.md` is outside every workspace jail, so `confine_for_run` refuses
/// it and the Agent_Runtime cannot read it with `/workspace/read`. That refusal is correct — the jail is
/// what stops a prompt-injected model from reading `~/.ssh` — which is exactly why this is a *separate,
/// fixed* endpoint rather than a widening of the jail: **the caller supplies no path.** There is nothing
/// in the request for a model to influence, so the worst a compromised runtime can do here is read the
/// directory the user put their own instructions in.
///
/// Bounded on all three axes a directory read can grow: how many skills, how big one file may be, and
/// how deep the walk goes (one level, because the layout is `<name>/SKILL.md` and nothing else).
fn handle_user_skills(stream: &mut TcpStream) -> std::io::Result<()> {
    let root = user_skills_root();
    let skills = read_user_skills(&root);
    ok_json(
        stream,
        &UserSkillsResponse {
            root: root.to_string_lossy().to_string(),
            skills,
        },
    )
}

/// Most skills one user directory may contribute.
const MAX_USER_SKILLS: usize = 64;
/// Longest one `SKILL.md` may be. The runtime caps the body again; this bounds the read.
const MAX_SKILL_BYTES: u64 = 64 * 1024;

/// `~/.zoc-studio/skills`, or a relative fallback on a machine with no home directory.
fn user_skills_root() -> PathBuf {
    dirs::home_dir()
        .map(|home| home.join(".zoc-studio").join("skills"))
        .unwrap_or_else(|| PathBuf::from(".zoc-studio").join("skills"))
}

/// Read every `<name>/SKILL.md` under `root`.
///
/// Takes the root as an argument so it is testable against a temp directory: a test that exercised
/// `~/.zoc-studio/skills` would read whatever the developer happens to have there, and a test that
/// *wrote* there would be editing their real configuration. Same split `read_config_at` and
/// `resolve_server_binary_in` make.
///
/// A missing directory, an unreadable file and a non-UTF-8 file are all "no skill here" rather than
/// errors: the caller asked what the user has, and the honest answer to a broken entry is to omit it.
fn read_user_skills(root: &Path) -> Vec<UserSkill> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    // Sorted, so two skills claiming one name resolve the same way on every launch rather than in
    // whatever order the filesystem answered.
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    dirs.sort();

    let mut skills: Vec<UserSkill> = Vec::new();
    for dir in dirs.into_iter().take(MAX_USER_SKILLS) {
        let file = dir.join("SKILL.md");
        let Ok(meta) = std::fs::metadata(&file) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_SKILL_BYTES {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&file) else {
            continue;
        };
        let Some(name) = dir.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        skills.push(UserSkill {
            dir: name.to_string(),
            content,
        });
    }
    skills
}

#[derive(Deserialize)]
struct CommandStatusRequest {
    expected_workspace_root: String,
}

#[derive(Serialize)]
struct CommandStatusResponse {
    supported: bool,
    reason: Option<String>,
}

fn command_main_root(
    workspace: &WorkspaceState,
    expected: Option<&str>,
) -> Result<PathBuf, String> {
    let main = workspace
        .get()
        .ok_or_else(|| "no workspace is open".to_string())?;
    let main = std::fs::canonicalize(main).map_err(|error| error.to_string())?;
    let expected =
        expected.ok_or_else(|| "owned commands require a workspace identity".to_string())?;
    let expected = std::fs::canonicalize(expected).map_err(|error| error.to_string())?;
    if main != expected {
        return Err("the command workspace changed".into());
    }
    Ok(main)
}

fn capture_command_scope(
    workspace: &WorkspaceState,
    roots: &RunRoots,
    request: &RunCommandRequest,
) -> Result<FrozenApplyScope, String> {
    let main = if request.require_isolation {
        Some(command_main_root(
            workspace,
            request.expected_workspace_root.as_deref(),
        )?)
    } else {
        workspace.get()
    };
    let scope = FrozenApplyScope::capture(main.as_ref(), roots, &request.run_id)?;
    if request.require_isolation {
        let isolation = scope
            .isolation
            .as_ref()
            .ok_or_else(|| "the command has no isolated run binding".to_string())?;
        if !isolation.isolated
            || (request.run_id.is_empty()
                || request.run_id.len() > 128
                || request.run_id.starts_with('.')
                || !request
                    .run_id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
        {
            return Err("the command requires an isolated run".into());
        }
        let owner = roots
            .owner_for(&request.run_id)
            .unwrap_or_else(|| request.run_id.clone());
        let expected_run = main.as_ref().unwrap().join(".zoc/worktrees").join(owner);
        if std::fs::canonicalize(expected_run).map_err(|error| error.to_string())? != scope.root {
            return Err("the command worktree belongs to another workspace".into());
        }
    }
    Ok(scope)
}

fn assert_command_repository_root(main: &Path, reported: &str) -> Result<(), String> {
    if std::fs::canonicalize(reported.trim()).map_err(|error| error.to_string())? != main {
        return Err("Extension commands require the selected Git repository root; a worktree would widen a subdirectory workspace.".into());
    }
    Ok(())
}

fn handle_command_status(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<CommandStatusRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    let qualification = (|| -> Result<(), String> {
        let main = command_main_root(workspace, Some(&request.expected_workspace_root))?;
        crate::git::ensure_repository(&crate::worktree::WorktreeGit, &main)
            .map_err(|error| format!("{error:?}"))?;
        let repository = crate::git::GitRunner::run(
            &crate::worktree::WorktreeGit,
            &main,
            &["rev-parse", "--show-toplevel"],
        )
        .map_err(|error| format!("{error:?}"))?;
        assert_command_repository_root(&main, &repository)?;
        crate::git::GitRunner::run(
            &crate::worktree::WorktreeGit,
            &main,
            &["rev-parse", "--verify", "HEAD"],
        )
        .map_err(|error| format!("{error:?}"))?;
        let status = crate::command_sandbox::status(false);
        if !status.supported || !status.filesystem_isolated || !status.network_isolated {
            return Err(status
                .reason
                .unwrap_or_else(|| "native command isolation is unavailable".into()));
        }
        command_main_root(workspace, Some(&request.expected_workspace_root))?;
        Ok(())
    })();
    ok_json(
        stream,
        &CommandStatusResponse {
            supported: qualification.is_ok(),
            reason: qualification.err(),
        },
    )
}

fn handle_run_command(
    stream: &mut TcpStream,
    body: &[u8],
    workspace: &WorkspaceState,
    roots: &RunRoots,
) -> std::io::Result<()> {
    let Ok(request) = serde_json::from_slice::<RunCommandRequest>(body) else {
        return fail(stream, 422, "Unprocessable Entity", "bad_body", "bad body");
    };
    if request.task_resources.is_some() && !request.require_isolation {
        return fail(
            stream,
            422,
            "Unprocessable Entity",
            "task_command_limit_scope",
            "Task command resource limits require an isolated worktree.",
        );
    }

    let _effect = match roots.begin_effect(&request.run_id) {
        Ok(lease) => lease,
        Err(reason) => return fail(stream, 409, "Conflict", "read_only_workspace", reason),
    };

    let scope = match capture_command_scope(workspace, roots, &request) {
        Ok(scope) => scope,
        Err(reason) => return fail(stream, 409, "Conflict", "command_scope_changed", reason),
    };
    let root = &scope.root;
    // Resolve cwd against the same captured run root used by the mount jail.
    let cwd = match request.cwd.as_deref() {
        Some(raw) => match crate::workspace::ensure_within_root(root, Path::new(raw)) {
            Ok(dir) => dir,
            Err(reason) => return fail(stream, 403, "Forbidden", "path_refused", reason),
        },
        None => root.clone(),
    };

    let timeout =
        std::time::Duration::from_millis(request.timeout_ms.unwrap_or(120_000).clamp(1, 900_000));
    let scope_valid = || {
        scope.validate(roots).is_ok()
            && (!request.require_isolation
                || command_main_root(workspace, request.expected_workspace_root.as_deref()).is_ok())
    };
    if !scope_valid() {
        return fail(
            stream,
            409,
            "Conflict",
            "command_scope_changed",
            "the command workspace changed",
        );
    }
    // Aborting the runtime's fetch closes this socket. Observe that closure while the command
    // runs, so Stop terminates the native process tree as well as the model stream.
    stream.set_read_timeout(Some(std::time::Duration::from_millis(5)))?;
    let mut probe = [0u8; 1];
    let mut command =
        match crate::command_sandbox::prepare(root, &cwd, &request.command, &request.args, || {
            if !scope_valid() {
                return true;
            }
            match stream.peek(&mut probe) {
                Ok(0) => true,
                Err(error) => matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::NotConnected
                ),
                _ => false,
            }
        }) {
            Ok(command) => command,
            Err(reason) => {
                return fail(
                    stream,
                    503,
                    "Service Unavailable",
                    "sandbox_unavailable",
                    reason,
                )
            }
        };
    let group = if let Some(resources) = &request.task_resources {
        match crate::task_command_limits::CommandGroup::create(resources) {
            Ok(group) => {
                if let Err(error) = group.attach(&mut command) {
                    return fail(
                        stream,
                        503,
                        "Service Unavailable",
                        "task_command_limits_unavailable",
                        format!("Could not attach the task command to its cgroup: {error}"),
                    );
                }
                Some(group)
            }
            Err(reason) => {
                return fail(
                    stream,
                    503,
                    "Service Unavailable",
                    "task_command_limits_unavailable",
                    reason,
                );
            }
        }
    } else {
        None
    };
    if !scope_valid() {
        return fail(
            stream,
            409,
            "Conflict",
            "command_scope_changed",
            "the command workspace changed",
        );
    }
    let result = zoc_studio_hotpath::process::run_with_cancel(&mut command, timeout, || {
        if !scope_valid() {
            return true;
        }
        match stream.peek(&mut probe) {
            Ok(0) => true,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::NotConnected
            ),
            _ => false,
        }
    });
    if let Some(group) = group {
        match group.finish() {
            Ok(Some(reason)) => {
                return fail(
                    stream,
                    409,
                    "Conflict",
                    "task_command_resource_limit",
                    reason,
                )
            }
            Ok(None) => {}
            Err(reason) => {
                return fail(
                    stream,
                    503,
                    "Service Unavailable",
                    "task_command_limits_unavailable",
                    reason,
                )
            }
        }
    }
    match result {
        Ok(output) => ok_json(
            stream,
            &RunCommandResponse {
                exit_code: output.status_code,
                stdout: output.stdout,
                stderr: output.stderr,
                timed_out: output.timed_out,
            },
        ),
        Err(err) => fail(
            stream,
            500,
            "Internal Server Error",
            "run_failed",
            err.to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_recovery_bridge_requires_explicit_scope_and_access_intent() {
        let raw = serde_json::json!({"run_id":"new", "owner_run_id":"owner", "previous_run_id":"owner", "expected_workspace_root":"/project"});
        assert!(serde_json::from_value::<RestoreIsolationRequest>(raw.clone()).is_err());
        let mut valid = raw;
        valid["read_only"] = serde_json::Value::Bool(true);
        assert!(serde_json::from_value::<RestoreIsolationRequest>(valid.clone()).is_ok());
        valid["hidden_root"] = serde_json::Value::String("/other".into());
        assert!(serde_json::from_value::<RestoreIsolationRequest>(valid).is_err());
    }

    #[test]
    fn native_recovery_bridge_uses_owner_path_and_refuses_old_or_read_only_effects() {
        let fixture = crate::worktree::recovery_tests::Fixture::new();
        let roots = RunRoots::default();
        let saved = crate::worktree::capture_with(
            &fixture.runner(""),
            &fixture.main,
            &roots,
            "owner",
            None,
        )
        .unwrap();
        crate::worktree::restore_with(
            &fixture.runner(""),
            &fixture.main,
            &roots,
            RestoreWorktree {
                run_id: "new_run",
                owner: "owner",
                previous: "owner",
                checkpoint_run: "owner",
                read_only: false,
                expected: Some(&saved),
            },
        )
        .unwrap();
        let workspace = WorkspaceState::default();
        *workspace.root.lock() = Some(fixture.main.clone());
        let mut request = command_request(&fixture.main);
        request.run_id = "new_run".into();
        let frozen = capture_command_scope(&workspace, &roots, &request).unwrap();
        assert_eq!(frozen.root, fixture.tree);
        crate::worktree::restore_with(
            &fixture.runner(""),
            &fixture.main,
            &roots,
            RestoreWorktree {
                run_id: "read_run",
                owner: "owner",
                previous: "new_run",
                checkpoint_run: "new_run",
                read_only: true,
                expected: Some(&saved),
            },
        )
        .unwrap();
        assert!(frozen.validate(&roots).is_err());
        assert!(capture_command_scope(&workspace, &roots, &request).is_err());
        request.run_id = "read_run".into();
        assert!(capture_command_scope(&workspace, &roots, &request).is_err());
    }

    // Feature: zoc-agent-chat-rebuild R6.5, R16.1, task 21. These guards use no sockets/probes/processes.
    fn command_request(root: &Path) -> RunCommandRequest {
        RunCommandRequest {
            command: "node".into(),
            args: vec!["test.js".into()],
            cwd: None,
            timeout_ms: Some(100),
            run_id: "run_ext".into(),
            require_isolation: true,
            expected_workspace_root: Some(root.display().to_string()),
            task_resources: None,
        }
    }

    #[test]
    fn native_command_scope_refuses_selected_repository_subdirectories() {
        let repository = tempfile::tempdir().unwrap();
        let repo_root = std::fs::canonicalize(repository.path()).unwrap();
        let subdirectory = repo_root.join("selected-project");
        std::fs::create_dir(&subdirectory).unwrap();
        let reported_root = format!("{}\n", repo_root.display());
        assert!(assert_command_repository_root(&repo_root, &reported_root).is_ok());
        assert!(assert_command_repository_root(&subdirectory, &reported_root).is_err());
    }

    #[test]
    fn native_command_scope_refuses_unbound_or_foreign_workspace() {
        let main = tempfile::tempdir().unwrap();
        let foreign = tempfile::tempdir().unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(main.path().into()));
        let roots = RunRoots::default();
        let request = command_request(main.path());
        assert!(capture_command_scope(&workspace, &roots, &request).is_err());
        workspace.set(Some(foreign.path().into()));
        assert!(capture_command_scope(&workspace, &roots, &request).is_err());
    }

    #[test]
    fn native_command_scope_freezes_isolated_binding_and_refuses_replacement() {
        let main = tempfile::tempdir().unwrap();
        let run = main.path().join(".zoc/worktrees/run_ext");
        std::fs::create_dir_all(&run).unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(main.path().into()));
        let roots = RunRoots::default();
        let isolated = crate::worktree::Isolation {
            run_id: "run_ext".into(),
            root: run.display().to_string(),
            branch: Some("zoc/run_ext".into()),
            base: Some("main".into()),
            isolated: true,
            reason: None,
        };
        roots.bind(&isolated);
        let request = command_request(main.path());
        let scope = capture_command_scope(&workspace, &roots, &request).unwrap();
        assert_eq!(scope.root, std::fs::canonicalize(&run).unwrap());
        assert!(scope.validate(&roots).is_ok());
        roots.unbind("run_ext");
        assert!(scope.validate(&roots).is_err());
        roots.bind(&isolated);
        let backup = main.path().join("old_run");
        std::fs::rename(&run, backup).unwrap();
        std::fs::create_dir(&run).unwrap();
        assert!(scope.validate(&roots).is_err());
    }

    #[test]
    fn native_command_scope_refuses_binding_outside_its_workspace() {
        let main = tempfile::tempdir().unwrap();
        let foreign = tempfile::tempdir().unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(main.path().into()));
        let roots = RunRoots::default();
        roots.bind(&crate::worktree::Isolation {
            run_id: "run_ext".into(),
            root: foreign.path().display().to_string(),
            branch: None,
            base: None,
            isolated: true,
            reason: None,
        });
        let request = command_request(main.path());
        assert!(capture_command_scope(&workspace, &roots, &request).is_err());
    }

    fn apply_scope(root: &Path) -> (RunRoots, FrozenApplyScope) {
        let roots = RunRoots::default();
        let main = root.to_path_buf();
        let scope = FrozenApplyScope::capture(Some(&main), &roots, "run_guard").unwrap();
        (roots, scope)
    }

    fn apply_preimages(
        scope: &FrozenApplyScope,
        paths: &[&str],
    ) -> std::collections::HashMap<PathBuf, ApplyPreimage> {
        paths
            .iter()
            .map(|path| {
                let preimage = ApplyPreimage::capture(scope, Path::new(path)).unwrap();
                (preimage.resolved.clone(), preimage)
            })
            .collect()
    }

    fn native_hunk(
        action: &str,
        path: &str,
        source: Option<&str>,
        patch: &str,
        base: &str,
    ) -> HunkFile {
        HunkFile {
            action: action.into(),
            path: path.into(),
            source_path: source.map(str::to_string),
            unified_diff: patch.into(),
            base_digest: Some(base.into()),
        }
    }

    #[test]
    fn native_apply_guard_materializes_ordered_batch_final_paths_once() {
        for scenario in ["modify-rename", "rename-create", "delete-create"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            std::fs::write(root.join("a.txt"), b"old\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(
                    root.join("a.txt"),
                    std::fs::Permissions::from_mode(0o755),
                )
                .unwrap();
            }
            let (roots, scope) = apply_scope(root);
            let original_digest = digest_of(b"old\n");
            let rename = || native_hunk("rename", "b.txt", Some("a.txt"), "", ABSENT_DIGEST);
            let create = || {
                native_hunk(
                    "create",
                    "a.txt",
                    None,
                    "@@ -0,0 +1 @@\n+replacement\n",
                    ABSENT_DIGEST,
                )
            };
            let files = match scenario {
                "modify-rename" => vec![
                    native_hunk(
                        "modify",
                        "a.txt",
                        None,
                        "@@ -1 +1 @@\n-old\n+modified\n",
                        &original_digest,
                    ),
                    rename(),
                ],
                "rename-create" => vec![rename(), create()],
                _ => vec![
                    native_hunk("delete", "a.txt", None, "", &original_digest),
                    create(),
                ],
            };
            let preimages =
                capture_apply_preimages(&scope, &files, false, MAX_APPLY_PREIMAGE_BYTES).unwrap();
            let batch = stage_apply_files(&scope, &preimages, &files).unwrap();
            assert_eq!(batch.applied.len(), files.len());
            assert_eq!(batch.planned.len(), files.len());
            let tx = transaction_from_staged(&batch.staged, &batch.staged_modes);
            assert_eq!(tx.len(), if scenario == "delete-create" { 1 } else { 2 });
            let state = tempfile::tempdir().unwrap();
            let store = CheckpointStore::new(state.path());
            let checkpoint = store
                .capture(root, "run_guard", scenario, None, &batch.planned)
                .unwrap();
            tx.commit_checked(|| {
                validate_apply_preimages(&scope, &roots, &preimages).map_err(|reason| {
                    TransactionError {
                        path: root.into(),
                        source: std::io::Error::other(reason),
                    }
                })
            })
            .unwrap();
            match scenario {
                "modify-rename" => {
                    assert!(!root.join("a.txt").exists());
                    assert_eq!(std::fs::read(root.join("b.txt")).unwrap(), b"modified\n");
                }
                "rename-create" => {
                    assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"replacement\n");
                    assert_eq!(std::fs::read(root.join("b.txt")).unwrap(), b"old\n");
                }
                _ => {
                    assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"replacement\n");
                    assert!(!root.join("b.txt").exists());
                }
            }
            #[cfg(unix)]
            if scenario != "delete-create" {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    std::fs::metadata(root.join("b.txt"))
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o755
                );
            }
            let restore = store.preview(&checkpoint.id, root).unwrap();
            store
                .rollback_checked(&checkpoint.id, root, &restore.token)
                .unwrap();
            assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"old\n");
            assert!(!root.join("b.txt").exists());
        }
    }

    #[test]
    fn native_apply_guard_bounds_unique_aggregate_preimages_and_reserves_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("a.txt"), b"1234").unwrap();
        std::fs::write(root.join("b.txt"), b"5678").unwrap();
        let (_, scope) = apply_scope(root);
        let file = |path| native_hunk("delete", path, None, "", "");
        let over_count: Vec<_> = (0..=MAX_APPLY_FILES).map(|_| file("a.txt")).collect();
        assert_eq!(
            capture_apply_preimages(&scope, &over_count, false, 1)
                .err()
                .unwrap()
                .code,
            "apply_limit"
        );
        assert_eq!(
            capture_apply_preimages(&scope, &[file("a.txt"), file("b.txt")], false, 7)
                .err()
                .unwrap()
                .code,
            "preimage_limit"
        );
        let duplicate = capture_apply_preimages(
            &scope,
            &[
                file("a.txt"),
                native_hunk("rename", "b.txt", Some("a.txt"), "", ""),
            ],
            false,
            8,
        )
        .unwrap();
        assert_eq!(duplicate.len(), 2);
        let max_unique: Vec<_> = (0..MAX_APPLY_FILES)
            .map(|index| native_hunk("delete", &format!("absent-{index}.txt"), None, "", ""))
            .collect();
        assert_eq!(
            capture_apply_preimages(&scope, &max_unique, true, 0)
                .err()
                .unwrap()
                .code,
            "apply_limit"
        );
        let only_repeated =
            capture_apply_preimages(&scope, &[file("a.txt"), file("a.txt")], false, 4).unwrap();
        assert_eq!(only_repeated.len(), 1);
        std::fs::create_dir_all(root.join(".zoc")).unwrap();
        std::fs::write(root.join(provenance::LEDGER_RELATIVE_PATH), b"row!").unwrap();
        assert_eq!(
            capture_apply_preimages(&scope, &[file("a.txt")], true, 7)
                .err()
                .unwrap()
                .code,
            "preimage_limit"
        );
        for checkpoint in [false, true] {
            for reserved in [
                file(provenance::LEDGER_RELATIVE_PATH),
                native_hunk(
                    "rename",
                    "new.txt",
                    Some(provenance::LEDGER_RELATIVE_PATH),
                    "",
                    "",
                ),
            ] {
                assert_eq!(
                    capture_apply_preimages(&scope, &[reserved], checkpoint, 16)
                        .err()
                        .unwrap()
                        .code,
                    "provenance_conflict"
                );
            }
        }
        assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"1234");
        assert_eq!(std::fs::read(root.join("b.txt")).unwrap(), b"5678");
    }

    #[cfg(unix)]
    #[test]
    fn native_apply_guard_freezes_every_deduplicated_path_alias() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for folder in ["left", "right"] {
            std::fs::create_dir(root.join(folder)).unwrap();
            std::fs::write(root.join(folder).join("a.txt"), b"old\n").unwrap();
        }
        let (roots, scope) = apply_scope(root);
        let absolute = root.join("left/a.txt").to_string_lossy().into_owned();
        let files: Vec<_> = ["left/a.txt", absolute.as_str(), "right/a.txt"]
            .iter()
            .map(|path| {
                native_hunk(
                    "modify",
                    path,
                    None,
                    "@@ -1 +1 @@\n-old\n+new\n",
                    &digest_of(b"old\n"),
                )
            })
            .collect();
        let preimages = capture_apply_preimages(&scope, &files, false, 8).unwrap();
        assert_eq!(preimages.len(), 2);
        assert_eq!(preimages[&root.join("left/a.txt")].aliases.len(), 1);
        // Confinement forbids existing symlink ancestors; it must keep doing so
        // if an editor replaces an admitted parent after the initial capture.
        std::fs::rename(root.join("left"), root.join("moved")).unwrap();
        std::os::unix::fs::symlink(root.join("right"), root.join("left")).unwrap();
        assert!(validate_apply_preimages(&scope, &roots, &preimages)
            .unwrap_err()
            .contains("symlink"));
        assert!(stage_apply_files(&scope, &preimages, &files)
            .err()
            .unwrap()
            .detail
            .contains("symlink"));
        assert_eq!(std::fs::read(root.join("moved/a.txt")).unwrap(), b"old\n");
        assert_eq!(std::fs::read(root.join("right/a.txt")).unwrap(), b"old\n");
    }

    #[cfg(unix)]
    #[test]
    fn native_apply_guard_refuses_fifo_swapped_after_metadata_without_blocking() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("target.txt");
        std::fs::write(&path, b"original").unwrap();
        let (_, scope) = apply_scope(dir.path());
        let result = ApplyPreimage::capture_with_open_hook(&scope, Path::new("target.txt"), || {
            std::fs::remove_file(&path).unwrap();
            let name = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        });
        assert!(result.err().unwrap().contains("changed before it was read"));
    }

    #[cfg(unix)]
    #[test]
    fn native_apply_guard_refuses_leaf_symlink_swapped_after_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let path = dir.path().join("target.txt");
        let destination = outside.path().join("private.txt");
        std::fs::write(&path, b"original").unwrap();
        std::fs::write(&destination, b"outside").unwrap();
        let (_, scope) = apply_scope(dir.path());
        let result = ApplyPreimage::capture_with_open_hook(&scope, Path::new("target.txt"), || {
            std::fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(&destination, &path).unwrap();
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"outside");
        assert!(std::fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[test]
    fn native_apply_guard_confines_without_relocking_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = WorkspaceState::default();
        let main = std::fs::canonicalize(dir.path()).unwrap();
        workspace.set(Some(main.clone()));
        let root_guard = workspace.root.lock();
        let roots = RunRoots::default();
        let scope = FrozenApplyScope::capture(root_guard.as_ref(), &roots, "run_guard").unwrap();
        assert_eq!(
            scope.confine(Path::new("new/file.txt")).unwrap(),
            main.join("new/file.txt")
        );
        scope.validate(&roots).unwrap();
    }

    #[test]
    fn native_apply_guard_freezes_isolated_destinations_and_refuses_rebinding() {
        let main = tempfile::tempdir().unwrap();
        let isolated = main.path().join(".zoc/worktrees/run_guard");
        std::fs::create_dir_all(&isolated).unwrap();
        let other = tempfile::tempdir().unwrap();
        let roots = RunRoots::default();
        let isolation = crate::worktree::Isolation {
            run_id: "run_guard".into(),
            root: std::fs::canonicalize(&isolated)
                .unwrap()
                .display()
                .to_string(),
            branch: Some("zoc/run/run_guard".into()),
            base: Some("base".into()),
            isolated: true,
            reason: None,
        };
        roots.bind(&isolation);
        let scope =
            FrozenApplyScope::capture(Some(&main.path().to_path_buf()), &roots, "run_guard")
                .unwrap();
        let old_target = scope.confine(Path::new("file.txt")).unwrap();
        assert!(old_target.starts_with(std::fs::canonicalize(&isolated).unwrap()));
        roots.bind(&crate::worktree::Isolation {
            root: other.path().display().to_string(),
            ..isolation
        });
        assert!(scope.validate(&roots).is_err());
        assert_eq!(scope.confine(Path::new("file.txt")).unwrap(), old_target);
    }

    #[test]
    fn native_apply_guard_refuses_late_changes_to_every_touched_preimage() {
        for changed in [
            "target.txt",
            "source.txt",
            "new/deep/file.txt",
            provenance::LEDGER_RELATIVE_PATH,
        ] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(dir.path().join(".zoc")).unwrap();
            std::fs::write(dir.path().join("target.txt"), b"approved target").unwrap();
            std::fs::write(dir.path().join("source.txt"), b"approved source").unwrap();
            std::fs::write(
                dir.path().join(provenance::LEDGER_RELATIVE_PATH),
                b"old ledger\n",
            )
            .unwrap();
            let (roots, scope) = apply_scope(dir.path());
            let preimages = apply_preimages(
                &scope,
                &[
                    "target.txt",
                    "source.txt",
                    "new/deep/file.txt",
                    provenance::LEDGER_RELATIVE_PATH,
                ],
            );
            let mut transaction = Transaction::new();
            transaction.add_write(scope.root.join("target.txt"), b"applied".to_vec());
            transaction.add_write(scope.root.join("new/deep/file.txt"), b"created".to_vec());
            transaction.add_write(
                scope.root.join(provenance::LEDGER_RELATIVE_PATH),
                b"new ledger\n".to_vec(),
            );
            transaction.add_delete(scope.root.join("source.txt"));
            let result = transaction.commit_checked(|| {
                assert!(
                    scope.root.join("new/deep").exists(),
                    "validation must follow staging"
                );
                std::fs::write(scope.root.join(changed), b"external edit").unwrap();
                validate_apply_preimages(&scope, &roots, &preimages).map_err(|reason| {
                    TransactionError {
                        path: scope.root.join(changed),
                        source: std::io::Error::other(reason),
                    }
                })
            });
            assert!(
                result.is_err(),
                "{changed} must invalidate the entire apply"
            );
            assert_eq!(
                std::fs::read(scope.root.join(changed)).unwrap(),
                b"external edit"
            );
            for (path, content) in [
                ("target.txt", b"approved target".as_slice()),
                ("source.txt", b"approved source".as_slice()),
                (provenance::LEDGER_RELATIVE_PATH, b"old ledger\n".as_slice()),
            ] {
                if path != changed {
                    assert_eq!(std::fs::read(scope.root.join(path)).unwrap(), content);
                }
            }
            if changed != "new/deep/file.txt" {
                assert!(!scope.root.join("new").exists());
            }
            assert!(!std::fs::read_dir(&scope.root).unwrap().any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".zoc-tx-")));
        }
    }

    #[cfg(unix)]
    #[test]
    fn native_apply_guard_refuses_late_permission_changes_without_undoing_them() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("script.sh");
        std::fs::write(&target, b"approved").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o644)).unwrap();
        let (roots, scope) = apply_scope(dir.path());
        let preimages = apply_preimages(&scope, &["script.sh"]);
        let mut transaction = Transaction::new();
        transaction.add_write(&target, b"applied".to_vec());
        assert!(transaction
            .commit_checked(|| {
                std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
                validate_apply_preimages(&scope, &roots, &preimages).map_err(|reason| {
                    TransactionError {
                        path: target.clone(),
                        source: std::io::Error::other(reason),
                    }
                })
            })
            .is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"approved");
        assert_eq!(
            std::fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }

    #[cfg(unix)]
    #[test]
    fn native_apply_guard_rejects_symlink_replacements_and_outside_ledger_paths() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("target.txt"), b"approved").unwrap();
        std::fs::write(outside.path().join("private.txt"), b"outside").unwrap();
        let (roots, scope) = apply_scope(dir.path());
        let preimages = apply_preimages(&scope, &["target.txt"]);
        std::fs::remove_file(dir.path().join("target.txt")).unwrap();
        symlink(
            outside.path().join("private.txt"),
            dir.path().join("target.txt"),
        )
        .unwrap();
        assert!(validate_apply_preimages(&scope, &roots, &preimages).is_err());
        symlink(outside.path(), dir.path().join(".zoc")).unwrap();
        assert!(
            ApplyPreimage::capture(&scope, Path::new(provenance::LEDGER_RELATIVE_PATH)).is_err()
        );
        assert_eq!(
            std::fs::read(outside.path().join("private.txt")).unwrap(),
            b"outside"
        );
    }

    #[test]
    fn native_apply_guard_appends_provenance_from_captured_bytes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".zoc")).unwrap();
        let record = ProvenanceRecord {
            checkpoint_id: "checkpoint".into(),
            run_id: "run_guard".into(),
            model_id: "model".into(),
            conversation_mode: "agent".into(),
            prompt_hash: "sha256:prompt".into(),
            timestamp: "now".into(),
            transcript_uri: "zoc://runs/run_guard".into(),
            files: vec![],
            superseded: false,
        };
        let mut original = serde_json::to_vec(&record).unwrap();
        original.push(b'\n');
        let ledger = dir.path().join(provenance::LEDGER_RELATIVE_PATH);
        std::fs::write(&ledger, &original).unwrap();
        let (_, scope) = apply_scope(dir.path());
        let preimage =
            ApplyPreimage::capture(&scope, Path::new(provenance::LEDGER_RELATIVE_PATH)).unwrap();
        std::fs::write(&ledger, b"external invalid ledger").unwrap();
        let appended = apply_provenance_bytes(&preimage, &record).unwrap();
        let mut expected = original.clone();
        expected.extend_from_slice(&original);
        assert_eq!(appended, expected);
        assert_eq!(std::fs::read(&ledger).unwrap(), b"external invalid ledger");
    }

    #[test]
    fn native_apply_guard_refuses_oversized_sparse_preimages_before_reading() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".zoc")).unwrap();
        let (_, scope) = apply_scope(dir.path());
        for path in ["target.txt", "source.txt", provenance::LEDGER_RELATIVE_PATH] {
            let file = std::fs::File::create(scope.root.join(path)).unwrap();
            file.set_len(MAX_READ_BYTES as u64 + 1).unwrap();
            let error = match ApplyPreimage::capture(&scope, Path::new(path)) {
                Ok(_) => panic!("{path} exceeded the byte limit but was read"),
                Err(error) => error,
            };
            assert!(error.contains("byte limit"), "{error}");
            assert_eq!(file.metadata().unwrap().len(), MAX_READ_BYTES as u64 + 1);
        }
    }

    #[test]
    fn native_apply_guard_refuses_corrupt_captured_provenance() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".zoc")).unwrap();
        let record = ProvenanceRecord {
            checkpoint_id: "checkpoint".into(),
            run_id: "run_guard".into(),
            model_id: "model".into(),
            conversation_mode: "agent".into(),
            prompt_hash: "sha256:prompt".into(),
            timestamp: "now".into(),
            transcript_uri: "zoc://runs/run_guard".into(),
            files: vec![],
            superseded: false,
        };
        let (_, scope) = apply_scope(dir.path());
        for raw in [b"not JSON\n".as_slice(), b"{}".as_slice()] {
            std::fs::write(scope.root.join(provenance::LEDGER_RELATIVE_PATH), raw).unwrap();
            let preimage =
                ApplyPreimage::capture(&scope, Path::new(provenance::LEDGER_RELATIVE_PATH))
                    .unwrap();
            assert!(apply_provenance_bytes(&preimage, &record).is_err());
        }
    }

    #[test]
    fn native_apply_guard_refuses_binding_changes_after_staging() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("target.txt"), b"approved").unwrap();
        std::fs::write(other.path().join("target.txt"), b"other workspace").unwrap();
        let (roots, scope) = apply_scope(dir.path());
        let preimages = apply_preimages(&scope, &["target.txt"]);
        let mut transaction = Transaction::new();
        transaction.add_write(scope.root.join("target.txt"), b"applied".to_vec());
        assert!(transaction
            .commit_checked(|| {
                roots.bind(&crate::worktree::Isolation {
                    run_id: "run_guard".into(),
                    root: other.path().display().to_string(),
                    branch: Some("zoc/run/run_guard".into()),
                    base: Some("base".into()),
                    isolated: true,
                    reason: None,
                });
                validate_apply_preimages(&scope, &roots, &preimages).map_err(|reason| {
                    TransactionError {
                        path: scope.root.clone(),
                        source: std::io::Error::other(reason),
                    }
                })
            })
            .is_err());
        assert_eq!(
            std::fs::read(dir.path().join("target.txt")).unwrap(),
            b"approved"
        );
        assert_eq!(
            std::fs::read(other.path().join("target.txt")).unwrap(),
            b"other workspace"
        );
    }

    #[test]
    fn native_apply_guard_refuses_lossy_utf8_text_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = [0xff, b'\n'];
        std::fs::write(dir.path().join("target.txt"), bytes).unwrap();
        let (_, scope) = apply_scope(dir.path());
        let preimage = ApplyPreimage::capture(&scope, Path::new("target.txt")).unwrap();
        let diff = "--- a/target.txt\n+++ b/target.txt\n@@ -1 +1 @@\n-\u{fffd}\n+edited\n";
        assert!(apply_utf8_hunks(preimage.original.as_deref().unwrap(), diff).is_err());
        assert_eq!(std::fs::read(scope.root.join("target.txt")).unwrap(), bytes);
        // A literal replacement-character code point is valid UTF-8 and stays a normal text input.
        let result = apply_utf8_hunks("\u{fffd}\n".as_bytes(), diff).unwrap();
        assert!(result.success);
        assert_eq!(result.new_content.unwrap().trim_end(), "edited");
    }

    #[test]
    fn base_url_is_none_before_start_and_loopback_after() {
        let bridge = RuntimeBridge::default();
        assert!(bridge.base_url().is_none());
        assert!(bridge.secret_url().is_none());
        *bridge.port.lock() = Some(4321);
        assert_eq!(bridge.base_url().as_deref(), Some("http://127.0.0.1:4321"));
        assert_eq!(
            bridge.secret_url().as_deref(),
            Some("http://127.0.0.1:4321/secret")
        );
    }

    #[test]
    fn shutdown_clears_the_running_flag() {
        let bridge = RuntimeBridge::default();
        bridge.running.store(true, Ordering::SeqCst);
        bridge.shutdown();
        assert!(!bridge.running.load(Ordering::SeqCst));
    }

    #[test]
    fn the_absent_digest_is_not_the_digest_of_an_empty_file() {
        // R10.15: "did not exist" and "existed and was empty" must not be
        // confusable by a rollback.
        assert_ne!(ABSENT_DIGEST, digest_of(b""));
    }

    #[test]
    fn digest_is_stable_and_content_addressed() {
        assert_eq!(digest_of(b"hello"), digest_of(b"hello"));
        assert_ne!(digest_of(b"hello"), digest_of(b"hellp"));
        assert!(digest_of(b"hello").starts_with("sha256:"));
    }

    fn bridge_with_workspace(
        root: &Path,
    ) -> (Arc<RuntimeBridge>, u16, Arc<AgentRuntimeSupervisor>) {
        let bridge = Arc::new(RuntimeBridge::default());
        let vault = Arc::new(SecretVault::system());
        let runtime = Arc::new(AgentRuntimeSupervisor::default());
        let workspace = Arc::new(WorkspaceState::default());
        workspace.set(Some(root.to_path_buf()));
        let store = Arc::new(CheckpointStore::new(
            std::env::temp_dir().join("zoc-bridge-test-checkpoints"),
        ));
        let port = start(
            bridge.clone(),
            vault,
            runtime.clone(),
            workspace,
            Arc::new(RunRoots::default()),
            store,
            Arc::new(NetGuard::from_sources(false, None)),
        )
        .expect("bind");
        (bridge, port, runtime)
    }

    fn post(port: u16, path: &str, token: Option<&str>, body: &str) -> String {
        use std::io::{Read as _, Write as _};
        let mut client =
            TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).expect("connect");
        let auth = match token {
            Some(token) => format!("authorization: Bearer {token}\r\n"),
            None => String::new(),
        };
        let request = format!(
            "POST {path} HTTP/1.1\r\nhost: 127.0.0.1\r\n{auth}content-length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        client.write_all(request.as_bytes()).expect("write");
        let mut response = String::new();
        client.read_to_string(&mut response).expect("read");
        response
    }

    /// The two routes P2 item 14 added, and the reason they exist: before them the Agent_Runtime could
    /// read a file it already knew about and search an *index* semantically, but it could not ask what
    /// files there are, nor grep for a symbol. A multi-file refactor is built on both.
    ///
    /// Driven through `fixture()` rather than `bridge_with_workspace`, because only that harness installs
    /// the launch token — the other exists for the unauthenticated case.
    #[test]
    fn list_returns_relative_paths_and_prunes_what_the_tree_prunes() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src/lib")).expect("mkdir");
        std::fs::create_dir_all(fx.root.join("node_modules/pkg")).expect("mkdir");
        std::fs::create_dir_all(fx.root.join(".git")).expect("mkdir");
        std::fs::write(fx.root.join("src/main.rs"), "fn main() {}").expect("write");
        std::fs::write(fx.root.join("src/lib/util.rs"), "pub fn helper() {}").expect("write");
        std::fs::write(fx.root.join("node_modules/pkg/index.js"), "//").expect("write");

        let response = post(
            fx.port,
            "/workspace/list",
            Some(TEST_TOKEN),
            r#"{"depth":3}"#,
        );
        assert!(response.contains(" 200 "), "{response}");

        // Relative, never absolute: an absolute path would put the user's home directory into a prompt.
        assert!(response.contains("src/main.rs"), "{response}");
        assert!(response.contains("src/lib/util.rs"), "{response}");
        assert!(
            !body_of(&response).contains(&fx.root.display().to_string()),
            "leaked an absolute path: {response}"
        );
        // Pruned by the same rule as the UI's file tree, so the agent and the user see one workspace.
        assert!(!response.contains("node_modules"), "{response}");
        assert!(!response.contains(".git"), "{response}");
    }

    #[test]
    fn list_refuses_a_path_outside_the_workspace() {
        // The jail is `confine_for_run`, unchanged — the same one every other workspace route uses.
        let fx = fixture();
        for escape in [r#"{"path":"../.."}"#, r#"{"path":"/etc"}"#] {
            let response = post(fx.port, "/workspace/list", Some(TEST_TOKEN), escape);
            assert!(
                response.contains(" 403 "),
                "{escape} was not refused: {response}"
            );
            assert!(response.contains("path_refused"));
        }
    }

    #[test]
    fn grep_finds_a_symbol_and_never_compiles_a_regex() {
        let fx = fixture();
        std::fs::write(fx.root.join("src/a.rs"), "let x = helper();\n").expect("write");
        std::fs::write(fx.root.join("src/b.rs"), "fn helper() {}\n").expect("write");
        std::fs::write(fx.root.join("src/c.rs"), "nothing here\n").expect("write");

        let found = post(
            fx.port,
            "/workspace/grep",
            Some(TEST_TOKEN),
            r#"{"query":"helper"}"#,
        );
        assert!(found.contains(" 200 "), "{found}");
        assert!(found.contains("a.rs") && found.contains("b.rs"), "{found}");
        assert!(!found.contains("c.rs"), "{found}");

        // The query is a literal. `hel.*er` matches nothing here because no file contains those
        // characters — which is the point: a model cannot hand this a backtracking pattern.
        let literal = post(
            fx.port,
            "/workspace/grep",
            Some(TEST_TOKEN),
            r#"{"query":"hel.*er"}"#,
        );
        assert!(literal.contains(" 200 "), "{literal}");
        assert!(!literal.contains("a.rs"), "regex was compiled: {literal}");
    }

    #[test]
    fn grep_refuses_an_empty_query_rather_than_walking_the_tree() {
        let fx = fixture();
        for body in [r#"{"query":""}"#, r#"{"query":"   "}"#] {
            let response = post(fx.port, "/workspace/grep", Some(TEST_TOKEN), body);
            assert!(response.contains(" 422 "), "{body}: {response}");
            assert!(response.contains("bad_query"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn command_timeout_stops_descendants_through_the_bridge() {
        let fx = fixture();
        let marker = fx.root.join("late-command-output");
        let body = serde_json::json!({
            "command": "sh",
            "args": ["-c", "(sleep 1; printf leaked > \"$1\") & wait", "sh", marker.to_str().unwrap()],
            "timeout_ms": 50,
        }).to_string();
        let started = std::time::Instant::now();
        let response = post(fx.port, "/workspace/run-command", Some(TEST_TOKEN), &body);
        assert!(response.contains(" 200 "), "{response}");
        assert!(response.contains("\"timed_out\":true"), "{response}");
        assert!(started.elapsed() < std::time::Duration::from_millis(800));
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert!(
            !marker.exists(),
            "the bridge left a command descendant running"
        );
    }

    #[cfg(unix)]
    #[test]
    fn disconnecting_a_command_request_cancels_its_native_process_tree() {
        use std::io::Write as _;
        let fx = fixture();
        let started = fx.root.join("command-started");
        let late = fx.root.join("command-survived");
        let body = serde_json::json!({
            "command": "sh",
            "args": ["-c", "printf started > \"$1\"; (sleep 1; printf leaked > \"$2\") & wait", "sh",
                started.to_str().unwrap(), late.to_str().unwrap()],
            "timeout_ms": 30_000,
        }).to_string();
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, fx.port)).unwrap();
        write!(client, "POST /workspace/run-command HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer {TEST_TOKEN}\r\ncontent-length: {}\r\n\r\n{body}", body.len()).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        while !started.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(started.exists(), "the command never started");
        client.shutdown(std::net::Shutdown::Both).unwrap();
        drop(client);
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert!(
            !late.exists(),
            "closing the tool connection left its descendant alive"
        );
    }

    #[test]
    fn user_skills_are_read_from_the_directory_and_bounded() {
        let dir = tempfile::tempdir().expect("temp");
        let root = dir.path();
        for name in ["b-second", "a-first"] {
            std::fs::create_dir_all(root.join(name)).expect("mkdir");
            std::fs::write(
                root.join(name).join("SKILL.md"),
                format!("---\nname: {name}\ndescription: d\n---\nbody\n"),
            )
            .expect("write");
        }
        // A directory with no SKILL.md, and a file where a directory should be: both are "no skill".
        std::fs::create_dir_all(root.join("empty")).expect("mkdir");
        std::fs::write(root.join("loose.md"), "not a skill").expect("write");
        // Over the byte ceiling: skipped rather than read, so one enormous file cannot be pulled in.
        std::fs::create_dir_all(root.join("huge")).expect("mkdir");
        std::fs::write(
            root.join("huge").join("SKILL.md"),
            "x".repeat(MAX_SKILL_BYTES as usize + 1),
        )
        .expect("write");

        let skills = read_user_skills(root);
        // Sorted, so a name clash resolves the same way on every launch.
        assert_eq!(
            skills
                .iter()
                .map(|skill| skill.dir.as_str())
                .collect::<Vec<_>>(),
            vec!["a-first", "b-second"]
        );
        assert!(skills[0].content.contains("description: d"));
    }

    #[test]
    fn a_missing_user_skills_directory_is_not_an_error() {
        let dir = tempfile::tempdir().expect("temp");
        // The ordinary case on a fresh install: no directory, no skills, nothing to report.
        assert!(read_user_skills(&dir.path().join("absent")).is_empty());
    }

    #[test]
    fn the_user_skills_root_is_under_the_app_home() {
        let root = user_skills_root();
        assert!(root.ends_with("skills"), "{root:?}");
        assert!(root.to_string_lossy().contains(".zoc-studio"), "{root:?}");
    }

    #[test]
    fn every_route_refuses_an_unauthenticated_request() {
        let dir = tempfile::tempdir().expect("temp");
        let (bridge, port, _runtime) = bridge_with_workspace(dir.path());

        for route in [
            "/secret",
            "/workspace/read",
            "/workspace/list",
            "/workspace/grep",
            "/workspace/isolate",
            "/workspace/apply-hunks",
            "/workspace/run-command",
            // The user-skills read is behind the same token as everything else: it takes no path, but it
            // still returns the contents of the user's own instruction files.
            "/user/skills",
        ] {
            let response = post(port, route, None, "{}");
            assert!(
                response.contains(" 401 "),
                "{route} did not refuse an unauthenticated caller: {response}"
            );
            assert!(response.contains("unauthorized"));
        }
        bridge.shutdown();
    }

    #[test]
    fn an_unknown_route_is_a_404_not_a_500() {
        let dir = tempfile::tempdir().expect("temp");
        let (bridge, port, _runtime) = bridge_with_workspace(dir.path());
        // Unauthenticated, so this asserts ordering as well: the credential is
        // checked before the route, so an unknown route to an unauthenticated
        // caller is still 401 and leaks no route inventory.
        let response = post(port, "/nope", None, "{}");
        assert!(response.contains(" 401 "), "{response}");
        bridge.shutdown();
    }

    // ── Apply, checkpoint, and rollback (R10.4–R10.7, R10.10, R10.15; task 18.7) ──

    const TEST_TOKEN: &str = "test-launch-token";

    struct Fixture {
        bridge: Arc<RuntimeBridge>,
        port: u16,
        _guard: tempfile::TempDir,
        root: PathBuf,
        /// The Run bindings this bridge resolves against, so an isolation test can bind
        /// one after the listener is already up (UR9.1).
        roots: Arc<RunRoots>,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.bridge.shutdown();
        }
    }

    /// A bridge over a real temp workspace, with a real checkpoint store beside it.
    ///
    /// The store is injected rather than resolved from `$HOME`, so a test run leaves nothing in the
    /// developer's `~/.zoc-studio` and two tests cannot see each other's checkpoints.
    fn fixture() -> Fixture {
        let guard = tempfile::tempdir().expect("temp");
        let root = guard.path().join("workspace");
        std::fs::create_dir_all(root.join("src")).expect("mkdir");

        let bridge = Arc::new(RuntimeBridge::default());
        let vault = Arc::new(SecretVault::system());
        let runtime = Arc::new(AgentRuntimeSupervisor::default());
        runtime.install_token_for_test(TEST_TOKEN);
        let workspace = Arc::new(WorkspaceState::default());
        workspace.set(Some(root.clone()));
        let store = Arc::new(CheckpointStore::new(guard.path().join("checkpoints")));
        let roots = Arc::new(RunRoots::default());

        let port = start(
            bridge.clone(),
            vault,
            runtime,
            workspace,
            roots.clone(),
            store,
            Arc::new(NetGuard::from_sources(false, None)),
        )
        .expect("bind");

        Fixture {
            bridge,
            port,
            _guard: guard,
            root,
            roots,
        }
    }

    fn body_of(response: &str) -> &str {
        response.split("\r\n\r\n").nth(1).unwrap_or("")
    }

    #[test]
    fn local_inference_status_requires_the_runtime_bearer() {
        let fx = fixture();
        assert!(post(fx.port, "/models/ready", None, "{}").starts_with("HTTP/1.1 401"));
        let response = post(fx.port, "/models/ready", Some(TEST_TOKEN), "{}");
        assert!(response.starts_with("HTTP/1.1 200"));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body_of(&response)).unwrap(),
            serde_json::json!({ "resident_models": [] })
        );
    }

    /// Make the fixture's workspace a real repository with one commit.
    ///
    /// A worktree cannot be branched from a repository with no commits, so the commit is
    /// part of the setup rather than an incidental extra.
    fn git_init(root: &Path) {
        for args in [
            vec!["init", "--initial-branch=main"],
            vec!["config", "user.email", "test@example.com"],
            vec!["config", "user.name", "Test"],
            vec!["add", "-A"],
            vec!["commit", "-m", "base", "--no-verify"],
        ] {
            let status = std::process::Command::new("git")
                .args(&args)
                .current_dir(root)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .expect("git");
            assert!(status.success(), "git {args:?} failed");
        }
    }

    #[test]
    fn the_isolate_route_binds_the_run_so_its_writes_land_in_its_worktree() {
        let fixture = fixture();
        std::fs::write(fixture.root.join("src/a.ts"), "shared\n").expect("write");
        git_init(&fixture.root);

        let isolated = post(
            fixture.port,
            "/workspace/isolate",
            Some(TEST_TOKEN),
            &serde_json::json!({ "run_id": "run_route" }).to_string(),
        );
        assert!(isolated.contains(" 200 "), "{isolated}");
        let body = json_of(&isolated);
        assert_eq!(body["isolated"].as_bool(), Some(true), "{body}");
        assert_eq!(body["branch"].as_str(), Some("zoc/run/run_route"));

        // The binding is the point: the route did not merely create a directory, it
        // redirected this Run's writes. Without the `bind` inside `isolate_run` the apply
        // below lands in the shared checkout and both assertions invert.
        let applied = post(
            fixture.port,
            "/workspace/apply-hunks",
            Some(TEST_TOKEN),
            &serde_json::json!({
                "plan_id": "plan_route",
                "run_id": "run_route",
                "checkpoint": false,
                "files": [{
                    "path": "src/a.ts",
                    "action": "modify",
                    "unified_diff": replace_line_diff("shared", "isolated", 1),
                }],
            })
            .to_string(),
        );
        assert!(applied.contains(" 200 "), "{applied}");
        let worktree = fixture.root.join(".zoc/worktrees/run_route");
        assert_eq!(
            std::fs::read_to_string(worktree.join("src/a.ts")).expect("worktree"),
            "isolated\n"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.root.join("src/a.ts")).expect("main"),
            "shared\n"
        );
    }

    #[test]
    fn a_non_repo_workspace_isolates_nothing_through_the_route_and_says_why() {
        // UR9.6 as the runtime sees it: a 200 carrying `isolated: false` and a sentence,
        // not a refusal. A 4xx here would make a Run in a plain directory unable to start
        // at all — the opposite of degrading to single-checkout behaviour.
        let fixture = fixture();
        std::fs::write(fixture.root.join("src/a.ts"), "shared\n").expect("write");

        let response = post(
            fixture.port,
            "/workspace/isolate",
            Some(TEST_TOKEN),
            &serde_json::json!({ "run_id": "run_plain" }).to_string(),
        );
        assert!(response.contains(" 200 "), "{response}");
        let body = json_of(&response);
        assert_eq!(body["isolated"].as_bool(), Some(false), "{body}");
        assert!(
            body["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("not a git repository"),
            "the surface has nothing to show the user: {body}"
        );

        // And the Run still works, against the one checkout.
        let read = post(
            fixture.port,
            "/workspace/read",
            Some(TEST_TOKEN),
            &serde_json::json!({ "path": "src/a.ts", "run_id": "run_plain" }).to_string(),
        );
        assert_eq!(
            json_of(&read)["content"].as_str(),
            Some("shared\n"),
            "{read}"
        );
    }

    fn json_of(response: &str) -> serde_json::Value {
        serde_json::from_str(body_of(response)).unwrap_or(serde_json::Value::Null)
    }

    /// A unified diff replacing one line, in the form `apply_unified_fuzzy` parses.
    fn replace_line_diff(before: &str, after: &str, line: usize) -> String {
        format!("--- a/f\n+++ b/f\n@@ -{line},1 +{line},1 @@\n-{before}\n+{after}\n")
    }

    /// A unified diff creating a whole file.
    fn whole_file_diff(content: &str) -> String {
        let lines: Vec<&str> = content.split_terminator('\n').collect();
        let mut diff = format!("--- /dev/null\n+++ b/f\n@@ -0,0 +1,{} @@\n", lines.len());
        for line in lines {
            diff.push('+');
            diff.push_str(line);
            diff.push('\n');
        }
        if !content.is_empty() && !content.ends_with('\n') {
            diff.push_str("\\ No newline at end of file\n");
        }
        diff
    }

    #[test]
    fn whole_file_diff_encodes_exact_line_endings_and_eof() {
        for content in [
            "",
            "brand new",
            "brand new\n",
            "first\n\n",
            "\n",
            "first\r\nsecond\r\n",
            "first\r\nsecond",
            "carriage return\r",
            "Unicode: λ 🦀\nlast",
        ] {
            let diff = whole_file_diff(content);
            let result = apply_unified_fuzzy("", &diff, 0);
            assert!(result.success, "{diff:?}: {:?}", result.failed_hunks);
            assert_eq!(
                result.new_content.unwrap().as_bytes(),
                content.as_bytes(),
                "{diff:?}"
            );
            assert_eq!(
                diff.contains("\\ No newline at end of file\n"),
                !content.is_empty() && !content.ends_with('\n')
            );
        }
    }

    fn provenance_metadata(request: &mut serde_json::Value) {
        let Some(map) = request.as_object_mut() else {
            return;
        };
        map.insert("model_id".into(), serde_json::json!("qwen-coder"));
        map.insert("conversation_mode".into(), serde_json::json!("agent"));
        map.insert(
            "prompt_hash".into(),
            serde_json::json!(
                "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            ),
        );
        map.insert(
            "timestamp".into(),
            serde_json::json!("2026-08-13T10:00:00Z"),
        );
        map.insert(
            "transcript_uri".into(),
            serde_json::json!("zoc://runs/run_1"),
        );
    }

    #[test]
    fn applies_all_four_actions_in_one_batch_and_rolls_them_all_back() {
        let fixture = fixture();
        let root = &fixture.root;

        // The pre-apply workspace. `modified`, `deleted`, and `original` exist; `created` does not.
        std::fs::write(root.join("src/modified.ts"), "keep\nbefore\ntail\n").expect("write");
        std::fs::write(root.join("src/deleted.ts"), "doomed content\n").expect("write");
        std::fs::write(root.join("src/original.ts"), "moving content\n").expect("write");

        let mut request = serde_json::json!({
            "plan_id": "plan_1",
            "run_id": "run_1",
            "checkpoint": true,
            "files": [
                {
                    "path": "src/created.ts",
                    "action": "create",
                    "unified_diff": whole_file_diff("brand new"),
                    "base_digest": ABSENT_DIGEST,
                },
                {
                    "path": "src/modified.ts",
                    "action": "modify",
                    "unified_diff": replace_line_diff("before", "after", 2),
                },
                { "path": "src/deleted.ts", "action": "delete" },
                {
                    "path": "src/renamed.ts",
                    "action": "rename",
                    "source_path": "src/original.ts",
                },
            ],
        });
        provenance_metadata(&mut request);

        let response = post(
            fixture.port,
            "/workspace/apply-hunks",
            Some(TEST_TOKEN),
            &request.to_string(),
        );
        assert!(response.contains(" 200 "), "{response}");
        let applied = json_of(&response);
        let checkpoint_id = applied["checkpoint_id"]
            .as_str()
            .expect("a checkpoint id")
            .to_string();
        assert_eq!(applied["applied"].as_array().map(Vec::len), Some(4));

        // R10.10: all four actions landed.
        // The fixture encodes the missing final newline with the unified-diff EOF marker.
        // Applying the proposal must preserve those exact bytes (R10.16).
        assert_eq!(
            std::fs::read_to_string(root.join("src/created.ts")).expect("created"),
            "brand new"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("src/modified.ts")).expect("modified"),
            "keep\nafter\ntail\n"
        );
        assert!(!root.join("src/deleted.ts").exists());
        assert_eq!(
            std::fs::read_to_string(root.join("src/renamed.ts")).expect("renamed"),
            "moving content\n"
        );
        assert!(!root.join("src/original.ts").exists());

        // R10.6, R10.7: one checkpoint covers the whole apply, and rollback restores all of it.
        let rolled = post(
            fixture.port,
            "/workspace/rollback",
            Some(TEST_TOKEN),
            &serde_json::json!({ "checkpoint_id": checkpoint_id }).to_string(),
        );
        assert!(rolled.contains(" 200 "), "{rolled}");
        let report = json_of(&rolled);
        assert_eq!(
            report["checkpoint_id"].as_str(),
            Some(checkpoint_id.as_str())
        );
        // Four files, five paths — the rename is one file across two of them.
        assert_eq!(report["restored_files"].as_u64(), Some(4));
        assert_eq!(report["restored_paths"].as_u64(), Some(5));

        assert!(
            !root.join("src/created.ts").exists(),
            "R10.15: rolling back a create removes the file"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("src/modified.ts")).expect("modified"),
            "keep\nbefore\ntail\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("src/deleted.ts")).expect("restored"),
            "doomed content\n",
            "R10.15: a deleted file comes back byte for byte"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("src/original.ts")).expect("returned"),
            "moving content\n",
            "R10.15: a renamed file returns to its source path"
        );
        assert!(!root.join("src/renamed.ts").exists());
    }

    #[test]
    fn created_files_preserve_diff_eof_bytes_and_rollback_removes_them() {
        let fixture = fixture();
        let contents = [
            "",
            "unterminated",
            "terminated\n",
            "first\n\n",
            "first\r\nsecond\r\n",
            "first\r\nsecond",
        ];
        let files: Vec<serde_json::Value> = contents
            .iter()
            .enumerate()
            .map(|(index, content)| {
                serde_json::json!({
                    "path": format!("src/exact{index}.txt"),
                    "action": "create",
                    "unified_diff": whole_file_diff(content),
                    "base_digest": ABSENT_DIGEST,
                })
            })
            .collect();
        let mut request = serde_json::json!({
            "plan_id": "plan_exact_bytes",
            "run_id": "run_exact_bytes",
            "checkpoint": true,
            "files": files,
        });
        provenance_metadata(&mut request);
        let response = post(
            fixture.port,
            "/workspace/apply-hunks",
            Some(TEST_TOKEN),
            &request.to_string(),
        );
        assert!(response.contains(" 200 "), "{response}");
        let applied = json_of(&response);
        assert_eq!(
            applied["applied"].as_array().map(Vec::len),
            Some(contents.len())
        );
        for (index, content) in contents.iter().enumerate() {
            assert_eq!(
                std::fs::read(fixture.root.join(format!("src/exact{index}.txt"))).unwrap(),
                content.as_bytes(),
                "created file {index}"
            );
        }
        let checkpoint_id = applied["checkpoint_id"].as_str().expect("checkpoint id");
        let rolled = post(
            fixture.port,
            "/workspace/rollback",
            Some(TEST_TOKEN),
            &serde_json::json!({ "checkpoint_id": checkpoint_id }).to_string(),
        );
        assert!(rolled.contains(" 200 "), "{rolled}");
        for index in 0..contents.len() {
            assert!(!fixture.root.join(format!("src/exact{index}.txt")).exists());
        }
    }

    #[test]
    fn a_stale_digest_refuses_the_whole_batch_and_writes_nothing() {
        let fixture = fixture();
        let root = &fixture.root;
        std::fs::write(root.join("src/fresh.ts"), "keep\nbefore\ntail\n").expect("write");
        std::fs::write(root.join("src/moved.ts"), "changed under us\n").expect("write");

        let mut request = serde_json::json!({
            "plan_id": "plan_1",
            "run_id": "run_1",
            "files": [
                {
                    "path": "src/fresh.ts",
                    "action": "modify",
                    "unified_diff": replace_line_diff("before", "after", 2),
                },
                {
                    "path": "src/moved.ts",
                    "action": "modify",
                    "unified_diff": replace_line_diff("old", "new", 1),
                    "base_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                },
            ],
        });
        provenance_metadata(&mut request);

        let response = post(
            fixture.port,
            "/workspace/apply-hunks",
            Some(TEST_TOKEN),
            &request.to_string(),
        );
        assert!(response.contains(" 409 "), "{response}");
        assert!(response.contains("hunk_stale"), "{response}");
        // R10.4: the batch is atomic, so the file that *was* applicable is untouched as well.
        assert_eq!(
            std::fs::read_to_string(root.join("src/fresh.ts")).expect("fresh"),
            "keep\nbefore\ntail\n"
        );
    }

    #[test]
    fn an_apply_that_cannot_be_checkpointed_writes_nothing() {
        let guard = tempfile::tempdir().expect("temp");
        let root = guard.path().join("workspace");
        std::fs::create_dir_all(&root).expect("mkdir");
        std::fs::write(root.join("a.ts"), "keep\nbefore\ntail\n").expect("write");

        // A store whose directory cannot be created, because its parent is a file. Standing in for
        // any unwritable store: the point is that the apply is refused rather than performed
        // without a rollback point.
        let blocker = guard.path().join("blocked");
        std::fs::write(&blocker, "not a directory").expect("write");
        let store = Arc::new(CheckpointStore::new(blocker.join("checkpoints")));

        let bridge = Arc::new(RuntimeBridge::default());
        let runtime = Arc::new(AgentRuntimeSupervisor::default());
        runtime.install_token_for_test(TEST_TOKEN);
        let workspace = Arc::new(WorkspaceState::default());
        workspace.set(Some(root.clone()));
        let port = start(
            bridge.clone(),
            Arc::new(SecretVault::system()),
            runtime,
            workspace,
            Arc::new(RunRoots::default()),
            store,
            Arc::new(NetGuard::from_sources(false, None)),
        )
        .expect("bind");

        let mut request = serde_json::json!({
            "plan_id": "plan_1",
            "run_id": "run_1",
            "files": [{
                "path": "a.ts",
                "action": "modify",
                "unified_diff": replace_line_diff("before", "after", 2),
            }],
        });
        provenance_metadata(&mut request);
        let response = post(
            port,
            "/workspace/apply-hunks",
            Some(TEST_TOKEN),
            &request.to_string(),
        );

        assert!(response.contains(" 500 "), "{response}");
        assert!(response.contains("checkpoint_failed"), "{response}");
        assert_eq!(
            std::fs::read_to_string(root.join("a.ts")).expect("unchanged"),
            "keep\nbefore\ntail\n",
            "an apply with no checkpoint must not have happened"
        );
        bridge.shutdown();
    }

    #[test]
    fn rollback_refuses_an_id_it_did_not_mint() {
        let fixture = fixture();
        for id in ["ckpt_nope", "../../etc", ""] {
            let response = post(
                fixture.port,
                "/workspace/rollback",
                Some(TEST_TOKEN),
                &serde_json::json!({ "checkpoint_id": id }).to_string(),
            );
            assert!(response.contains(" 404 "), "{id}: {response}");
            assert!(response.contains("no_such_checkpoint"), "{id}: {response}");
        }
    }

    #[test]
    fn an_opted_out_apply_reports_no_checkpoint_rather_than_failing() {
        let fixture = fixture();
        std::fs::write(fixture.root.join("src/a.ts"), "keep\nbefore\ntail\n").expect("write");

        let request = serde_json::json!({
            "plan_id": "plan_1",
            "run_id": "run_1",
            "checkpoint": false,
            "files": [{
                "path": "src/a.ts",
                "action": "modify",
                "unified_diff": replace_line_diff("before", "after", 2),
            }],
        });
        let response = post(
            fixture.port,
            "/workspace/apply-hunks",
            Some(TEST_TOKEN),
            &request.to_string(),
        );

        assert!(response.contains(" 200 "), "{response}");
        // `null`, which the receipt renders as "this cannot be rolled back here" rather than as a
        // rollback control that would fail when pressed.
        assert!(json_of(&response)["checkpoint_id"].is_null(), "{response}");
    }

    // ── Property 84: the four file actions round-trip through apply and rollback ──
    //
    // *For any* plan of up to eight files over the four actions, applying it and then rolling the
    // checkpoint back leaves the workspace byte-identical — content and mode — to what it was before
    // the apply.
    //
    // ## Why this runs here rather than in the Agent_Runtime's suite
    //
    // Task 18.9 places it in the runtime's suite, on the grounds that apply-and-rollback is a
    // Workspace_Services contract driven by the runtime's tool. The implementation of that contract
    // is this file: a Rust TCP listener inside the desktop crate, started by the Tauri app. Driving
    // it from Vitest would mean either shipping a second apply implementation for the test to talk to
    // — which is exactly the two-enforcement-points mistake this module's header refuses — or
    // building a harness that launches the desktop binary. The property is about the inverse of two
    // functions in this crate, so it is asserted against them, over the real HTTP surface the runtime
    // uses. `workspace-client.ts`'s own tests cover the request shaping on the other side.

    #[derive(Debug, Clone, Copy)]
    enum GeneratedAction {
        Create,
        Modify,
        Delete,
        Rename,
        /// A rename whose source is then re-created by a second change in the same batch — the
        /// collision the design names as legal, preserved by materializing each path's final
        /// staged state once before committing the transaction.
        RenameThenCreate,
    }

    fn generated_action() -> impl proptest::strategy::Strategy<Value = GeneratedAction> {
        use proptest::prelude::Just;
        proptest::prop_oneof![
            Just(GeneratedAction::Create),
            Just(GeneratedAction::Modify),
            Just(GeneratedAction::Delete),
            Just(GeneratedAction::Rename),
            Just(GeneratedAction::RenameThenCreate),
        ]
    }

    /// Every file under `root`, with its bytes and mode. The comparison unit for the property.
    fn snapshot(root: &Path) -> std::collections::BTreeMap<PathBuf, (Vec<u8>, Option<u32>)> {
        fn walk(
            dir: &Path,
            root: &Path,
            into: &mut std::collections::BTreeMap<PathBuf, (Vec<u8>, Option<u32>)>,
        ) {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, root, into);
                    continue;
                }
                let Ok(bytes) = std::fs::read(&path) else {
                    continue;
                };
                #[cfg(unix)]
                let mode = {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::metadata(&path)
                        .ok()
                        .map(|meta| meta.permissions().mode())
                };
                #[cfg(not(unix))]
                let mode = None;
                let relative = path.strip_prefix(root).unwrap_or(&path).to_path_buf();
                into.insert(relative, (bytes, mode));
            }
        }
        let mut into = std::collections::BTreeMap::new();
        walk(root, root, &mut into);
        into
    }

    proptest::proptest! {
        #![proptest_config(proptest::test_runner::Config::with_cases(24))]

        #[test]
        fn the_four_file_actions_round_trip_through_apply_and_rollback(
            actions in proptest::collection::vec(generated_action(), 1..=8)
        ) {
            let fixture = fixture();
            let root = fixture.root.clone();

            // Seed whatever the drawn actions need to already exist. A `create` needs its target
            // absent, so nothing is seeded for it.
            //
            // `expected` is the post-apply state the plan describes, accumulated alongside the
            // request. Asserting the *forward* direction as well as the round-trip is what makes the
            // rename-then-create collision visible: rollback restores every touched path from its
            // pre-apply state, so a batch whose apply silently lost the created file still passes an
            // inverse-only property.
            let mut files = Vec::new();
            let mut expected: Vec<(String, Option<String>)> = Vec::new();
            for (index, action) in actions.iter().enumerate() {
                let existing = format!("src/f{index}.ts");
                match action {
                    GeneratedAction::Create => {
                        files.push(serde_json::json!({
                            "path": format!("src/new{index}.ts"),
                            "action": "create",
                            "unified_diff": whole_file_diff(&format!("created {index}")),
                            "base_digest": ABSENT_DIGEST,
                        }));
                        expected.push((
                            format!("src/new{index}.ts"),
                            Some(format!("created {index}")),
                        ));
                    }
                    GeneratedAction::Modify => {
                        std::fs::write(
                            root.join(&existing),
                            format!("line one\nvalue {index}\nline three\n"),
                        )
                        .expect("seed");
                        files.push(serde_json::json!({
                            "path": existing,
                            "action": "modify",
                            "unified_diff": replace_line_diff(
                                &format!("value {index}"),
                                &format!("changed {index}"),
                                2,
                            ),
                        }));
                        expected.push((
                            existing,
                            Some(format!("line one\nchanged {index}\nline three\n")),
                        ));
                    }
                    GeneratedAction::Delete => {
                        std::fs::write(root.join(&existing), format!("doomed {index}\n"))
                            .expect("seed");
                        files.push(serde_json::json!({ "path": existing.clone(), "action": "delete" }));
                        expected.push((existing, None));
                    }
                    GeneratedAction::Rename | GeneratedAction::RenameThenCreate => {
                        std::fs::write(root.join(&existing), format!("moving {index}\n"))
                            .expect("seed");
                        files.push(serde_json::json!({
                            "path": format!("src/moved{index}.ts"),
                            "action": "rename",
                            "source_path": existing.clone(),
                        }));
                        expected.push((
                            format!("src/moved{index}.ts"),
                            Some(format!("moving {index}\n")),
                        ));
                        if matches!(action, GeneratedAction::RenameThenCreate) {
                            files.push(serde_json::json!({
                                "path": existing.clone(),
                                "action": "create",
                                "unified_diff": whole_file_diff(&format!("replacement {index}")),
                            }));
                            expected.push((existing, Some(format!("replacement {index}"))));
                        } else {
                            expected.push((existing, None));
                        }
                    }
                }
            }

            let before = snapshot(&root);

            let request = serde_json::json!({
                "plan_id": "plan_prop",
                "run_id": "run_prop",
                "model_id": "qwen-coder",
                "conversation_mode": "agent",
                "prompt_hash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "timestamp": "2026-08-13T10:00:00Z",
                "transcript_uri": "zoc://runs/run_prop",
                "checkpoint": true,
                "files": files,
            });
            let response = post(
                fixture.port,
                "/workspace/apply-hunks",
                Some(TEST_TOKEN),
                &request.to_string(),
            );
            proptest::prop_assert!(response.contains(" 200 "), "apply failed: {}", response);
            let checkpoint_id = json_of(&response)["checkpoint_id"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            proptest::prop_assert!(!checkpoint_id.is_empty(), "no checkpoint id: {}", response);

            // The forward direction: every file the plan described is in the state it described.
            for (path, content) in &expected {
                let absolute = root.join(path);
                match content {
                    Some(body) => {
                        let actual = std::fs::read_to_string(&absolute).unwrap_or_default();
                        proptest::prop_assert_eq!(&actual, body, "{} after apply", path);
                    }
                    None => proptest::prop_assert!(
                        !absolute.exists(),
                        "{} should not exist after apply",
                        path
                    ),
                }
            }

            // And the apply has to have *done* something, or the round-trip below is vacuous.
            let after_apply = snapshot(&root);
            proptest::prop_assert_ne!(&before, &after_apply, "the apply changed nothing");

            let rolled = post(
                fixture.port,
                "/workspace/rollback",
                Some(TEST_TOKEN),
                &serde_json::json!({ "checkpoint_id": checkpoint_id }).to_string(),
            );
            proptest::prop_assert!(rolled.contains(" 200 "), "rollback failed: {}", rolled);

            // The property: apply then rollback is the identity on the workspace — every path
            // except the one the apply is an *account* of.
            //
            // The ledger is append-only (UR7), and the checkpoint is captured before it is
            // staged, so a rollback deliberately leaves the record in place. Erasing it would
            // make the ledger a mutable view of current state rather than a history, and would
            // lose the one fact a reviewer wants after an undo: that this Run wrote here.
            let ledger = PathBuf::from(provenance::LEDGER_RELATIVE_PATH);
            let mut after_rollback = snapshot(&root);
            let record_line = after_rollback.remove(&ledger);
            let mut expected_after = before.clone();
            expected_after.remove(&ledger);
            proptest::prop_assert_eq!(after_rollback, expected_after);

            // And the record is still there, now reading superseded: the rollback changed the
            // bytes the record's digest was taken over, which is exactly what `query` reports.
            proptest::prop_assert!(record_line.is_some(), "the provenance record was rolled back");
            let records = provenance::load(&root).unwrap_or_default();
            proptest::prop_assert_eq!(records.len(), 1);
            for file in &records[0].files {
                let restored = provenance::query(
                    &root,
                    &provenance::ProvenanceQuery {
                        path: file.path.clone(),
                        start_line: None,
                        end_line: None,
                    },
                )
                .unwrap_or_default();
                // Non-empty first: `all` over nothing is true, and a query that stopped
                // matching would otherwise turn this assertion into a no-op.
                proptest::prop_assert!(!restored.is_empty(), "{} has no record", file.path);
                proptest::prop_assert!(
                    restored.iter().all(|record| record.superseded),
                    "{} should read superseded after a rollback",
                    file.path
                );
            }
        }
    }

    // ── Per-Run worktree isolation through the bridge (ui-rebuild UR9.1, UR9.2) ──

    /// An isolated Run reads, writes and runs commands in **its** root, not the shared one.
    ///
    /// The binding is made by hand rather than by `worktree::create_with`, because what is
    /// under test is the bridge's resolution: every route has to consult the Run's root, and
    /// a route that forgot to would pass a lifecycle test and still corrupt the checkout.
    /// The two copies of `src/a.ts` differ on purpose — identical content would make a read
    /// of the wrong file indistinguishable from a read of the right one.
    #[test]
    fn an_isolated_run_reads_and_writes_its_own_worktree() {
        let fixture = fixture();
        let root = &fixture.root;
        let worktree = root.join(".zoc/worktrees/run_iso");
        std::fs::create_dir_all(worktree.join("src")).expect("mkdir");
        std::fs::write(root.join("src/a.ts"), "the main checkout\n").expect("write");
        std::fs::write(worktree.join("src/a.ts"), "keep\nbefore\ntail\n").expect("write");

        fixture.roots.bind(&crate::worktree::Isolation {
            run_id: "run_iso".to_string(),
            root: worktree.display().to_string(),
            branch: Some("zoc/run/run_iso".to_string()),
            base: Some("main".to_string()),
            isolated: true,
            reason: None,
        });

        // Read: the Run's own copy, not the shared one.
        let read = post(
            fixture.port,
            "/workspace/read",
            Some(TEST_TOKEN),
            &serde_json::json!({ "path": "src/a.ts", "run_id": "run_iso" }).to_string(),
        );
        assert!(read.contains(" 200 "), "{read}");
        assert_eq!(
            json_of(&read)["content"].as_str(),
            Some("keep\nbefore\ntail\n")
        );

        // Apply: into the worktree, and the main checkout is left exactly as it was.
        let applied = post(
            fixture.port,
            "/workspace/apply-hunks",
            Some(TEST_TOKEN),
            &serde_json::json!({
                "plan_id": "plan_iso",
                "run_id": "run_iso",
                "checkpoint": false,
                "files": [{
                    "path": "src/a.ts",
                    "action": "modify",
                    "unified_diff": replace_line_diff("before", "after", 2),
                }],
            })
            .to_string(),
        );
        assert!(applied.contains(" 200 "), "{applied}");
        assert_eq!(
            std::fs::read_to_string(worktree.join("src/a.ts")).expect("worktree"),
            "keep\nafter\ntail\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("src/a.ts")).expect("main"),
            "the main checkout\n",
            "the shared checkout must not have been touched"
        );

        // A command with no `cwd` runs in the Run's root, so its `pnpm test` tests what the
        // Run wrote rather than what another Run is editing.
        #[cfg(unix)]
        {
            let ran = post(
                fixture.port,
                "/workspace/run-command",
                Some(TEST_TOKEN),
                &serde_json::json!({ "command": "pwd", "run_id": "run_iso" }).to_string(),
            );
            assert!(ran.contains(" 200 "), "{ran}");
            let stdout = json_of(&ran)["stdout"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let expected = std::fs::canonicalize(&worktree).expect("canonical");
            assert_eq!(
                std::fs::canonicalize(stdout.trim()).expect("reported cwd"),
                expected,
                "the command ran in {stdout}"
            );
        }
    }

    /// A Run with no binding is the untouched default (UR9.6): same root, same behaviour.
    #[test]
    fn an_unbound_run_still_resolves_against_the_main_checkout() {
        let fixture = fixture();
        std::fs::write(fixture.root.join("src/a.ts"), "shared\n").expect("write");

        let read = post(
            fixture.port,
            "/workspace/read",
            Some(TEST_TOKEN),
            &serde_json::json!({ "path": "src/a.ts", "run_id": "run_unbound" }).to_string(),
        );
        assert!(read.contains(" 200 "), "{read}");
        assert_eq!(json_of(&read)["content"].as_str(), Some("shared\n"));
    }
}
