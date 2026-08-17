//! Owns the optional `llama-server` subprocesses that serve locally-loaded
//! `.gguf` models. Spawned on demand by `llamacpp_load`, killed by
//! `llamacpp_unload` (and by the window-destroyed handler in `lib.rs` so we
//! never leak a GPU process when the app closes).
//!
//! ## One supervisor per resident model (UR10.1, ui-rebuild task 11.7)
//!
//! [`LlamaPool`] holds a [`LlamaServerSupervisor`] per resident model, each with
//! its own four-state machine, its own child, and its own port. The supervisor
//! itself is unchanged by that: it was already a self-contained unit, and the
//! only things that made it a singleton were the fixed port and the single
//! `manage`d instance. Ports are now asked of the OS ([`allocate_port`]) unless
//! the caller pinned one, so two models can be resident at once — but a load
//! evicts the others by default, so a user who wants one model still gets
//! exactly one process (UR10.6).
//!
//! Unlike the agent sidecar in `sidecar.rs`, this supervisor does NOT
//! auto-restart on crash — a llama-server exit usually means the model
//! failed to load (OOM, missing file, bad quant) and restarting would
//! just mask the error. The frontend can re-issue `llamacpp_load` after
//! the user picks a different model.
//!
//! ## Readiness state machine (R3.3, R3.4, R3.9)
//!
//! The supervisor reports exactly one of four states — `stopped`, `starting`,
//! `ready`, `error` — held in [`LlamaServerStatus::state`]. The transition
//! logic is factored into the pure [`next_state`] function so the state
//! machine can be property-tested without spawning a process or waiting on a
//! real clock. `llamacpp_load` keeps ownership of the process and the HTTP
//! client, calls `next_state` on each `/health` tick, and pushes a
//! `llamacpp://status` event on every transition so the picker updates on
//! receipt rather than by polling (R3.5).

use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::sleep;

use crate::hardware_fit::{plan_residency, FitInputs, ResidencyPlan};

const HOST: &str = "127.0.0.1";
const RUNTIME_STATE_FILENAME: &str = "llamacpp-runtime.json";

/// R3.11 — the `Readiness_Deadline` applied to a model record that carries no
/// override. Replaces the previous hard-coded `LOAD_TIMEOUT = 300s`: the
/// deadline is now a per-load parameter (see [`llamacpp_load`]) that falls back
/// to this value when the caller supplies none.
pub const DEFAULT_READINESS_DEADLINE: Duration = Duration::from_secs(120);
/// The value [`deadline_error_message`] recommends for large quantised models.
/// Carries forward the original `LOAD_TIMEOUT` rationale — a 70B Q4_K_M cold
/// load routinely takes 60–120s warm and 3–5 minutes from a cold cache — as a
/// recommendation attached to the per-model override rather than a global floor.
pub const RECOMMENDED_LARGE_MODEL_DEADLINE_SECS: u64 = 300;

const HEALTH_INTERVAL: Duration = Duration::from_millis(500);
// Each /health probe gets its own short timeout so the polling loop
// stays responsive — the readiness deadline bounds the *total* time we
// keep retrying, not any one HTTP call.
const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// Trailing captured stdout/stderr lines retained for the error report (R3.4).
/// Enough to show a couple of load attempts' worth of llama.cpp diagnostics
/// without letting the buffer grow unbounded for the lifetime of the process.
const LOG_TAIL_CAP: usize = 100;

/// The `externalBin` basename Tauri ships `llama-server` under (R11.1). Tauri
/// strips the `-<target-triple>` suffix when bundling, so the installed name is
/// the bare one — same convention `bundled_hotpath_path` relies on in
/// `sidecar.rs`.
const SIDECAR_BASENAME: &str = "llama-server";

/// Which of the two resolution paths produced the program we spawn (R11.3).
///
/// Carried as a value rather than only logged so the seam is assertable without
/// a live spawn (R11.5): the decision is a pure function of "does this file
/// exist", and that is the thing a bundling regression would break.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServerBinarySource {
    /// The `externalBin` binary sitting beside the main executable.
    Bundled,
    /// No bundled binary found; falling back to whatever `llama-server` is on
    /// `PATH`. Supported for dev builds, but logged rather than silent (R11.3).
    Path,
}

/// The program `llamacpp_load` will spawn, plus how it was found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedServerBinary {
    pub program: PathBuf,
    pub source: ServerBinarySource,
}

/// Pure half of sidecar resolution (R11.2, R11.3).
///
/// Split from [`resolve_server_binary`] so the bundled-vs-`PATH` decision can be
/// tested against a temp directory instead of the real `current_exe()`. Mirrors
/// `tauri_plugin_shell`'s own `relative_command_path`: the sidecar lives beside
/// the executable, with `.exe` appended on Windows.
pub fn resolve_server_binary_in(exe_dir: Option<&Path>) -> ResolvedServerBinary {
    let name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        SIDECAR_BASENAME
    };
    if let Some(dir) = exe_dir {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return ResolvedServerBinary {
                program: candidate,
                source: ServerBinarySource::Bundled,
            };
        }
    }
    ResolvedServerBinary {
        program: PathBuf::from(SIDECAR_BASENAME),
        source: ServerBinarySource::Path,
    }
}

/// Resolve the bundled sidecar beside the running executable, else `PATH`.
fn resolve_server_binary() -> ResolvedServerBinary {
    let exe = std::env::current_exe().ok();
    let dir = exe.as_deref().and_then(Path::parent);
    resolve_server_binary_in(dir)
}

/// R3.9 — the supervisor reports exactly one of these four states for the
/// supervised `llama-server` process.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LlamaState {
    #[default]
    Stopped,
    Starting,
    Ready,
    Error,
}

/// The outcome of a single readiness probe, fed to [`next_state`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeOutcome {
    /// `/health` did not (yet) report success and the child is still alive.
    Pending,
    /// `/health` returned a success status.
    Healthy,
    /// The child process exited (crash, OOM, bad quant, or external kill).
    ChildExited { code: Option<i32> },
}

/// Next state from the current state and one probe outcome (R3.3, R3.4, R3.9).
///
/// Pure: no I/O, no clock — the caller supplies `elapsed` (time since spawn)
/// and `deadline` (the resolved `Readiness_Deadline`, either the 120s default
/// or the model's override), so the configurable deadline is testable without
/// waiting on a real clock.
///
/// Semantics:
/// - The deadline only bites while `Starting`: a successful probe before the
///   deadline implies `Ready`; elapsing the deadline without one implies
///   `Error`.
/// - A child exit from either active state (`Starting`/`Ready`) is an `Error`.
/// - `Stopped` and `Error` are absorbing under probe outcomes; re-entry into
///   `Starting` happens on load, not here.
pub fn next_state(
    current: LlamaState,
    outcome: ProbeOutcome,
    elapsed: Duration,
    deadline: Duration,
) -> LlamaState {
    match current {
        LlamaState::Stopped => LlamaState::Stopped,
        LlamaState::Error => LlamaState::Error,
        LlamaState::Starting => match outcome {
            ProbeOutcome::Healthy => LlamaState::Ready,
            ProbeOutcome::ChildExited { .. } => LlamaState::Error,
            ProbeOutcome::Pending if elapsed > deadline => LlamaState::Error,
            ProbeOutcome::Pending => LlamaState::Starting,
        },
        LlamaState::Ready => match outcome {
            // Once ready, the deadline is spent — only a child exit unseats it.
            // A transient probe miss keeps the server ready.
            ProbeOutcome::ChildExited { .. } => LlamaState::Error,
            _ => LlamaState::Ready,
        },
    }
}

/// R3.4 — the deadline-expiry message. Names the per-model setting that raises
/// the deadline (`readiness_deadline_secs`) and the recommended value, so the
/// error state turns a dead end into a next action rather than an unexplained
/// stall.
pub fn deadline_error_message(deadline: Duration) -> String {
    format!(
        "Model did not become ready within {}s. Raise `readiness_deadline_secs` \
         for this model in Settings → Models ({}s is typical for a 70B Q4 cold load).",
        deadline.as_secs(),
        RECOMMENDED_LARGE_MODEL_DEADLINE_SECS,
    )
}

/// Startup arguments for `llama-server`. Only options that must be set at spawn
/// time appear here; sampling knobs (`temperature`, `top_p`, …) are per-request
/// on the OpenAI-compatible endpoint, not process arguments.
struct ServerArgs<'a> {
    model_path: &'a str,
    n_gpu_layers: u32,
    host: &'a str,
    port: u16,
    n_ctx: Option<u32>,
    n_threads: Option<u32>,
    n_batch: Option<u32>,
    flash_attn: bool,
    top_k: Option<u32>,
}

/// Build the `llama-server` argument vector. Pure so the exact argv is asserted
/// in tests without spawning a process (task 7.5).
fn build_server_args(cfg: &ServerArgs) -> Vec<String> {
    let mut args = vec![
        "-m".to_string(),
        cfg.model_path.to_string(),
        "-ngl".to_string(),
        cfg.n_gpu_layers.to_string(),
        "--host".to_string(),
        cfg.host.to_string(),
        "--port".to_string(),
        cfg.port.to_string(),
    ];
    if let Some(ctx) = cfg.n_ctx {
        args.push("--ctx-size".to_string());
        args.push(ctx.to_string());
    }
    if let Some(threads) = cfg.n_threads {
        args.push("--threads".to_string());
        args.push(threads.to_string());
    }
    if let Some(batch) = cfg.n_batch {
        args.push("--batch-size".to_string());
        args.push(batch.to_string());
    }
    if cfg.flash_attn {
        args.push("--flash-attn".to_string());
    }
    if let Some(k) = cfg.top_k {
        args.push("--top-k".to_string());
        args.push(k.to_string());
    }
    args
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct LlamaServerStatus {
    /// R3.9: exactly one of stopped | starting | ready | error.
    pub state: LlamaState,
    /// Retained for existing consumers; always `state == Ready`.
    pub running: bool,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub base_url: Option<String>,
    pub loaded_model_id: Option<String>,
    pub loaded_model_path: Option<String>,
    pub n_gpu_layers: Option<u32>,
    pub n_ctx: Option<u32>,
    pub n_threads: Option<u32>,
    pub n_batch: Option<u32>,
    pub temperature: Option<f32>,
    pub top_p: Option<f32>,
    pub top_k: Option<u32>,
    pub repeat_penalty: Option<f32>,
    pub max_tokens: Option<u32>,
    pub flash_attn: Option<bool>,
    /// R3.4: trailing captured stdout/stderr, populated on `Error`.
    pub log_tail: Vec<String>,
    pub last_error: Option<String>,
}

impl LlamaServerStatus {
    /// Set the reported state and keep `running` in lockstep as `state ==
    /// Ready`, so the legacy boolean can never disagree with the state (R3.9).
    fn set_state(&mut self, state: LlamaState) {
        self.state = state;
        self.running = state == LlamaState::Ready;
    }

    /// Clear live process fields while retaining model identity for error
    /// attribution in the picker. `llamacpp_unload` resets the whole status.
    fn clear_connection(&mut self) {
        self.host = None;
        self.port = None;
        self.base_url = None;
        self.n_gpu_layers = None;
        self.n_ctx = None;
        self.n_threads = None;
        self.n_batch = None;
        self.temperature = None;
        self.top_p = None;
        self.top_k = None;
        self.repeat_penalty = None;
        self.max_tokens = None;
        self.flash_attn = None;
    }
}

pub struct LlamaServerSupervisor {
    status: Mutex<LlamaServerStatus>,
    child: Mutex<Option<Child>>,
    // Incremented on every load / unload so stdout-drain tasks for stale
    // children become no-ops and can't overwrite status for the current one,
    // and so an in-flight load aborts when it is superseded.
    generation: AtomicU64,
    // Bounded ring buffer of the most recent captured stdout/stderr lines,
    // copied into `status.log_tail` when the supervisor enters `Error` (R3.4).
    log_lines: Mutex<VecDeque<String>>,
    // Serializes loads *of this model* so two `llama-server` processes never
    // race for this entry's port (R3.6). Held for the whole load, including the
    // readiness wait. Cross-model serialization is the pool's job and is
    // deliberately narrower: two different models may start at the same time,
    // because they are given different ports (UR10.1).
    load_lock: AsyncMutex<()>,
}

impl Default for LlamaServerSupervisor {
    fn default() -> Self {
        Self {
            status: Mutex::new(LlamaServerStatus::default()),
            child: Mutex::new(None),
            generation: AtomicU64::new(0),
            log_lines: Mutex::new(VecDeque::new()),
            load_lock: AsyncMutex::new(()),
        }
    }
}

impl LlamaServerSupervisor {
    pub fn snapshot(&self) -> LlamaServerStatus {
        self.status.lock().clone()
    }

    /// Append a captured output line to the bounded tail buffer.
    fn push_log_line(&self, line: String) {
        let mut buf = self.log_lines.lock();
        while buf.len() >= LOG_TAIL_CAP {
            buf.pop_front();
        }
        buf.push_back(line);
    }

    /// Snapshot the retained output tail (oldest → newest).
    fn log_tail_snapshot(&self) -> Vec<String> {
        self.log_lines.lock().iter().cloned().collect()
    }

    /// Drop the retained tail. Called at the start of each load so an error's
    /// tail reflects only the current attempt.
    fn clear_log_lines(&self) {
        self.log_lines.lock().clear();
    }

    /// Bumps the generation counter (invalidating any in-flight drain task or
    /// load) and SIGKILLs the child without awaiting it. Best-effort variant
    /// used by the app-quit handler, where the process is torn down anyway and
    /// `kill_on_drop` reaps whatever is left.
    pub fn kill_child(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(mut child) = self.child.lock().take() {
            let _ = child.start_kill();
        }
    }

    /// R3.6 — stop the current child and **wait for it to exit** before
    /// returning, so the next spawn cannot briefly share this entry's port with
    /// it. The child is moved out of the mutex before the await so the (sync)
    /// `parking_lot` lock is never held across a suspension point.
    pub async fn kill_child_and_wait(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let child = self.child.lock().take();
        if let Some(mut child) = child {
            // `kill` sends SIGKILL (TerminateProcess on Windows) *and* reaps
            // the child, so the OS has released the port when this returns.
            let _ = child.kill().await;
        }
    }

    /// Stop this entry's child and forget everything transient about it. The
    /// model identity goes too: an entry reset this way is no longer resident.
    async fn reset(&self) {
        self.kill_child_and_wait().await;
        *self.status.lock() = LlamaServerStatus::default();
        self.log_lines.lock().clear();
    }
}

/// UR10.1 — one [`LlamaServerSupervisor`] per resident model, each on its own
/// port, each running the same four-state machine.
///
/// Entries are held in **load order**: the last one loaded is the *primary*, and
/// the primary is what [`llamacpp_status`], the `llamacpp://status` snapshots and
/// the runtime-state file report. That is what keeps a renderer that knows about
/// exactly one local model correct while the pool underneath it can hold several
/// (UR10.6) — and it is the honest answer to "which model is the current one",
/// because loading a model is how a user says which one they mean.
///
/// Lock order is `entries` → an entry's `status`, never the reverse. Nothing here
/// holds `entries` across an await.
pub struct LlamaPool {
    entries: Mutex<Vec<PoolEntry>>,
    /// Held only while a load picks its port and evicts the models it replaces —
    /// never across the readiness wait. Two loads must not choose the same port;
    /// they may perfectly well be starting at the same time on different ones.
    admission: AsyncMutex<()>,
}

struct PoolEntry {
    model_id: String,
    sup: Arc<LlamaServerSupervisor>,
}

impl Default for LlamaPool {
    fn default() -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
            admission: AsyncMutex::new(()),
        }
    }
}

impl LlamaPool {
    /// The supervisor for `model_id`, created on first load and promoted to
    /// primary. Re-loading a resident model reuses its entry, so that model's
    /// `load_lock` still serialises the two loads and its generation counter
    /// still cancels the older one — the R3.6 guarantees are per entry now, and
    /// re-load is exactly the case they were written for.
    fn admit(&self, model_id: &str) -> Arc<LlamaServerSupervisor> {
        let mut entries = self.entries.lock();
        let entry = match entries.iter().position(|e| e.model_id == model_id) {
            Some(i) => entries.remove(i),
            None => PoolEntry {
                model_id: model_id.to_string(),
                sup: Arc::new(LlamaServerSupervisor::default()),
            },
        };
        let sup = Arc::clone(&entry.sup);
        entries.push(entry);
        sup
    }

    /// Ports held by resident models other than `except`, each paired with the
    /// model holding it — the input to [`plan_port`]. A port counts as held from
    /// the moment its load records it, not from the moment the server answers,
    /// so a `Starting` entry cannot have its port taken out from under it.
    fn taken_ports(&self, except: &str) -> Vec<(String, u16)> {
        self.entries
            .lock()
            .iter()
            .filter(|e| e.model_id != except)
            .filter_map(|e| {
                let port = e.sup.status.lock().port;
                port.map(|p| (e.model_id.clone(), p))
            })
            .collect()
    }

    /// Weights on disk for every resident model except `except`, in load order —
    /// the input to [`plan_residency`]. Paths are copied out under the lock and
    /// measured outside it, because a `stat` is a syscall and `entries` sits on the
    /// load path.
    ///
    /// A model whose file cannot be measured counts as zero rather than blocking
    /// the load: the number exists to decide whether to refuse, and refusing
    /// because *another* model's path has since moved is a refusal the user cannot
    /// act on.
    fn resident_footprints(&self, except: &str) -> Vec<(String, u64)> {
        let paths: Vec<(String, Option<String>)> = self
            .entries
            .lock()
            .iter()
            .filter(|e| e.model_id != except)
            .map(|e| {
                (
                    e.model_id.clone(),
                    e.sup.status.lock().loaded_model_path.clone(),
                )
            })
            .collect();
        paths
            .into_iter()
            .map(|(model_id, path)| {
                let bytes = path
                    .and_then(|p| std::fs::metadata(p).ok())
                    .map(|meta| meta.len())
                    .unwrap_or(0);
                (model_id, bytes)
            })
            .collect()
    }

    fn primary(&self) -> Option<Arc<LlamaServerSupervisor>> {
        self.entries.lock().last().map(|e| Arc::clone(&e.sup))
    }

    /// The most recently loaded model's status, or a default `stopped` one when
    /// nothing is resident.
    pub fn snapshot(&self) -> LlamaServerStatus {
        self.primary().map(|sup| sup.snapshot()).unwrap_or_default()
    }

    /// Resident model ids, oldest load first. Test-only: the renderer asks for
    /// the primary, and a pool-wide status command belongs with the routing that
    /// needs one (task 11.8) rather than being added here with no caller.
    #[cfg(test)]
    fn resident_ids(&self) -> Vec<String> {
        self.entries
            .lock()
            .iter()
            .map(|e| e.model_id.clone())
            .collect()
    }

    /// Stop and forget every resident model except `keep`, returning the ids
    /// evicted. This is what a load does by default: one model in, the previous
    /// one out, so a user who wants one model keeps one process (UR10.6).
    async fn evict_others(&self, keep: &str) -> Vec<String> {
        let doomed: Vec<PoolEntry> = {
            let mut entries = self.entries.lock();
            // The caller holds `admission` and admitted `keep` under it. Without
            // that ordering `keep` can be evicted by a concurrent load between
            // its own `admit` and this call, and the partition below then dooms
            // every entry and re-admits nothing.
            debug_assert!(
                entries.iter().any(|e| e.model_id == keep),
                "evict_others({keep}) with a keeper that is not resident"
            );
            let (kept, doomed) = std::mem::take(&mut *entries)
                .into_iter()
                .partition(|e| e.model_id == keep);
            *entries = kept;
            doomed
        };
        let mut evicted = Vec::with_capacity(doomed.len());
        for entry in doomed {
            entry.sup.reset().await;
            evicted.push(entry.model_id);
        }
        evicted
    }

    /// Stop and forget one model, or every model when `model_id` is `None` —
    /// which is what a bare `llamacpp_unload()` means to a user switching the
    /// local server off. Returns the ids actually unloaded.
    pub async fn unload(&self, model_id: Option<&str>) -> Vec<String> {
        let doomed: Vec<PoolEntry> = {
            let mut entries = self.entries.lock();
            match model_id {
                None => std::mem::take(&mut *entries),
                Some(id) => {
                    let (doomed, kept) = std::mem::take(&mut *entries)
                        .into_iter()
                        .partition(|e| e.model_id == id);
                    *entries = kept;
                    doomed
                }
            }
        };
        let mut unloaded = Vec::with_capacity(doomed.len());
        for entry in doomed {
            entry.sup.reset().await;
            unloaded.push(entry.model_id);
        }
        unloaded
    }

    /// App-quit hook. Kills every child so no GPU process outlives the window,
    /// and leaves the runtime-state file saying nothing is resident.
    pub fn shutdown(&self) {
        let entries = std::mem::take(&mut *self.entries.lock());
        for entry in &entries {
            entry.sup.kill_child();
        }
        write_runtime_state(&LlamaServerStatus::default());
    }
}

fn validate_gguf(path: &str) -> Result<(), String> {
    if !path.to_ascii_lowercase().ends_with(".gguf") {
        return Err(format!("not a .gguf file: {path}"));
    }
    if !Path::new(path).exists() {
        return Err(format!("file does not exist: {path}"));
    }
    Ok(())
}

fn port_free(host: &str, port: u16) -> Result<(), String> {
    // Probe by binding briefly. Race-y (another process could grab the port
    // before llama-server does) but catches the common case of an already-
    // running llama-server / another OpenAI-compatible server squatting on
    // the port.
    std::net::TcpListener::bind((host, port))
        .map(drop)
        .map_err(|e| {
            format!("{host}:{port} is already in use ({e}); stop the other process and retry")
        })
}

/// How one load's port was decided (UR10.1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PortPlan {
    /// The caller asked for this port and no resident model holds it. Honoured
    /// as typed: a port set per-model in Settings → Models is a user's choice,
    /// and honouring it is also what keeps the single-model default identical to
    /// the behaviour the fixed `PORT` const used to give (UR10.6).
    Pinned(u16),
    /// Ask the OS for a port. `collided_with` names the resident model already
    /// holding the requested one — reassigning beats refusing, because the
    /// request that loses a pin is otherwise a load the user cannot make, and
    /// nothing outside the supervisor addresses a model by port (every consumer
    /// reads the reported `base_url`).
    Dynamic { collided_with: Option<String> },
}

/// Decide a port from what the caller asked for and what the pool already holds.
///
/// Pure, so "two resident models never share a port" is a property test rather
/// than a race to reproduce. `taken` pairs each resident model with its port.
pub fn plan_port(requested: Option<u16>, taken: &[(String, u16)]) -> PortPlan {
    match requested {
        // Port 0 means "any port" to the OS, so treat it as no request rather
        // than pinning something that could never be bound.
        None | Some(0) => PortPlan::Dynamic {
            collided_with: None,
        },
        Some(port) => match taken.iter().find(|(_, held)| *held == port) {
            None => PortPlan::Pinned(port),
            Some((holder, _)) => PortPlan::Dynamic {
                collided_with: Some(holder.clone()),
            },
        },
    }
}

/// Ask the OS for a free port on `host`, by binding port 0 and reading back what
/// it assigned (UR10.1).
///
/// ponytail: the listener closes before `llama-server` binds the port, so a
/// third party can take it in between — the same race `port_free` has always
/// had. What stops *our own* next load from picking it is the pool recording the
/// port on the entry as soon as it is chosen; an external squatter still shows up
/// as the existing "already in use" load error rather than as silent cross-talk.
/// Upgrade path if that race ever bites: pass the bound listener's fd to
/// `llama-server`, which needs a llama.cpp flag that does not exist today.
fn allocate_port(host: &str) -> Result<u16, String> {
    let listener = std::net::TcpListener::bind((host, 0))
        .map_err(|e| format!("no free port available on {host} ({e})"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("could not read the port the OS assigned on {host} ({e})"))?
        .port();
    drop(listener);
    Ok(port)
}

/// Where the resident model's status is published for the other processes on
/// this machine: the Python sidecar and the Agent_Runtime both read it out of
/// `ZOC_STUDIO_LLAMACPP_STATE_PATH`, which `sidecar.rs` sets from here so the
/// filename lives in one place.
pub(crate) fn runtime_state_path() -> std::path::PathBuf {
    let base = dirs::home_dir()
        .map(|h| h.join(".zoc-studio"))
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    let _ = std::fs::create_dir_all(&base);
    base.join(RUNTIME_STATE_FILENAME)
}

fn write_runtime_state(status: &LlamaServerStatus) {
    let path = runtime_state_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if let Ok(raw) = serde_json::to_string_pretty(status) {
        if std::fs::write(&tmp, raw).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn log_file_path() -> std::path::PathBuf {
    let base = dirs::home_dir()
        .map(|h| h.join(".zoc-studio").join("logs"))
        .unwrap_or_else(|| std::path::PathBuf::from("./logs"));
    let _ = std::fs::create_dir_all(&base);
    base.join("llama-server.log")
}

/// Hard cap on the live log file. When we'd push past this, the active
/// log is rotated to `<path>.1` (overwriting any previous rotation) so
/// disk usage stays bounded. 10 MiB is enough to capture a couple of
/// model loads with verbose stderr but never blocks long enough to
/// matter for `append_log`'s callers.
const LOG_ROTATE_BYTES: u64 = 10 * 1024 * 1024;

fn rotate_log_if_needed(path: &std::path::Path) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() < LOG_ROTATE_BYTES {
        return;
    }
    let rotated = path.with_extension("log.1");
    let _ = std::fs::rename(path, &rotated);
}

fn append_log(line: &str) {
    let path = log_file_path();
    rotate_log_if_needed(&path);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{} {}", chrono::Utc::now().to_rfc3339(), line);
    }
}

/// Move one entry into `Error`, recording the message and the captured output
/// tail (R3.4), then persist and emit the transition. Returns `msg` so callers
/// can `return Err(fail_load(...))` in one expression.
///
/// The emitted event carries the failing entry's status — it names its own model,
/// so a listener can tell whose error it is — while the runtime-state file keeps
/// reporting the pool's primary, which one entry's failure does not change.
fn fail_load<R: Runtime>(
    app: &AppHandle<R>,
    pool: &LlamaPool,
    sup: &LlamaServerSupervisor,
    msg: String,
) -> String {
    let tail = sup.log_tail_snapshot();
    {
        let mut s = sup.status.lock();
        s.clear_connection();
        s.set_state(LlamaState::Error);
        s.last_error = Some(msg.clone());
        s.log_tail = tail;
    }
    write_runtime_state(&pool.snapshot());
    let _ = app.emit("llamacpp://status", sup.snapshot());
    msg
}

/// Drain-task hook: the child's stdout closed, so the process is exiting. If
/// this is still the live generation and the supervisor was up or starting,
/// flip it to `Error` with the captured tail. Stale generations (a newer load
/// or an unload has taken over) are ignored so they can't clobber current state.
fn handle_unexpected_exit<R: Runtime>(
    app: &AppHandle<R>,
    pool: &LlamaPool,
    sup: &LlamaServerSupervisor,
    generation: u64,
) {
    if sup.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    let tail = sup.log_tail_snapshot();
    let emit = {
        let mut s = sup.status.lock();
        if matches!(s.state, LlamaState::Ready | LlamaState::Starting) {
            let was_ready = s.state == LlamaState::Ready;
            s.clear_connection();
            s.set_state(LlamaState::Error);
            s.last_error = Some(
                if was_ready {
                    "llama-server exited unexpectedly; see ~/.zoc-studio/logs/llama-server.log"
                } else {
                    "llama-server exited during startup; see ~/.zoc-studio/logs/llama-server.log"
                }
                .to_string(),
            );
            s.log_tail = tail;
            true
        } else {
            false
        }
    };
    if emit {
        write_runtime_state(&pool.snapshot());
        let _ = app.emit("llamacpp://status", sup.snapshot());
    }
}

// A Tauri command surfacing the full llama.cpp load configuration; the wide
// parameter list mirrors the frontend invoke contract, so we opt out of the
// argument-count lint rather than box every call site into a struct.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn llamacpp_load<R: Runtime>(
    app: AppHandle<R>,
    pool: tauri::State<'_, Arc<LlamaPool>>,
    model_id: String,
    path: String,
    n_gpu_layers: u32,
    n_ctx: Option<u32>,
    n_threads: Option<u32>,
    n_batch: Option<u32>,
    flash_attn: Option<bool>,
    temperature: Option<f32>,
    top_p: Option<f32>,
    top_k: Option<u32>,
    repeat_penalty: Option<f32>,
    max_tokens: Option<u32>,
    host: Option<String>,
    port: Option<u16>,
    // R3.10/R3.11: the per-model `Readiness_Deadline` override in seconds.
    // Absent → `DEFAULT_READINESS_DEADLINE` (120s). Named `readiness_deadline_secs`
    // to match the exact `LocalModel` key the deadline-expiry error points at.
    readiness_deadline_secs: Option<u64>,
    // UR10.1/UR10.6: keep the models already resident running instead of
    // evicting them. Absent → `false`, which is the single-model default: one
    // model in, the previous one out, one process.
    keep_resident: Option<bool>,
) -> Result<LlamaServerStatus, String> {
    validate_gguf(&path)?;

    let actual_host = host.as_deref().unwrap_or(HOST);
    let deadline = readiness_deadline_secs
        .map(Duration::from_secs)
        .unwrap_or(DEFAULT_READINESS_DEADLINE);

    // Admission covers this load from its entry to its running child: joining the
    // pool, evicting what it replaces, choosing its port, publishing `Starting`
    // and spawning. One lock over all of it, because every pair of those steps
    // races with a concurrent load of a *different* model — whose supervisor is a
    // different `load_lock` and so blocks on nothing else. Taken before
    // `pool.admit` rather than after: `evict_others(keep)` reads `entries`, and a
    // keeper that joined outside this lock can be evicted by the other load
    // between its `admit` and its eviction, leaving it spawning a child that no
    // entry points at. Released before the readiness wait — a ≤120 s wait is not
    // something to serialise across models.
    let admission = pool.admission.lock().await;

    // This model's own supervisor, created on first load. Promotes it to primary,
    // so the status commands answer about the model the user just asked for.
    let sup = pool.admit(&model_id);

    // Serialize loads of *this* model: only one may be mid-flight, so a spawn can
    // never overlap a previous one of the same model on the same port (R3.6).
    let _load_guard = sup.load_lock.lock().await;

    // Stop any previous instance of this model and WAIT for it to exit before
    // continuing, so two llama-server processes never share the port (R3.6).
    // `kill_child_and_wait` bumps the generation; claim that value as ours so any
    // later unload or reload (each bumps again) supersedes this load across its
    // whole setup — not just after the child is spawned.
    sup.kill_child_and_wait().await;
    sup.clear_log_lines();
    let my_gen = sup.generation.load(Ordering::SeqCst);

    let actual_port = {
        // `llamacpp_unload` deliberately takes no admission lock — switching the
        // local server off should not queue behind a model that is still
        // starting — so it is the one operation that can supersede this load
        // from here. Cancelled before evicting anything: a load the user has
        // already unloaded must not take another model down with it.
        if sup.generation.load(Ordering::SeqCst) != my_gen {
            return Err("llama-server load was cancelled".to_string());
        }

        if keep_resident.unwrap_or(false) {
            // UR10.5 — the machine has to hold this model *and* the ones already
            // loaded. Refuse before anything is spawned, and name the model that
            // would have to go: the alternative is an OOM inside llama-server whose
            // log tail says nothing about the other resident model that caused it.
            let profile = hardware_probe::probe();
            let incoming = FitInputs {
                model_size_bytes: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
                total_memory_gb: profile.system_memory_gb,
                available_memory_gb: profile.available_memory_gb,
                vram_gb: profile.gpu_memory_gb,
                n_gpu_layers,
            };
            let footprints = pool.resident_footprints(&model_id);
            if let ResidencyPlan::Refuse { evict, reason } = plan_residency(incoming, &footprints) {
                tracing::warn!(
                    target: "llama_server",
                    model = %model_id,
                    evict = ?evict,
                    "refused a residency that will not fit"
                );
                // Forget the refused entry before reporting, so the pool's primary —
                // and with it the runtime-state file `fail_load` rewrites — goes back
                // to a model that is actually serving. A refusal must not make the
                // local server look broken to everything reading that file.
                pool.unload(Some(&model_id)).await;
                return Err(fail_load(&app, &pool, &sup, reason));
            }
        } else {
            let evicted = pool.evict_others(&model_id).await;
            if !evicted.is_empty() {
                tracing::info!(
                    target: "llama_server",
                    evicted = ?evicted,
                    "single-model default: evicted the previously resident model(s)"
                );
            }
        }

        let chosen = match plan_port(port, &pool.taken_ports(&model_id)) {
            PortPlan::Pinned(pinned) => pinned,
            PortPlan::Dynamic { collided_with } => {
                let allocated = match allocate_port(actual_host) {
                    Ok(allocated) => allocated,
                    Err(e) => return Err(fail_load(&app, &pool, &sup, e)),
                };
                match collided_with {
                    Some(holder) => tracing::info!(
                        target: "llama_server",
                        requested = ?port,
                        holder = %holder,
                        allocated,
                        "requested port is held by a resident model; allocated another"
                    ),
                    None => tracing::info!(
                        target: "llama_server",
                        allocated,
                        "allocated a port for this model"
                    ),
                }
                allocated
            }
        };

        // Reset transient status and transition to `Starting`, recording the port
        // immediately: `taken_ports` reads it, so this is what stops the next
        // load from choosing the same one while this server is still starting.
        // `base_url` stays `None` until `Ready` — a caller that resolves it must
        // not be handed a server that cannot answer yet.
        {
            let mut s = sup.status.lock();
            *s = LlamaServerStatus::default();
            s.set_state(LlamaState::Starting);
            s.host = Some(actual_host.to_string());
            s.port = Some(chosen);
            s.loaded_model_id = Some(model_id.clone());
            s.loaded_model_path = Some(path.clone());
        }
        chosen
    };

    write_runtime_state(&pool.snapshot());
    let _ = app.emit("llamacpp://status", sup.snapshot());

    if let Err(e) = port_free(actual_host, actual_port) {
        return Err(fail_load(&app, &pool, &sup, e));
    }

    let args = build_server_args(&ServerArgs {
        model_path: &path,
        n_gpu_layers,
        host: actual_host,
        port: actual_port,
        n_ctx,
        n_threads,
        n_batch,
        flash_attn: flash_attn.unwrap_or(false),
        top_k,
    });

    tracing::info!(
        target: "llama_server",
        path = %path,
        ngl = n_gpu_layers,
        port = actual_port,
        deadline_secs = deadline.as_secs(),
        "spawning llama-server"
    );
    let resolved = resolve_server_binary();
    tracing::info!(
        target: "llama_server",
        source = ?resolved.source,
        program = %resolved.program.display(),
        "resolved llama-server binary"
    );
    append_log(&format!(
        "spawn: {:?} ({:?}) {}",
        resolved.program,
        resolved.source,
        args.join(" ")
    ));

    let mut cmd = Command::new(&resolved.program);
    cmd.args(&args);

    let mut child = match cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(e) => {
            let hint = match resolved.source {
                ServerBinarySource::Bundled => format!(
                    "expected it bundled beside the app ({}). If this is a dev build, \
                     stage it with `make dev` (R11.2, R11.4)",
                    resolved.program.display()
                ),
                ServerBinarySource::Path => "make sure the `llama-server` binary from \
                     llama.cpp is installed and on PATH (R11.3)"
                    .to_string(),
            };
            return Err(fail_load(
                &app,
                &pool,
                &sup,
                format!(
                    "failed to spawn llama-server ({:?}): {e}. {hint}",
                    resolved.source
                ),
            ));
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    // Hand the child to the mutex under the generation claimed at stop time.
    // A concurrent unload/reload bumps the generation past `my_gen`, which the
    // readiness loop and the drain tasks below detect and treat as superseded.
    *sup.child.lock() = Some(child);

    // Superseded while this was spawning? Kill what was just started. The
    // superseding unload has already removed this entry from the pool, so
    // `LlamaPool::shutdown` would not find this child at quit and it would hold
    // its port and its VRAM until `kill_on_drop` happened to fire. Checked after
    // the child is stored, not before: a bump that lands after the store is the
    // superseding side's own `kill_child_and_wait` to make.
    if sup.generation.load(Ordering::SeqCst) != my_gen {
        sup.kill_child_and_wait().await;
        return Err("llama-server load was cancelled".to_string());
    }

    // The child is up and its port is published: another model may now be
    // admitted while this one walks its readiness deadline.
    drop(admission);

    if let Some(out) = stdout {
        let app_for_drain = app.clone();
        let pool_for_drain = Arc::clone(&pool);
        let sup_for_drain = Arc::clone(&sup);
        let drain_gen = my_gen;
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "llama_server::stdout", "{line}");
                append_log(&format!("stdout: {line}"));
                sup_for_drain.push_log_line(format!("stdout: {line}"));
            }
            handle_unexpected_exit(&app_for_drain, &pool_for_drain, &sup_for_drain, drain_gen);
        });
    }
    if let Some(err) = stderr {
        // llama.cpp writes load progress and fatal load errors to stderr, so
        // this is the stream the error tail most needs to capture.
        let sup_for_drain = Arc::clone(&sup);
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "llama_server::stderr", "{line}");
                append_log(&format!("stderr: {line}"));
                sup_for_drain.push_log_line(format!("stderr: {line}"));
            }
        });
    }

    // Poll /health, driving the state machine through `next_state`, until the
    // model is ready, the deadline elapses, or the child dies.
    let client = match reqwest::Client::builder()
        .timeout(HEALTH_PROBE_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(e) => return Err(fail_load(&app, &pool, &sup, format!("http client: {e}"))),
    };
    let url = format!("http://{actual_host}:{actual_port}/health");
    let start_time = Instant::now();
    let mut state = LlamaState::Starting;
    loop {
        // Superseded by an unload or a newer load? Bail without clobbering the
        // state the superseding operation has already published.
        if sup.generation.load(Ordering::SeqCst) != my_gen {
            return Err("llama-server load was cancelled".to_string());
        }

        let elapsed = start_time.elapsed();

        // Detect a child exit (crash) without blocking the loop.
        let exit_code: Option<Option<i32>> = {
            let mut guard = sup.child.lock();
            match guard.as_mut() {
                None => Some(None),
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => Some(status.code()),
                    Ok(None) => None,
                    Err(_) => Some(None),
                },
            }
        };

        let outcome = if let Some(code) = exit_code {
            ProbeOutcome::ChildExited { code }
        } else {
            match client.get(&url).send().await {
                Ok(resp) if resp.status().is_success() => ProbeOutcome::Healthy,
                _ => ProbeOutcome::Pending,
            }
        };

        state = next_state(state, outcome, elapsed, deadline);
        match state {
            LlamaState::Ready => break,
            LlamaState::Error => {
                let msg = match outcome {
                    ProbeOutcome::ChildExited { .. } if elapsed < Duration::from_secs(5) => {
                        format!(
                            "llama-server exited immediately after startup (likely port {actual_port} \
                             conflict or missing binary); check ~/.zoc-studio/logs/llama-server.log"
                        )
                    }
                    ProbeOutcome::ChildExited { .. } => {
                        "llama-server exited during startup; see ~/.zoc-studio/logs/llama-server.log"
                            .to_string()
                    }
                    // Deadline expiry: name the override that raises it (R3.4).
                    _ => deadline_error_message(deadline),
                };
                sup.kill_child_and_wait().await;
                return Err(fail_load(&app, &pool, &sup, msg));
            }
            _ => sleep(HEALTH_INTERVAL).await,
        }
    }

    // Commit `Ready` — but only if we have not been superseded meanwhile. The
    // generation check happens under the status lock so an unload racing the
    // final tick cannot leave the status `Ready` with a dead child.
    let committed = {
        let mut s = sup.status.lock();
        if sup.generation.load(Ordering::SeqCst) == my_gen {
            s.set_state(LlamaState::Ready);
            s.host = Some(actual_host.to_string());
            s.port = Some(actual_port);
            s.base_url = Some(format!("http://{actual_host}:{actual_port}"));
            s.loaded_model_id = Some(model_id);
            s.loaded_model_path = Some(path);
            s.n_gpu_layers = Some(n_gpu_layers);
            s.n_ctx = n_ctx;
            s.n_threads = n_threads;
            s.n_batch = n_batch;
            s.temperature = temperature;
            s.top_p = top_p;
            s.top_k = top_k;
            s.repeat_penalty = repeat_penalty;
            s.max_tokens = max_tokens;
            s.flash_attn = Some(flash_attn.unwrap_or(false));
            s.log_tail = Vec::new();
            s.last_error = None;
            true
        } else {
            false
        }
    };
    if !committed {
        return Err("llama-server load was cancelled".to_string());
    }

    let snap = sup.snapshot();
    write_runtime_state(&pool.snapshot());
    let _ = app.emit("llamacpp://status", snap.clone());
    Ok(snap)
}

#[tauri::command]
pub async fn llamacpp_unload<R: Runtime>(
    app: AppHandle<R>,
    pool: tauri::State<'_, Arc<LlamaPool>>,
    // UR10.1: which resident model to stop. Absent → all of them, which is what
    // "stop the local server" means to a user with one model loaded, and the
    // only thing a renderer that knows about one model can mean by it.
    model_id: Option<String>,
) -> Result<LlamaServerStatus, String> {
    // Awaits each child's exit so a follow-on load never races a dying process
    // for its port (R3.6). Bumping the generation also cancels any in-flight
    // load's readiness wait.
    let unloaded = pool.unload(model_id.as_deref()).await;
    tracing::info!(target: "llama_server", unloaded = ?unloaded, "unloaded");
    // The primary after the unload: `stopped` when the pool is empty, and the
    // still-resident model when one of several was unloaded.
    let snap = pool.snapshot();
    write_runtime_state(&snap);
    let _ = app.emit("llamacpp://status", snap.clone());
    Ok(snap)
}

#[tauri::command]
pub fn llamacpp_status(pool: tauri::State<'_, Arc<LlamaPool>>) -> LlamaServerStatus {
    pool.snapshot()
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn any_llama_state() -> impl Strategy<Value = LlamaState> {
        prop_oneof![
            Just(LlamaState::Stopped),
            Just(LlamaState::Starting),
            Just(LlamaState::Ready),
            Just(LlamaState::Error),
        ]
    }

    fn any_probe_outcome() -> impl Strategy<Value = ProbeOutcome> {
        prop_oneof![
            Just(ProbeOutcome::Pending),
            Just(ProbeOutcome::Healthy),
            any::<Option<i32>>().prop_map(|code| ProbeOutcome::ChildExited { code }),
        ]
    }

    /// A pure model of the supervisor's process lifecycle, used to prove the
    /// stop-before-spawn invariant (R3.6) without spawning real processes. A
    /// `switch` mirrors `llamacpp_load`: it stops (awaits exit) *then* spawns.
    #[derive(Default)]
    struct SupervisorModel {
        state: LlamaState,
        live: u32,
    }

    impl SupervisorModel {
        fn stop(&mut self) {
            // `kill_child_and_wait` awaits exit ⇒ zero live processes after.
            self.live = 0;
            self.state = LlamaState::Stopped;
        }

        fn spawn(&mut self) {
            assert_eq!(self.live, 0, "spawn must be preceded by a completed stop");
            self.live = 1;
            self.state = LlamaState::Starting;
        }

        fn switch(&mut self) {
            self.stop();
            self.spawn();
        }

        fn probe(&mut self, outcome: ProbeOutcome, elapsed: Duration, deadline: Duration) {
            self.state = next_state(self.state, outcome, elapsed, deadline);
            // An observed child exit reaps the process.
            if matches!(outcome, ProbeOutcome::ChildExited { .. }) {
                self.live = 0;
            }
        }
    }

    #[derive(Clone, Debug)]
    enum Op {
        Switch,
        Stop,
        Probe {
            outcome: ProbeOutcome,
            elapsed_secs: u64,
        },
    }

    fn any_op() -> impl Strategy<Value = Op> {
        prop_oneof![
            Just(Op::Switch),
            Just(Op::Stop),
            (any_probe_outcome(), 0u64..=600).prop_map(|(outcome, elapsed_secs)| Op::Probe {
                outcome,
                elapsed_secs
            }),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        /// Feature: zoc-ai-agent-chat-overhaul, Property 7: The model supervisor
        /// holds exactly one state and one live process.
        ///
        /// A successful probe before the deadline implies ready.
        #[test]
        fn prop_healthy_before_deadline_is_ready(
            deadline_secs in 1u64..=600,
            elapsed_secs in 0u64..=600,
            current in any_llama_state(),
        ) {
            let deadline = Duration::from_secs(deadline_secs);
            let elapsed = Duration::from_secs(elapsed_secs);
            let next = next_state(current, ProbeOutcome::Healthy, elapsed, deadline);
            match current {
                LlamaState::Starting | LlamaState::Ready => {
                    prop_assert_eq!(next, LlamaState::Ready);
                }
                // Stopped/Error are absorbing under probe outcomes.
                LlamaState::Stopped => prop_assert_eq!(next, LlamaState::Stopped),
                LlamaState::Error => prop_assert_eq!(next, LlamaState::Error),
            }
        }

        /// Feature: zoc-ai-agent-chat-overhaul, Property 7: The model supervisor
        /// holds exactly one state and one live process.
        ///
        /// Elapsing the deadline without a successful probe implies error;
        /// staying within it keeps starting. Exercises both the 120s default and
        /// an arbitrary per-model override by passing `deadline` as an argument.
        #[test]
        fn prop_pending_respects_deadline(
            deadline_secs in 1u64..=600,
            elapsed_secs in 0u64..=1200,
        ) {
            let deadline = Duration::from_secs(deadline_secs);
            let elapsed = Duration::from_secs(elapsed_secs);
            let next = next_state(LlamaState::Starting, ProbeOutcome::Pending, elapsed, deadline);
            if elapsed > deadline {
                prop_assert_eq!(next, LlamaState::Error);
            } else {
                prop_assert_eq!(next, LlamaState::Starting);
            }
        }

        /// Feature: zoc-ai-agent-chat-overhaul, Property 7: The model supervisor
        /// holds exactly one state and one live process.
        ///
        /// A child exit from either active state is an error, regardless of clock.
        #[test]
        fn prop_child_exit_from_active_is_error(
            deadline_secs in 1u64..=600,
            elapsed_secs in 0u64..=1200,
            code in any::<Option<i32>>(),
            active_ready in any::<bool>(),
        ) {
            let deadline = Duration::from_secs(deadline_secs);
            let elapsed = Duration::from_secs(elapsed_secs);
            let current = if active_ready { LlamaState::Ready } else { LlamaState::Starting };
            let next = next_state(current, ProbeOutcome::ChildExited { code }, elapsed, deadline);
            prop_assert_eq!(next, LlamaState::Error);
        }

        /// Feature: zoc-ai-agent-chat-overhaul, Property 7: The model supervisor
        /// holds exactly one state and one live process.
        ///
        /// The deadline-expiry message names the per-model setting that raises
        /// the deadline, the elapsed deadline, and the recommended large-model
        /// value — for any deadline, default or override.
        #[test]
        fn prop_deadline_message_names_setting(deadline_secs in 1u64..=100_000) {
            let msg = deadline_error_message(Duration::from_secs(deadline_secs));
            prop_assert!(msg.contains("readiness_deadline_secs"));
            prop_assert!(msg.contains(&deadline_secs.to_string()));
            prop_assert!(msg.contains(&RECOMMENDED_LARGE_MODEL_DEADLINE_SECS.to_string()));
        }

        /// Feature: zoc-ai-agent-chat-overhaul, Property 7: The model supervisor
        /// holds exactly one state and one live process.
        ///
        /// For any sequence of switches, stops, and probe outcomes, the reported
        /// state is always exactly one of the four and no two model processes are
        /// ever live at once, because every spawn is preceded by a completed stop.
        ///
        /// **Per supervisor, not per machine (ui-rebuild UR10.1, task 11.7).**
        /// `SupervisorModel` has one `live` counter and models one entry, so this
        /// is the guarantee for one resident model's own process — which is what
        /// the four-state machine can promise now that a [`LlamaPool`] holds one
        /// of these per model. "How many llama-servers can be alive at once" is a
        /// pool question, and it is `a_load_evicts_the_other_models_by_default`
        /// and `prop_resident_models_never_share_a_port` that answer it.
        #[test]
        fn prop_one_live_process(
            ops in prop::collection::vec(any_op(), 0..64),
            deadline_secs in 1u64..=600,
        ) {
            let deadline = Duration::from_secs(deadline_secs);
            let mut model = SupervisorModel::default();
            for op in ops {
                match op {
                    Op::Switch => model.switch(),
                    Op::Stop => model.stop(),
                    Op::Probe { outcome, elapsed_secs } => {
                        model.probe(outcome, Duration::from_secs(elapsed_secs), deadline);
                    }
                }
                // Exactly one live process at most, always.
                prop_assert!(model.live <= 1, "live process count exceeded one: {}", model.live);
                // The state is always one of the four (enumerated, hence total).
                prop_assert!(matches!(
                    model.state,
                    LlamaState::Stopped | LlamaState::Starting | LlamaState::Ready | LlamaState::Error
                ));
            }
        }
    }

    #[test]
    fn default_readiness_deadline_is_120s() {
        assert_eq!(DEFAULT_READINESS_DEADLINE, Duration::from_secs(120));
        assert_eq!(RECOMMENDED_LARGE_MODEL_DEADLINE_SECS, 300);
    }

    #[test]
    fn set_state_keeps_running_in_lockstep() {
        let mut s = LlamaServerStatus::default();
        assert_eq!(s.state, LlamaState::Stopped);
        assert!(!s.running);
        s.set_state(LlamaState::Starting);
        assert!(!s.running);
        s.set_state(LlamaState::Ready);
        assert!(s.running, "running must be true exactly in Ready");
        s.set_state(LlamaState::Error);
        assert!(!s.running);
    }

    #[test]
    fn clear_connection_retains_model_identity_for_error_status() {
        let port = 8080u16;
        let mut status = LlamaServerStatus::default();
        status.loaded_model_id = Some("local:qwen".into());
        status.loaded_model_path = Some("/models/qwen.gguf".into());
        status.host = Some(HOST.into());
        status.port = Some(port);
        status.base_url = Some(format!("http://{HOST}:{port}"));

        status.clear_connection();

        assert_eq!(status.loaded_model_id.as_deref(), Some("local:qwen"));
        assert_eq!(
            status.loaded_model_path.as_deref(),
            Some("/models/qwen.gguf")
        );
        assert!(status.host.is_none());
        assert!(status.port.is_none());
        assert!(status.base_url.is_none());
    }

    #[test]
    fn error_state_carries_message_and_nonempty_tail() {
        // R3.4: the error report carries the captured output tail and a message
        // naming the per-model deadline setting.
        let sup = LlamaServerSupervisor::default();
        sup.push_log_line("stderr: llama_model_load: loading model".into());
        sup.push_log_line("stderr: error: failed to allocate KV cache".into());
        let tail = sup.log_tail_snapshot();
        assert!(!tail.is_empty());
        assert_eq!(tail.len(), 2);
        assert!(tail.last().unwrap().contains("failed to allocate"));

        let msg = deadline_error_message(DEFAULT_READINESS_DEADLINE);
        assert!(msg.contains("readiness_deadline_secs"));
        assert!(msg.contains("120"));
        assert!(msg.contains("300"));
    }

    #[test]
    fn log_tail_is_bounded_and_keeps_newest() {
        let sup = LlamaServerSupervisor::default();
        for i in 0..(LOG_TAIL_CAP + 25) {
            sup.push_log_line(format!("line {i}"));
        }
        let tail = sup.log_tail_snapshot();
        assert_eq!(tail.len(), LOG_TAIL_CAP);
        // The oldest lines are evicted; the newest is retained.
        assert_eq!(tail.first().unwrap(), &format!("line {}", 25));
        assert_eq!(tail.last().unwrap(), &format!("line {}", LOG_TAIL_CAP + 24));
    }

    #[test]
    fn clear_log_lines_empties_the_tail() {
        let sup = LlamaServerSupervisor::default();
        sup.push_log_line("a".into());
        sup.push_log_line("b".into());
        assert_eq!(sup.log_tail_snapshot().len(), 2);
        sup.clear_log_lines();
        assert!(sup.log_tail_snapshot().is_empty());
    }

    // Task 7.5 — assert the `llama-server` argv against the exact spawn contract
    // ── Sidecar resolution (R11.2, R11.3, R11.5) ──────────────────────────
    //
    // Asserts the same seam `build_server_args_*` does — the value
    // `llamacpp_load` actually spawns from — without a live spawn. A bundling
    // regression (missing `externalBin` entry, wrong basename) shows up as
    // `Path` where `Bundled` is expected, which is exactly the silent fallback
    // R11.3 requires be visible rather than assumed.

    fn sidecar_filename() -> &'static str {
        if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        }
    }

    #[test]
    fn resolves_bundled_binary_beside_the_executable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bundled = dir.path().join(sidecar_filename());
        std::fs::write(&bundled, b"#!/bin/true\n").expect("write stub");

        let resolved = resolve_server_binary_in(Some(dir.path()));
        assert_eq!(resolved.source, ServerBinarySource::Bundled);
        assert_eq!(resolved.program, bundled);
    }

    #[test]
    fn falls_back_to_path_when_no_bundled_binary() {
        let dir = tempfile::tempdir().expect("tempdir");

        let resolved = resolve_server_binary_in(Some(dir.path()));
        assert_eq!(resolved.source, ServerBinarySource::Path);
        // A bare name, so `Command` performs the PATH lookup (R11.3).
        assert_eq!(resolved.program, PathBuf::from("llama-server"));
        assert!(resolved
            .program
            .parent()
            .is_none_or(|p| p.as_os_str().is_empty()));
    }

    #[test]
    fn a_directory_named_like_the_sidecar_is_not_mistaken_for_it() {
        // `is_file` rather than `exists`: a stray directory of that name would
        // otherwise resolve to an unspawnable program and mask the PATH fallback.
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir(dir.path().join(sidecar_filename())).expect("mkdir");

        assert_eq!(
            resolve_server_binary_in(Some(dir.path())).source,
            ServerBinarySource::Path
        );
    }

    #[test]
    fn unknown_exe_dir_falls_back_to_path() {
        assert_eq!(
            resolve_server_binary_in(None).source,
            ServerBinarySource::Path
        );
    }

    // without spawning a process. The pure `build_server_args` is the seam
    // `llamacpp_load` uses to build the command, so this is the real argv.
    #[test]
    fn build_server_args_minimal() {
        let args = build_server_args(&ServerArgs {
            model_path: "/models/m.gguf",
            n_gpu_layers: 33,
            host: "127.0.0.1",
            port: 8080,
            n_ctx: None,
            n_threads: None,
            n_batch: None,
            flash_attn: false,
            top_k: None,
        });
        assert_eq!(
            args,
            vec![
                "-m",
                "/models/m.gguf",
                "-ngl",
                "33",
                "--host",
                "127.0.0.1",
                "--port",
                "8080",
            ]
        );
    }

    #[test]
    fn build_server_args_full() {
        let args = build_server_args(&ServerArgs {
            model_path: "/models/big.gguf",
            n_gpu_layers: 99,
            host: "127.0.0.1",
            port: 9099,
            n_ctx: Some(8192),
            n_threads: Some(12),
            n_batch: Some(512),
            flash_attn: true,
            top_k: Some(40),
        });
        assert_eq!(
            args,
            vec![
                "-m",
                "/models/big.gguf",
                "-ngl",
                "99",
                "--host",
                "127.0.0.1",
                "--port",
                "9099",
                "--ctx-size",
                "8192",
                "--threads",
                "12",
                "--batch-size",
                "512",
                "--flash-attn",
                "--top-k",
                "40",
            ]
        );
    }

    #[test]
    fn build_server_args_flash_attn_omitted_when_false() {
        let args = build_server_args(&ServerArgs {
            model_path: "/m.gguf",
            n_gpu_layers: 0,
            host: "0.0.0.0",
            port: 8080,
            n_ctx: Some(4096),
            n_threads: None,
            n_batch: None,
            flash_attn: false,
            top_k: None,
        });
        assert!(!args.iter().any(|a| a == "--flash-attn"));
        assert!(args.windows(2).any(|w| w == ["--ctx-size", "4096"]));
    }

    // ── The pool: one supervisor per resident model (UR10.1, task 11.7) ─────
    //
    // `const PORT: u16 = 8080` is gone, so "two resident models never share a
    // port" is no longer true by construction — it is the thing these guard.
    // `plan_port` is the whole decision, which is why it is pure.

    fn taken(pairs: &[(&str, u16)]) -> Vec<(String, u16)> {
        pairs
            .iter()
            .map(|(id, port)| ((*id).to_string(), *port))
            .collect()
    }

    /// Put a model in the pool as if a load had reached `Ready` on `port`.
    fn seed(pool: &LlamaPool, model_id: &str, port: u16) -> Arc<LlamaServerSupervisor> {
        let sup = pool.admit(model_id);
        {
            let mut s = sup.status.lock();
            s.set_state(LlamaState::Ready);
            s.loaded_model_id = Some(model_id.to_string());
            s.loaded_model_path = Some(format!("/models/{model_id}.gguf"));
            s.host = Some(HOST.to_string());
            s.port = Some(port);
            s.base_url = Some(format!("http://{HOST}:{port}"));
        }
        sup
    }

    #[test]
    fn no_requested_port_is_allocated_dynamically() {
        assert_eq!(
            plan_port(None, &taken(&[("local:a", 8080)])),
            PortPlan::Dynamic {
                collided_with: None
            }
        );
    }

    #[test]
    fn port_zero_is_a_request_for_any_port_not_a_pin() {
        // Pinning 0 would spawn a server on an OS-chosen port we never learn,
        // so the reported `base_url` would point nowhere.
        assert_eq!(
            plan_port(Some(0), &[]),
            PortPlan::Dynamic {
                collided_with: None
            }
        );
    }

    #[test]
    fn a_free_pin_is_honoured_as_typed() {
        // Settings → Models writes a port for every registered model, so this is
        // the path a single-model user is on: the pin is theirs and it is free.
        assert_eq!(
            plan_port(Some(8080), &taken(&[("local:b", 9099)])),
            PortPlan::Pinned(8080)
        );
    }

    #[test]
    fn a_pin_a_resident_model_holds_is_reassigned_and_names_the_holder() {
        // Two models registered through the form both carry 8080. Refusing the
        // second would make a residency the user cannot have; the holder's name
        // is carried so the reassignment is explicable in the log.
        assert_eq!(
            plan_port(Some(8080), &taken(&[("local:a", 8080)])),
            PortPlan::Dynamic {
                collided_with: Some("local:a".to_string())
            }
        );
    }

    #[test]
    fn a_model_reloading_may_take_its_own_port_back() {
        let pool = LlamaPool::default();
        seed(&pool, "local:a", 8080);
        seed(&pool, "local:b", 8081);

        // `taken_ports` excludes the model being loaded, so a reload of `a` sees
        // only `b`'s port and keeps its own pin — otherwise every reload would
        // walk the model onto a new port for no reason.
        assert_eq!(pool.taken_ports("local:a"), taken(&[("local:b", 8081)]));
        assert_eq!(
            plan_port(Some(8080), &pool.taken_ports("local:a")),
            PortPlan::Pinned(8080)
        );
    }

    #[test]
    fn a_starting_model_already_holds_its_port() {
        // The port is recorded at `Starting`, not at `Ready`: a load that is
        // still waiting on /health must not have its port chosen by the next one.
        let pool = LlamaPool::default();
        let sup = pool.admit("local:slow");
        {
            let mut s = sup.status.lock();
            s.set_state(LlamaState::Starting);
            s.port = Some(8080);
        }
        assert_eq!(
            pool.taken_ports("local:other"),
            taken(&[("local:slow", 8080)])
        );
    }

    #[test]
    fn a_failed_load_holds_no_port() {
        // `clear_connection` drops the port on the way into `Error`, so a model
        // that never started does not reserve a port for the next one.
        let pool = LlamaPool::default();
        let sup = seed(&pool, "local:a", 8080);
        {
            let mut s = sup.status.lock();
            s.clear_connection();
            s.set_state(LlamaState::Error);
        }
        assert!(pool.taken_ports("local:b").is_empty());
    }

    #[test]
    fn allocate_port_never_hands_out_a_bound_port() {
        let first = allocate_port(HOST).expect("allocate");
        let held = std::net::TcpListener::bind((HOST, first)).expect("bind the allocated port");
        // The OS will not assign a port it has already given out, which is the
        // property the whole dynamic scheme rests on.
        let second = allocate_port(HOST).expect("allocate again");
        assert_ne!(second, first);
        drop(held);
    }

    #[test]
    fn each_resident_model_gets_its_own_supervisor() {
        let pool = LlamaPool::default();
        let a = pool.admit("local:a");
        let b = pool.admit("local:b");
        let a_again = pool.admit("local:a");

        assert!(
            !Arc::ptr_eq(&a, &b),
            "two models must not share one supervisor, or they share its state machine"
        );
        assert!(
            Arc::ptr_eq(&a, &a_again),
            "re-loading a model must reuse its entry, so its load lock still serialises the two loads"
        );
        // Loading a model makes it the current one: `a` was re-admitted last.
        assert_eq!(pool.resident_ids(), vec!["local:b", "local:a"]);
    }

    #[test]
    fn the_primary_is_the_model_loaded_last() {
        let pool = LlamaPool::default();
        assert_eq!(pool.snapshot().state, LlamaState::Stopped);
        assert!(pool.snapshot().loaded_model_id.is_none());

        seed(&pool, "local:a", 8080);
        seed(&pool, "local:b", 8081);
        // What `llamacpp_status` answers, and what keeps a renderer that knows
        // about one local model correct while two are resident.
        assert_eq!(pool.snapshot().loaded_model_id.as_deref(), Some("local:b"));
        assert_eq!(pool.snapshot().port, Some(8081));
    }

    #[tokio::test]
    async fn a_load_evicts_the_other_models_by_default() {
        // UR10.6: one model in, the previous one out, one process.
        let pool = LlamaPool::default();
        let a = seed(&pool, "local:a", 8080);
        seed(&pool, "local:b", 8081);

        let evicted = pool.evict_others("local:b").await;

        assert_eq!(evicted, vec!["local:a"]);
        assert_eq!(pool.resident_ids(), vec!["local:b"]);
        // The evicted model is stopped, not merely forgotten: a forgotten entry
        // would leave a llama-server holding VRAM with nothing supervising it.
        assert_eq!(a.snapshot().state, LlamaState::Stopped);
        assert!(a.snapshot().port.is_none());
    }

    #[tokio::test]
    async fn unload_without_a_model_id_stops_every_resident_model() {
        // What the renderer sends when the user switches the local server off.
        let pool = LlamaPool::default();
        seed(&pool, "local:a", 8080);
        seed(&pool, "local:b", 8081);

        let unloaded = pool.unload(None).await;

        assert_eq!(unloaded, vec!["local:a", "local:b"]);
        assert!(pool.resident_ids().is_empty());
        assert_eq!(pool.snapshot().state, LlamaState::Stopped);
    }

    #[tokio::test]
    async fn unloading_one_model_leaves_the_other_running_and_primary() {
        let pool = LlamaPool::default();
        seed(&pool, "local:a", 8080);
        seed(&pool, "local:b", 8081);

        let unloaded = pool.unload(Some("local:b")).await;

        assert_eq!(unloaded, vec!["local:b"]);
        assert_eq!(pool.resident_ids(), vec!["local:a"]);
        // The status the unload reports is the surviving model, not `stopped` —
        // reporting `stopped` while a server is still serving would strand it.
        assert_eq!(pool.snapshot().loaded_model_id.as_deref(), Some("local:a"));
        assert_eq!(pool.snapshot().state, LlamaState::Ready);
    }

    #[tokio::test]
    async fn unloading_a_model_that_is_not_resident_changes_nothing() {
        let pool = LlamaPool::default();
        seed(&pool, "local:a", 8080);

        assert!(pool.unload(Some("local:ghost")).await.is_empty());
        assert_eq!(pool.resident_ids(), vec!["local:a"]);
    }

    #[test]
    fn resident_footprints_measure_the_loaded_weights() {
        // The numbers UR10.5's refusal is decided from. A file that cannot be
        // measured counts as zero rather than making the residency look unaffordable.
        let dir = tempfile::tempdir().expect("tempdir");
        let weights = dir.path().join("a.gguf");
        std::fs::write(&weights, vec![0u8; 4096]).expect("write weights");

        let pool = LlamaPool::default();
        let a = seed(&pool, "local:a", 8080);
        a.status.lock().loaded_model_path = Some(weights.display().to_string());
        // `seed` points b at a path that does not exist.
        seed(&pool, "local:b", 8081);

        assert_eq!(
            pool.resident_footprints("local:c"),
            vec![("local:a".to_string(), 4096), ("local:b".to_string(), 0)]
        );
        // A model is never weighed against itself: re-loading a resident model
        // replaces its process rather than adding one.
        assert_eq!(
            pool.resident_footprints("local:a"),
            vec![("local:b".to_string(), 0)]
        );
    }

    /// A deterministic stand-in for [`allocate_port`]: the OS never hands out a
    /// port that is already in use, so neither does this.
    fn fake_allocate(held: &[(String, u16)]) -> u16 {
        (20_000u16..=30_000)
            .find(|p| !held.iter().any(|(_, taken)| taken == p))
            .expect("a free port in the fake range")
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        /// Feature: zoc-studio-ui-rebuild, task 11.7 (UR10.1): resident models
        /// never share a port.
        ///
        /// The requested ports deliberately come from a three-port range, so
        /// collisions are the common case rather than the exception — which is
        /// the real situation, because Settings → Models writes a port for every
        /// registered model and defaults it to 8080 for all of them.
        #[test]
        fn prop_resident_models_never_share_a_port(
            requests in prop::collection::vec(
                prop_oneof![
                    Just(None),
                    Just(Some(0u16)),
                    (8080u16..=8082).prop_map(Some),
                ],
                1..12,
            ),
        ) {
            let mut resident: Vec<(String, u16)> = Vec::new();
            for (i, requested) in requests.into_iter().enumerate() {
                let port = match plan_port(requested, &resident) {
                    PortPlan::Pinned(pinned) => pinned,
                    PortPlan::Dynamic { .. } => fake_allocate(&resident),
                };
                resident.push((format!("local:model-{i}"), port));
            }

            let mut ports: Vec<u16> = resident.iter().map(|(_, port)| *port).collect();
            let residents = ports.len();
            ports.sort_unstable();
            ports.dedup();
            prop_assert_eq!(
                ports.len(),
                residents,
                "two resident models were given the same port: {:?}",
                resident
            );
        }

        /// Feature: zoc-studio-ui-rebuild, task 11.7 (UR10.1): a pin nobody holds
        /// is honoured exactly as typed, so the single-model case keeps the port
        /// the user chose rather than drifting to an OS-assigned one.
        #[test]
        fn prop_a_free_pin_is_never_reassigned(
            pin in 1u16..=65_535,
            others in prop::collection::vec(1u16..=65_535, 0..8),
        ) {
            let held: Vec<(String, u16)> = others
                .into_iter()
                .filter(|port| *port != pin)
                .enumerate()
                .map(|(i, port)| (format!("local:other-{i}"), port))
                .collect();
            prop_assert_eq!(plan_port(Some(pin), &held), PortPlan::Pinned(pin));
        }
    }
}
