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

use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::sleep;

use crate::hardware_fit::{
    model_demand, plan_residency, FitInputs, MemoryDemand, ResidencyPlan, ResidentModel,
};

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
const INFERENCE_PROBE_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_INFERENCE_PROBE_BYTES: usize = 64 * 1024;
/// Trailing captured stdout/stderr lines retained for the error report (R3.4).
/// Enough to show a couple of load attempts' worth of llama.cpp diagnostics
/// without letting the buffer grow unbounded for the lifetime of the process.
const LOG_TAIL_CAP: usize = 100;

/// The `externalBin` basename Tauri ships `llama-server` under (R11.1). Tauri
/// strips the `-<target-triple>` suffix when bundling, so the installed name is
/// the bare one — same convention `bundled_hotpath_path` relies on in
/// `sidecar.rs`.
const SIDECAR_BASENAME: &str = "llama-server";

/// Which of the resolution paths produced the program we spawn (R11.3).
///
/// Carried as a value rather than only logged so the seam is assertable without
/// a live spawn (R11.5): the decision is a pure function of "does this file
/// exist", and that is the thing a bundling regression would break.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerBinarySource {
    /// A build the user downloaded through the engine registry and selected. First, because a
    /// selection the app made a UI for must outrank the bundle — that is the whole point of choosing.
    Installed,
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
///
/// The engine registry added a third candidate in front of these two; see
/// [`resolve_server_binary_with`], which this is the no-selection case of.
#[cfg(test)]
pub fn resolve_server_binary_in(exe_dir: Option<&Path>) -> ResolvedServerBinary {
    resolve_server_binary_with(None, exe_dir)
}

/// The same decision, with the engine registry's selection in front of it.
///
/// Three candidates, checked in order, and each one only wins by existing:
///
/// 1. the `llama-server` inside the **selected installed build**, if one is selected and its file is
///    still there — a selection whose directory was deleted must fall through rather than fail to
///    spawn a path that is gone;
/// 2. the bundled `externalBin` beside the executable;
/// 3. `llama-server` on `PATH`, for dev builds.
///
/// Pure, and that is deliberate: "which engine will load next" is the question the Runtime page asks
/// and a bundling or install regression breaks, so it is decidable in a test with two temp directories
/// and no spawn.
pub fn resolve_server_binary_with(
    installed: Option<&Path>,
    exe_dir: Option<&Path>,
) -> ResolvedServerBinary {
    let name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        SIDECAR_BASENAME
    };
    if let Some(candidate) = installed {
        if candidate.is_file() {
            return ResolvedServerBinary {
                program: candidate.to_path_buf(),
                source: ServerBinarySource::Installed,
            };
        }
    }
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

/// Resolve the selected installed engine, else the bundled sidecar beside the running executable,
/// else `PATH`.
///
/// Also read by `preflight.rs` through [`resolve_server_binary_public`]: "which engine would spawn" is
/// the first question a preflight has to answer, and answering it a second way there would be a second
/// resolution order to keep in sync with this one.
fn resolve_server_binary() -> ResolvedServerBinary {
    let exe = std::env::current_exe().ok();
    let dir = exe.as_deref().and_then(Path::parent);
    let selected = crate::engine_install::selected_engine();
    let installed = selected
        .as_ref()
        .map(|engine| PathBuf::from(&engine.server_path));
    resolve_server_binary_with(installed.as_deref(), dir)
}

/// The same resolution, for the preflight report (P3 item 18).
///
/// A named wrapper rather than making [`resolve_server_binary`] public, so the entry point every other
/// caller in this module uses stays private and there is one obvious place to look when the two
/// disagree — they cannot, because there is only one body.
pub fn resolve_server_binary_public() -> ResolvedServerBinary {
    resolve_server_binary()
}

/// Let an installed build find the shared objects it was unpacked beside.
///
/// A build under `~/.zoc-studio/engines` brings its own `libllama` / `libggml-*`, in a directory the
/// loader has never heard of — a missing `libggml-vulkan.so` is a spawn that dies with a linker error
/// instead of loading a model. The bundled sidecar needs nothing here: Tauri stages its libraries
/// beside the executable, which is already on the loader's path.
///
/// Shared by the load and by [`llamacpp_devices`] because the failure is identical for both, and a
/// device probe that could not link would report "no GPU" for an engine that offloads fine.
fn apply_engine_library_path(cmd: &mut Command, resolved: &ResolvedServerBinary) {
    if resolved.source != ServerBinarySource::Installed {
        return;
    }
    let Some(dir) = resolved.program.parent() else {
        return;
    };
    let key = if cfg!(target_os = "macos") {
        "DYLD_LIBRARY_PATH"
    } else if cfg!(windows) {
        "PATH"
    } else {
        "LD_LIBRARY_PATH"
    };
    // Prepended, not replaced: on Windows this variable is how the child finds every other DLL it
    // needs, so overwriting it would break the spawn it is meant to fix.
    let value = match std::env::var_os(key) {
        Some(existing) => {
            let mut paths = vec![dir.to_path_buf()];
            paths.extend(std::env::split_paths(&existing));
            std::env::join_paths(paths).ok()
        }
        None => Some(dir.as_os_str().to_os_string()),
    };
    if let Some(value) = value {
        cmd.env(key, value);
    }
}

/// One accelerator the engine itself enumerated.
///
/// Read from `llama-server --list-devices` rather than from `hardware-probe`, and the difference is
/// the whole point: the probe reads DRM sysfs, so it reports two amdgpu cards on a machine whose
/// CPU-only build can offload to neither, and it cannot produce the `Vulkan1`/`ROCm0` token
/// `--device` takes. The engine's own list is both the capability answer and the vocabulary.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct EngineDevice {
    /// The token `--device` accepts — `Vulkan0`, `ROCm1`, `CUDA0`.
    pub name: String,
    /// The card's marketing name, which is the only place it exists (DRM sysfs has no such node).
    pub description: String,
    pub total_mib: Option<u64>,
    pub free_mib: Option<u64>,
}

/// Parse `common_print_available_devices`' output.
///
/// The shape, from `vendor/llama.cpp/common/arg.cpp`:
///
/// ```text
/// Available devices:
///   Vulkan0: AMD Radeon Graphics (512 MiB, 480 MiB free)
///   Vulkan1: AMD Radeon RX 7800 XT (12288 MiB, 12000 MiB free)
/// ```
///
/// and `  (none)` for a build with no GPU backend, which is what the bundled CPU-only sidecar prints
/// on every platform but macOS. Pure, because this is a text contract with a vendored C++ printf that
/// has changed before, and the thing that would break is a Settings page silently listing no cards.
///
/// The memory pair is read from the **last** parenthesised group: a description may contain its own
/// brackets (`NVIDIA GeForce RTX 4070 (compute 8.9)`), and taking the first would parse the wrong one.
pub fn parse_devices(stdout: &str) -> Vec<EngineDevice> {
    stdout
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            // Everything that is not an indented `name: description` row — the header, `(none)`, and
            // any backend chatter that reached stdout.
            if line.is_empty() || line == "(none)" || line.ends_with(':') {
                return None;
            }
            let (name, rest) = line.split_once(": ")?;
            let name = name.trim();
            if name.is_empty() || name.contains(' ') {
                return None;
            }
            let rest = rest.trim();
            let (description, total_mib, free_mib) = match rest.strip_suffix(')').and_then(|body| {
                let at = body.rfind('(')?;
                Some((body[..at].trim().to_string(), &body[at + 1..]))
            }) {
                Some((description, memory)) => {
                    let mut halves = memory.split(',');
                    let total = halves.next().and_then(parse_mib);
                    let free = halves.next().and_then(parse_mib);
                    (description, total, free)
                }
                // A row upstream printed without the memory suffix still names a device we can offload
                // to; dropping it would hide a usable card over a missing byte count.
                None => (rest.to_string(), None, None),
            };
            Some(EngineDevice {
                name: name.to_string(),
                description,
                total_mib,
                free_mib,
            })
        })
        .collect()
}

fn selected_engine_devices(found: &[EngineDevice], selection: Option<&str>) -> Vec<EngineDevice> {
    found
        .iter()
        .filter(|d| {
            selection.map_or(true, |names| {
                names.split(',').any(|name| name.trim() == d.name)
            })
        })
        .cloned()
        .collect()
}

struct AdmissionOptions<'a> {
    selection: Option<&'a str>,
    ngl: u32,
    context: Option<u32>,
    kv_offload: bool,
    cpu_moe: u32,
    cache: Option<&'a str>,
}

fn admission_fit(
    layout: &crate::gguf::ModelLayout,
    profile: &hardware_probe::HardwareProfile,
    found: Option<&[EngineDevice]>,
    options: AdmissionOptions<'_>,
) -> (FitInputs, LoadedMemory, Vec<EngineDevice>) {
    let AdmissionOptions {
        selection,
        ngl,
        context,
        kv_offload,
        cpu_moe,
        cache,
    } = options;
    let selected = found
        .map(|d| selected_engine_devices(d, selection))
        .unwrap_or_default();
    let effective_ngl = if ngl == 0 || found.is_some_and(|d| d.is_empty()) {
        0
    } else {
        ngl
    };
    let mut demand = model_demand(layout, effective_ngl, context, kv_offload, cpu_moe, cache);
    let free = selected
        .iter()
        .map(|d| d.free_mib)
        .collect::<Option<Vec<_>>>();
    let total = selected
        .iter()
        .map(|d| d.total_mib)
        .collect::<Option<Vec<_>>>();
    let measurable = !selected.is_empty();
    let available = measurable && free.is_some();
    let vram_gb = if effective_ngl == 0 {
        None
    } else if measurable {
        free.as_ref()
            .or(total.as_ref())
            .map(|v| v.iter().map(|n| *n as f64 / 1024.0).sum())
    } else {
        None
    };
    demand.uncertain |= effective_ngl > 0 && (!available || selected.len() > 1);
    // llama.cpp's default layer split is proportional to free device memory.
    // Store the estimate with its own device identities for later admission.
    let shares = free.as_ref().or(total.as_ref());
    let sum: f64 = shares.map_or(0.0, |s| s.iter().map(|n| *n as f64).sum());
    let allocations = selected
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let share = if sum > 0.0 {
                shares.expect("positive sum")[i] as f64 / sum
            } else {
                1.0 / selected.len() as f64
            };
            (d.name.clone(), demand.vram_gb * share)
        })
        .collect();
    let inputs = FitInputs {
        model_size_bytes: layout.size_bytes,
        total_memory_gb: profile.system_memory_gb,
        available_memory_gb: profile.available_memory_gb,
        vram_gb,
        n_gpu_layers: effective_ngl,
        block_count: layout.metadata.block_count,
        demand: Some(demand),
        vram_is_available: available,
    };
    (
        inputs,
        LoadedMemory {
            demand,
            allocations,
        },
        selected,
    )
}

/// `"12288 MiB"` / `" 12000 MiB free"` → `12288` / `12000`.
fn parse_mib(field: &str) -> Option<u64> {
    field.split_whitespace().next()?.parse().ok()
}

/// A device this small a fraction of the biggest one is not a card anybody chose to infer on.
///
/// A quarter, because the two shapes this has to separate are far apart: an integrated GPU's carve-out
/// is 512 MiB beside a 12 GiB discrete card (4%), and a genuine two-card rig pairs cards within a
/// factor of two or three. Named rather than inlined so a machine that needs a different line has one
/// number to move.
const DEVICE_MIN_SHARE: f64 = 0.25;

/// The `--device` list to use when the model names none — every card that can hold a real share of the
/// weights, and nothing else.
///
/// This is the fix for the load that silently fails on any machine with an integrated GPU beside a
/// discrete one. llama.cpp's own default is *every* device it enumerates, and it enumerates them in PCI
/// order, so `Vulkan0` on this machine is a 512 MiB Raphael iGPU and `Vulkan1` is a 12 GiB RX 7800 XT.
/// `-ngl 99` with no list splits the weights across both, the iGPU's share does not fit, and the user
/// sees a load that fails or crawls with nothing in the log naming the small card as the cause.
///
/// Returns `None` when there is nothing to narrow — no devices, one device, or every device within
/// [`DEVICE_MIN_SHARE`] of the largest — because `None` means "llama.cpp's default", and passing a list
/// identical to the default is noise in the argv a user has to read.
///
/// A device whose memory upstream did not print is **kept**: it cannot be judged, and dropping a card
/// over a missing byte count is the opposite of this function's purpose.
pub fn default_devices(devices: &[EngineDevice]) -> Option<String> {
    let largest = devices.iter().filter_map(|d| d.total_mib).max()?;
    if largest == 0 {
        return None;
    }
    let floor = (largest as f64 * DEVICE_MIN_SHARE) as u64;
    let kept: Vec<&str> = devices
        .iter()
        // Phrased as "not known to be too small" rather than `is_none_or`, which is stable only since
        // 1.82 and this workspace's MSRV is 1.77.2. Same meaning: a card with no reading is kept.
        .filter(|d| !matches!(d.total_mib, Some(mib) if mib < floor))
        .map(|d| d.name.as_str())
        .collect();
    if kept.len() == devices.len() || kept.is_empty() {
        return None;
    }
    Some(kept.join(","))
}

/// How long the device probe may take before it is reported as unanswerable.
///
/// `--list-devices` calls `ggml_backend_load_all`, which dlopens every backend and initialises the
/// driver — seconds on a cold Vulkan/ROCm stack, and indefinite on a broken one. A Settings page that
/// hangs is worse than one that says the probe timed out.
const DEVICE_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// The accelerators the engine that would load next can actually offload to.
///
/// Asks the resolved binary, so the answer changes when a build is selected in Settings → Runtime —
/// which is the point: the bundled CPU-only sidecar answers with an empty list on a machine with two
/// working cards, and that empty list is what tells a user the install is the missing step rather
/// than the hardware.
#[tauri::command]
pub async fn llamacpp_devices() -> Result<Vec<EngineDevice>, String> {
    probe_engine_devices().await
}

/// Ask the resolved binary what it can offload to. One process spawn, bounded by
/// [`DEVICE_PROBE_TIMEOUT`].
async fn probe_engine_devices() -> Result<Vec<EngineDevice>, String> {
    let resolved = resolve_server_binary();
    let mut cmd = build_server_command(&resolved, &["--list-devices".to_string()]);
    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(DEVICE_PROBE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| {
            format!(
                "{} --list-devices did not answer within {}s",
                resolved.program.display(),
                DEVICE_PROBE_TIMEOUT.as_secs()
            )
        })?
        .map_err(|e| {
            format!(
                "could not run {} --list-devices: {e}",
                resolved.program.display()
            )
        })?;
    if !output.status.success() {
        return Err(format!(
            "{} could not enumerate accelerator devices ({})",
            resolved.program.display(),
            output.status
        ));
    }
    Ok(parse_devices(&String::from_utf8_lossy(&output.stdout)))
}

/// One-entry cache of the device list, keyed by the binary that produced it.
///
/// The load path asks for this list on **every** load, and the probe is not cheap: `--list-devices`
/// calls `ggml_backend_load_all`, which dlopens every backend and initialises the driver — seconds on
/// a cold Vulkan or ROCm stack. Paying that before each load is a regression the narrowing introduced,
/// and it is avoidable: the answer is a property of the binary, and the binary's *path* changes
/// whenever a different build is selected or installed (`resolve_server_binary`). So keying on the
/// path is the invalidation — no explicit cache-clear to forget to call.
///
/// ponytail: a card appearing or disappearing under a binary that did not change is not noticed until
/// the app restarts. That is GPU hotplug on a desktop, which is not a mid-session event; the Hardware
/// page's own probe stays uncached so a user who wants a fresh reading has one. Upgrade path if eGPU
/// docking matters: add a TTL beside the path key.
static DEVICE_CACHE: Mutex<Option<(std::path::PathBuf, Vec<EngineDevice>)>> = Mutex::new(None);

/// The device list for a load, from the cache when the resolved binary is the one that filled it.
///
/// The lock is never held across the probe: it is taken to read, dropped, and re-taken to store. Two
/// concurrent loads on a cold cache may both probe, which costs a duplicate spawn and no correctness —
/// holding a `parking_lot` mutex across an `await` would be the worse trade.
async fn engine_devices_for_load() -> Result<Vec<EngineDevice>, String> {
    let program = resolve_server_binary().program;
    if let Some((cached_for, devices)) = DEVICE_CACHE.lock().as_ref() {
        if *cached_for == program {
            return Ok(devices.clone());
        }
    }
    let devices = probe_engine_devices().await?;
    *DEVICE_CACHE.lock() = Some((program, devices.clone()));
    Ok(devices)
}

/// The `--device` list a stored selection should become, given what the engine actually enumerates.
///
/// Two jobs, and the second is a bug fix. Narrowing an *unset* selection to the cards that can hold a
/// share of the weights is [`default_devices`]. Reconciling a *set* one is this:
///
/// A stored list holds engine-specific names — `ROCm0`, `Vulkan1`, `CUDA0`. Swap the selected build
/// from ROCm to Vulkan and every name in it becomes one no device answers to; the list reached
/// `--device` unchanged and `llama-server` refused the load with its own "invalid device", which named
/// a card the user had never chosen and gave no hint that the engine swap was the cause. The stored
/// list is a *preference*, not a fact about the current engine, so it is filtered through the
/// enumeration and falls back to the default when nothing survives.
///
/// Order is the engine's, not the stored list's, for the reason `devices_after_toggle` gives: the flag
/// is positional to nothing but it is read by a human on the Runtime page.
fn reconcile_devices(stored: Option<&str>, engine: &[EngineDevice]) -> Option<String> {
    let Some(stored) = stored.map(str::trim).filter(|list| !list.is_empty()) else {
        return default_devices(engine);
    };
    let chosen: Vec<&str> = stored
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    let kept: Vec<&str> = engine
        .iter()
        .map(|device| device.name.as_str())
        .filter(|name| chosen.contains(name))
        .collect();
    if kept.is_empty() {
        // Every stored name is stale — or the engine enumerated nothing at all, in which case the
        // default is `None` too and llama.cpp decides, exactly as it did before any of this existed.
        return default_devices(engine);
    }
    Some(kept.join(","))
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
    /// One authoritative API identity, also published as `loaded_model_id`.
    model_id: &'a str,
    n_gpu_layers: u32,
    host: &'a str,
    port: u16,
    n_ctx: Option<u32>,
    n_threads: Option<u32>,
    n_batch: Option<u32>,
    flash_attn: bool,
    top_k: Option<u32>,
    /// Which accelerators to offload to — a comma-separated list of the names
    /// `--list-devices` prints (`Vulkan1`, `ROCm0`). `None` is llama.cpp's own
    /// default, which is *every* device it finds.
    ///
    /// That default is the bug this exists for. A laptop or desktop with an
    /// integrated GPU beside a discrete one exposes two devices, and the small
    /// one is usually first: a 512 MB Raphael iGPU next to a 12 GB RX 7800 XT.
    /// With no list, `-ngl 99` splits layers across both and the load either
    /// fails on the iGPU's VRAM or crawls. Naming the card is the only way to
    /// say "use the one I bought for this".
    devices: Option<&'a str>,
    /// Keep the KV cache in video memory. `true` is llama.cpp's own default, so the flag is only
    /// emitted to turn it **off** (`--no-kv-offload`).
    ///
    /// Worth a knob because it is the one lever that trades speed for VRAM without touching the
    /// weights: a model that fits the card but whose context does not can run with the layers offloaded
    /// and the KV in system RAM. Settings → Hardware drew this switch for a release with a tooltip
    /// saying the supervisor took no such flag — `common/arg.cpp` has had `-nkvo` all along.
    kv_offload: bool,
    /// Keep the Mixture-of-Experts weights of the first N layers in system RAM (`--n-cpu-moe N`).
    /// `0` emits nothing, which is llama.cpp's default of every expert on the accelerator.
    ///
    /// The lever a MoE model has and a dense model does not. Upstream implements it through
    /// `tensor_buft_overrides` — the same `-ot` mechanism that moves *weights* without touching layer
    /// assignment, so the KV cache stays on the card. That direction matters: spilling whole layers
    /// with `-ngl` drags each layer's cache to host RAM with it, which upstream measured at 3.24 t/s
    /// against 71.63 t/s for spilling weights alone.
    ///
    /// Expressed as a layer count rather than an all-or-nothing switch because `--n-cpu-moe
    /// <block_count>` *is* `--cpu-moe`, and the block count is now a fact the GGUF reader supplies
    /// (`crate::gguf`). One number, no sentinel, and the slider's maximum is the model's own depth.
    n_cpu_moe: u32,
    /// KV cache element type, for both K and V (`--cache-type-k` / `--cache-type-v`).
    ///
    /// `None` leaves llama.cpp's `f16`. `q8_0` halves the cache for a quality cost most users cannot
    /// measure, which on a 12 GB card is the difference between an 8k and a 16k context — and context
    /// is what an agent runs out of first.
    ///
    /// One setting for both halves rather than two: they are quantised together in every case anyone
    /// has a reason for, and a UI offering K and V separately is an expert knob that would mostly
    /// produce mismatched pairs.
    kv_cache_type: Option<&'a str>,
    /// Render the chat template with llama.cpp's jinja engine (`--jinja`).
    ///
    /// Default **on** here, against llama.cpp's own default of off, and that is deliberate: without it
    /// the server uses a built-in approximation of the model's template, and a tool-calling model whose
    /// template encodes its tool grammar emits malformed calls. Every modern GGUF ships
    /// `tokenizer.chat_template`; using it is what makes the agent loop trustworthy.
    jinja: bool,
}

/// KV cache types `llama-server` accepts, from `common/arg.cpp`'s `kv_cache_types`.
///
/// An allowlist, not a passthrough: this value arrives from the renderer and is interpolated into an
/// argv, so the Rust boundary decides what is legal rather than trusting the caller. An unknown type
/// is dropped and the default stands — a load that silently used `f16` is better than one that failed
/// on a typo, and the Hardware page only offers members of this set anyway.
const KV_CACHE_TYPES: &[&str] = &[
    "f32", "f16", "bf16", "q8_0", "q4_0", "q4_1", "iq4_nl", "q5_0", "q5_1",
];

/// Is `value` a KV cache type llama.cpp knows? Case-folded, because a user editing `desktop.json` by
/// hand will write `Q8_0`.
fn kv_cache_type_ok(value: &str) -> bool {
    let lowered = value.trim().to_ascii_lowercase();
    KV_CACHE_TYPES.contains(&lowered.as_str())
}

/// Server slots to ask `llama-server` for.
///
/// One, explicitly, because upstream's default is `-1` = "auto" and auto means **four** slots with
/// `kv_unified = true` (`tools/server/server.cpp`). That is the right default for a shared endpoint and
/// the wrong one for a desktop app with a single conversation, and it is not free:
///
/// * three slots' worth of state nothing will ever use, and a compute graph reserved for four
///   concurrent sequences rather than one;
/// * `kv_unified` makes the batch allocator size its sequence bookkeeping for `LLAMA_MAX_SEQ` — **256**
///   sequences (`llama-context.cpp`, `src/llama-cparams.h`) — instead of the one this app decodes.
///
/// The usable context is unchanged: `n_ctx_seq` is `n_ctx / n_seq_max`, which at one slot is the whole
/// `--ctx-size`. Same window, one sequence's worth of overhead.
const SERVER_SLOTS: u32 = 1;

/// llama.cpp splits aliases on commas and trims them. Refuse identities that
/// would change on that boundary before any resident model is touched.
fn validate_model_id(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.encode_utf16().count() > 256
        || value.trim() != value
        || value.contains(',')
        || value.chars().any(char::is_control)
    {
        return Err(
            "Model ID must be one nonempty API alias of at most 256 characters, without surrounding whitespace, commas or control characters."
                .to_string(),
        );
    }
    Ok(())
}

/// Build the `llama-server` argument vector. Pure so the exact argv is asserted
/// in tests without spawning a process (task 7.5).
fn build_server_args(cfg: &ServerArgs) -> Vec<String> {
    let mut args = vec![
        "-m".to_string(),
        cfg.model_path.to_string(),
        "--alias".to_string(),
        cfg.model_id.to_string(),
        "-ngl".to_string(),
        cfg.n_gpu_layers.to_string(),
        "--parallel".to_string(),
        SERVER_SLOTS.to_string(),
    ];
    // `-ngl 0` prevents layer offload but still lets llama.cpp initialise a GPU.
    // CPU-only means no accelerator allocation at all, which upstream exposes as
    // `--device none`.
    if cfg.n_gpu_layers == 0 {
        args.extend(["--device".to_string(), "none".to_string()]);
    } else if let Some(devices) = cfg.devices.map(str::trim).filter(|list| !list.is_empty()) {
        // Only when offloading: `--device none` and `--device Vulkan1` are the same
        // flag, so emitting both would let the last one win silently.
        args.extend(["--device".to_string(), devices.to_string()]);
    }
    args.extend([
        "--host".to_string(),
        cfg.host.to_string(),
        "--port".to_string(),
        cfg.port.to_string(),
    ]);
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
    // `--flash-attn` takes a VALUE in this llama.cpp: `[on|off|auto]`, declared with a non-null
    // `value_hint`, which makes `common_params_parse` do `check_arg(i); val = argv[++i]`
    // unconditionally (`common/arg.cpp`). A bare `--flash-attn` therefore eats whatever follows it —
    // this argv put `--no-kv-offload`, `--n-cpu-moe` or `--cache-type-k` next — and `llama-server`
    // exits with `unknown value for --flash-attn: '--no-kv-offload'`. Last argument instead? `check_arg`
    // throws. Either way the load failed before it started, so flash attention was unreachable in
    // practice: every model with it enabled could not launch.
    //
    // `auto` rather than `off` for the disabled case, because `auto` is what the value is *for* — the
    // engine enables it where the backend supports it and declines where it does not, which is the
    // decision a supervisor should not be second-guessing per GPU. Turning the setting off asks for
    // llama.cpp's own judgement, not for the feature to be forbidden.
    args.extend([
        "--flash-attn".to_string(),
        if cfg.flash_attn { "on" } else { "auto" }.to_string(),
    ]);
    // Only the negation: KV offload is on by default upstream, so emitting `--kv-offload` for the
    // common case would be argv noise a user has to read past on the Runtime page.
    if !cfg.kv_offload {
        args.push("--no-kv-offload".to_string());
    }
    // Experts to system RAM. Placed after `-ngl` deliberately: this is a *tensor* override and the
    // layer count still governs how many blocks the card holds, so both are in play at once.
    if cfg.n_cpu_moe > 0 {
        args.extend(["--n-cpu-moe".to_string(), cfg.n_cpu_moe.to_string()]);
    }
    // Both halves of the cache, or neither: see `ServerArgs::kv_cache_type`. An unrecognised value is
    // dropped rather than passed through — `f16` is the honest fallback.
    if let Some(kind) = cfg
        .kv_cache_type
        .map(str::trim)
        .filter(|value| kv_cache_type_ok(value))
    {
        let lowered = kind.to_ascii_lowercase();
        args.extend(["--cache-type-k".to_string(), lowered.clone()]);
        args.extend(["--cache-type-v".to_string(), lowered]);
    }
    // On by default, unlike upstream: the model's own template is what makes tool calls parse.
    if cfg.jinja {
        args.push("--jinja".to_string());
    }
    if let Some(k) = cfg.top_k {
        args.push("--top-k".to_string());
        args.push(k.to_string());
    }
    args
}

/// Desktop owns argument defaults and source selection for the managed engine.
fn build_server_command(resolved: &ResolvedServerBinary, args: &[String]) -> Command {
    let mut command = Command::new(&resolved.program);
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("LLAMA_ARG_") {
            command.env_remove(key);
        }
    }
    command
        .args(args)
        .env_remove("LLAMA_ARG_ALIAS")
        .env_remove("LLAMA_API_KEY")
        .env("LLAMA_ARG_OFFLINE", "1");
    apply_engine_library_path(&mut command, resolved);
    command
}

fn local_engine_address(host: Option<&str>) -> Result<(&str, &str), String> {
    match host.map(str::trim) {
        None | Some("" | "127.0.0.1" | "localhost") => Ok((HOST, HOST)),
        Some("::1" | "[::1]") => Ok(("::1", "[::1]")),
        _ => Err("The managed local model can listen only on a loopback address.".into()),
    }
}

#[derive(Deserialize)]
struct InferenceProbe {
    model: String,
    choices: Vec<InferenceProbeChoice>,
}

#[derive(Deserialize)]
struct InferenceProbeChoice {
    message: InferenceProbeMessage,
}

#[derive(Deserialize)]
struct InferenceProbeMessage {
    content: Option<String>,
    reasoning_content: Option<String>,
}

fn verify_probe_response(body: &[u8], model: &str) -> Result<(), String> {
    let failure = || "The local engine did not generate text for the selected model.".to_string();
    let answer: InferenceProbe = serde_json::from_slice(body).map_err(|_| failure())?;
    if answer.model != model
        || !answer.choices.first().is_some_and(|choice| {
            [&choice.message.content, &choice.message.reasoning_content]
                .into_iter()
                .flatten()
                .any(|text| !text.trim().is_empty())
        })
    {
        return Err(failure());
    }
    Ok(())
}

async fn verify_inference(
    client: &reqwest::Client,
    endpoint: &str,
    model: &str,
) -> Result<(), String> {
    let mut response = client
        .post(format!("{endpoint}/v1/chat/completions"))
        .timeout(INFERENCE_PROBE_TIMEOUT)
        .json(&serde_json::json!({
            "model": model,
            "messages": [{ "role": "user", "content": "Reply briefly with OK." }],
            "max_tokens": 64,
            "temperature": 0,
            "stream": false
        }))
        .send()
        .await
        .map_err(|_| "The local inference check did not receive a response. Try a smaller context or another model.")?;
    if !response.status().is_success() {
        return Err(format!(
            "The local inference check failed (HTTP {}). Check the model's chat template or try another model.",
            response.status().as_u16()
        ));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "The local inference check returned an incomplete response.")?
    {
        if body.len() + chunk.len() > MAX_INFERENCE_PROBE_BYTES {
            return Err("The local inference check exceeded its response size limit.".into());
        }
        body.extend_from_slice(&chunk);
    }
    verify_probe_response(&body, model)
}

/// Does this captured output line say the engine cannot offload to a GPU?
///
/// `llama-server` prints `warning: no usable GPU found, --gpu-layers option will
/// be ignored` whenever it is handed `-ngl` on a build without a usable GPU
/// backend — which is every Linux and Windows build until someone sets
/// `ZOC_LLAMACPP_GPU` (see `scripts/build_llamacpp.py`). It is a *warning*: the
/// server goes on to load the model on CPU and serve it, so nothing else in the
/// load path notices, and the requested layer count was reported as fact.
///
/// Matched on `no usable GPU found` rather than the whole sentence, because the
/// same notice is printed for `--gpu-layers-draft` and the tail of the line has
/// changed upstream before. Pure, so the string that has to keep matching a
/// vendored `common/arg.cpp` is asserted in a unit test rather than by loading a
/// model and watching the picker.
pub fn line_reports_no_gpu_offload(line: &str) -> bool {
    line.contains("no usable GPU found")
}

fn reported_gpu_layers(line: &str) -> Option<u32> {
    let (prefix, count) = line.trim_end().split_once("offloaded ")?;
    if !prefix.ends_with(": ") && !prefix.is_empty() {
        return None;
    }
    let (offloaded, total) = count.strip_suffix(" layers to GPU")?.split_once('/')?;
    let offloaded = offloaded.parse::<u32>().ok()?;
    let total = total.parse::<u32>().ok()?;
    (total > 0 && offloaded <= total).then_some(offloaded)
}

#[derive(Clone, Debug, Serialize)]
pub struct ResidentModelStatus {
    pub model_id: String,
    pub base_url: Option<String>,
    pub state: LlamaState,
    pub running: bool,
    pub inference_verified: bool,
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
    /// The supervised child answered a bounded chat request for this model.
    pub inference_verified: bool,
    pub loaded_model_id: Option<String>,
    /// Trusted pool identities for secondary-model admission in the canonical runtime.
    pub resident_models: Vec<ResidentModelStatus>,
    pub loaded_model_path: Option<String>,
    /// The offload the engine **performed**, not the one that was requested.
    ///
    /// `llama-server` accepts `-ngl` on a build with no GPU backend, prints one
    /// warning, and puts every layer in system memory anyway. Echoing the
    /// request back here made the picker mark a model as resident in VRAM while
    /// its weights were in RAM — the one fact this status exists to report. When
    /// [`Self::gpu_offload_unsupported`] is set this is `Some(0)` however many
    /// layers were asked for. Missing engine evidence leaves GPU offload unknown.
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
    /// This `llama-server` build cannot put layers on a GPU at all — it said so
    /// itself, on stderr, when it was handed `-ngl`.
    ///
    /// Reported so the renderer can say *why* a VRAM load came back resident in
    /// RAM. A CPU-only engine is the shipping default off macOS (see
    /// `scripts/build_llamacpp.py`), so this is a normal condition to be
    /// explicit about, not an error: the model is loaded and serving.
    pub gpu_offload_unsupported: bool,
    /// Which of the three resolution paths produced the running engine (R11.3), and where it is.
    ///
    /// Reported because the engine registry made "which engine is this?" a question with more than one
    /// answer: a user who installs a Vulkan build, selects it, and still sees `ngl 0` needs to know
    /// whether the load used their build or fell back to the bundled CPU sidecar. `None` before the
    /// first load, when nothing has been resolved yet.
    pub binary_source: Option<ServerBinarySource>,
    pub binary_path: Option<String>,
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
        self.inference_verified = false;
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
        self.gpu_offload_unsupported = false;
    }
}

pub struct LlamaServerSupervisor {
    status: Mutex<LlamaServerStatus>,
    child: Mutex<Option<Child>>,
    // Incremented on every load / unload so stdout-drain tasks for stale
    // children become no-ops and can't overwrite status for the current one,
    // and so an in-flight load aborts when it is superseded.
    generation: AtomicU64,
    output: Mutex<EngineOutput>,
    // Serializes loads *of this model* so two `llama-server` processes never
    // race for this entry's port (R3.6). Held for the whole load, including the
    // readiness wait. Cross-model serialization is the pool's job and is
    // deliberately narrower: two different models may start at the same time,
    // because they are given different ports (UR10.1).
    load_lock: AsyncMutex<()>,
    memory: Mutex<Option<LoadedMemory>>,
}

#[derive(Default)]
struct EngineOutput {
    tail: VecDeque<String>,
    offload_unsupported: bool,
    offloaded_layers: Option<u32>,
}

#[derive(Clone, Debug)]
struct LoadedMemory {
    demand: MemoryDemand,
    allocations: Vec<(String, f64)>,
}

impl LoadedMemory {
    fn set_observed_demand(&mut self, mut demand: MemoryDemand) {
        let planned_vram = self.demand.vram_gb;
        if planned_vram > 0.0 {
            for (_, allocation) in &mut self.allocations {
                *allocation *= demand.vram_gb / planned_vram;
            }
        } else if demand.vram_gb > 0.0 {
            self.allocations.clear();
        }
        demand.uncertain |= self.demand.uncertain && demand.vram_gb > 0.0;
        self.demand = demand;
    }
}

impl Default for LlamaServerSupervisor {
    fn default() -> Self {
        Self {
            status: Mutex::new(LlamaServerStatus::default()),
            child: Mutex::new(None),
            generation: AtomicU64::new(0),
            output: Mutex::new(EngineOutput::default()),
            load_lock: AsyncMutex::new(()),
            memory: Mutex::new(None),
        }
    }
}

impl LlamaServerSupervisor {
    pub fn snapshot(&self) -> LlamaServerStatus {
        self.status.lock().clone()
    }

    /// Append a captured output line to the bounded tail buffer.
    ///
    /// Also the one place the ignored-offload warning is noticed. Here rather
    /// than in the stderr drain because the tail is bounded: a long load can
    /// push the warning out of the buffer, and a flag latched on the way past is
    /// what survives it.
    fn push_log_line(&self, generation: u64, line: String) {
        let mut output = self.output.lock();
        if self.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        output.offload_unsupported |= line_reports_no_gpu_offload(&line);
        if let Some(layers) = reported_gpu_layers(&line) {
            output.offloaded_layers = Some(layers);
        }
        while output.tail.len() >= LOG_TAIL_CAP {
            output.tail.pop_front();
        }
        output.tail.push_back(line);
    }

    /// Snapshot the retained output tail (oldest → newest).
    fn log_tail_snapshot(&self) -> Vec<String> {
        self.output.lock().tail.iter().cloned().collect()
    }

    /// Drop everything captured from the previous child — the retained tail and
    /// the ignored-offload flag. Called at the start of each load, so an error's
    /// tail and the reported offload both describe only the current attempt.
    fn clear_log_lines(&self) {
        *self.output.lock() = EngineOutput::default();
    }

    fn effective_gpu_offload(&self, requested: u32) -> (Option<u32>, bool) {
        let output = self.output.lock();
        let layers = output
            .offloaded_layers
            .or_else(|| (requested == 0 || output.offload_unsupported).then_some(0));
        (layers, output.offload_unsupported)
    }

    /// Bumps the generation counter (invalidating any in-flight drain task or
    /// load) and SIGKILLs the child without awaiting it. Best-effort variant
    /// used by the app-quit handler, where the process is torn down anyway and
    /// `kill_on_drop` reaps whatever is left.
    pub fn kill_child(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(mut child) = self.child.lock().take() {
            let pid = child.id();
            let _ = child.start_kill();
            if let Some(pid) = pid {
                crate::backend_lease::forget_pid(&crate::backend_lease::default_path(), pid);
            }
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
            let pid = child.id();
            // `kill` sends SIGKILL (TerminateProcess on Windows) *and* reaps
            // the child, so the OS has released the port when this returns.
            let _ = child.kill().await;
            // Reaped, so there is nothing left for the next launch to find (P3 item 19).
            if let Some(pid) = pid {
                crate::backend_lease::forget_pid(&crate::backend_lease::default_path(), pid);
            }
        }
    }

    /// Stop this entry's child and forget everything transient about it. The
    /// model identity goes too: an entry reset this way is no longer resident.
    async fn reset(&self) {
        self.kill_child_and_wait().await;
        *self.status.lock() = LlamaServerStatus::default();
        *self.memory.lock() = None;
        self.clear_log_lines();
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
    /// Serializes memory planning, port reservation, and publication. Readiness
    /// probes run independently on each reserved port.
    admission: AsyncMutex<()>,
    // Registered before device probing/admission awaits, so unload cancels
    // requests that have not yet created a supervisor as well as live children.
    requests: Mutex<HashMap<String, u64>>,
    next_request: AtomicU64,
}

struct PoolEntry {
    model_id: String,
    sup: Arc<LlamaServerSupervisor>,
    staged: bool,
}

type ReplacementTarget = (String, Arc<LlamaServerSupervisor>, u64);

struct StagedReload<'a> {
    pool: &'a LlamaPool,
    model_id: &'a str,
    sup: Arc<LlamaServerSupervisor>,
}

impl Drop for StagedReload<'_> {
    fn drop(&mut self) {
        if let Some(entry) = self.pool.take_staged(self.model_id, Some(&self.sup)) {
            entry.sup.kill_child();
        }
    }
}

impl Default for LlamaPool {
    fn default() -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
            admission: AsyncMutex::new(()),
            requests: Mutex::new(HashMap::new()),
            next_request: AtomicU64::new(0),
        }
    }
}

impl LlamaPool {
    fn begin_request(&self, id: &str) -> u64 {
        let mut requests = self.requests.lock();
        let ticket = self.next_request.fetch_add(1, Ordering::SeqCst);
        requests.insert(id.to_string(), ticket);
        ticket
    }

    fn request_current(&self, id: &str, ticket: u64) -> bool {
        self.requests.lock().get(id) == Some(&ticket)
    }

    /// The supervisor for `model_id`, created on first load and promoted to
    /// primary. Re-loading a resident model reuses its entry, so that model's
    /// `load_lock` still serialises the two loads and its generation counter
    /// still cancels the older one — the R3.6 guarantees are per entry now, and
    /// re-load is exactly the case they were written for.
    fn admit(&self, model_id: &str) -> Arc<LlamaServerSupervisor> {
        let mut entries = self.entries.lock();
        let entry = match entries
            .iter()
            .position(|e| e.model_id == model_id && !e.staged)
        {
            Some(i) => entries.remove(i),
            None => PoolEntry {
                model_id: model_id.to_string(),
                sup: Arc::new(LlamaServerSupervisor::default()),
                staged: false,
            },
        };
        let sup = Arc::clone(&entry.sup);
        entries.push(entry);
        sup
    }

    fn admit_for_request(
        &self,
        id: &str,
        ticket: u64,
    ) -> Result<Arc<LlamaServerSupervisor>, String> {
        let requests = self.requests.lock();
        if requests.get(id) != Some(&ticket) {
            return Err("llama-server load was cancelled".into());
        }
        Ok(self.admit(id))
    }

    /// Reserve a private supervisor while the current verified endpoint stays published.
    fn stage_reload<'a>(
        &'a self,
        id: &'a str,
        ticket: u64,
    ) -> Result<Option<StagedReload<'a>>, String> {
        let requests = self.requests.lock();
        if requests.get(id) != Some(&ticket) {
            return Err("llama-server load was cancelled".into());
        }
        let mut entries = self.entries.lock();
        if entries
            .iter()
            .any(|entry| entry.staged && entry.model_id == id)
        {
            return Err("A previous model candidate is still being retired.".into());
        }
        if !entries.iter().any(|entry| {
            if entry.staged || entry.model_id != id {
                return false;
            }
            let status = entry.sup.status.lock();
            status.state == LlamaState::Ready && status.inference_verified
        }) {
            return Ok(None);
        }
        let sup = Arc::new(LlamaServerSupervisor::default());
        entries.push(PoolEntry {
            model_id: id.to_owned(),
            sup: Arc::clone(&sup),
            staged: true,
        });
        Ok(Some(StagedReload {
            pool: self,
            model_id: id,
            sup,
        }))
    }

    fn take_staged(
        &self,
        id: &str,
        expected: Option<&Arc<LlamaServerSupervisor>>,
    ) -> Option<PoolEntry> {
        let mut entries = self.entries.lock();
        let position = entries.iter().position(|entry| {
            entry.staged
                && entry.model_id == id
                && expected.map_or(true, |sup| Arc::ptr_eq(sup, &entry.sup))
        })?;
        Some(entries.remove(position))
    }

    /// Change the routing identity in one pool lock after the private probe succeeds.
    fn promote_reload(
        &self,
        candidate: &StagedReload<'_>,
        ticket: u64,
        generation: u64,
        child_alive: impl FnOnce() -> bool,
    ) -> Result<Option<PoolEntry>, String> {
        let requests = self.requests.lock();
        if requests.get(candidate.model_id) != Some(&ticket) {
            return Err("llama-server load was cancelled".into());
        }
        let mut entries = self.entries.lock();
        let position = entries
            .iter()
            .position(|entry| entry.staged && Arc::ptr_eq(&entry.sup, &candidate.sup))
            .ok_or("The staged local model load is no longer available.")?;
        let alive = child_alive();
        let status = candidate.sup.status.lock();
        if !alive
            || candidate.sup.generation.load(Ordering::SeqCst) != generation
            || status.state != LlamaState::Ready
            || !status.inference_verified
        {
            return Err("The local model stopped before readiness could be published.".into());
        }
        let mut promoted = entries.remove(position);
        let previous = entries
            .iter()
            .position(|entry| entry.model_id == promoted.model_id && !entry.staged)
            .map(|index| entries.remove(index));
        promoted.staged = false;
        entries.push(promoted);
        Ok(previous)
    }

    /// Ports reserved by resident or staged models, each paired with the
    /// model holding it — the input to [`plan_port`]. A port counts as held from
    /// the moment its load records it, not from the moment the server answers,
    /// so a `Starting` entry cannot have its port taken out from under it.
    fn taken_ports(&self) -> Vec<(String, u16)> {
        self.entries
            .lock()
            .iter()
            .filter_map(|e| {
                let port = e.sup.status.lock().port;
                port.map(|p| (e.model_id.clone(), p))
            })
            .collect()
    }

    fn is_public(&self, sup: &LlamaServerSupervisor) -> bool {
        self.entries
            .lock()
            .iter()
            .any(|entry| !entry.staged && std::ptr::eq(entry.sup.as_ref(), sup))
    }

    /// Weights on disk for each other resident and staged model, in load order —
    /// the input to [`plan_residency`]. Paths are copied out under the lock and
    /// measured outside it, because a `stat` is a syscall and `entries` sits on the
    /// load path.
    ///
    /// A model whose file cannot be measured counts as zero rather than blocking
    /// the load: the number exists to decide whether to refuse, and refusing
    /// because *another* model's path has since moved is a refusal the user cannot
    /// act on.
    #[cfg(test)]
    fn resident_footprints(&self, except: &str) -> Vec<ResidentModel> {
        self.resident_footprints_for(except, &[])
    }

    fn resident_footprints_for(
        &self,
        except: &str,
        selected: &[EngineDevice],
    ) -> Vec<ResidentModel> {
        // The lock is released before any filesystem work: `metadata` and the GGUF header read below
        // are syscalls, and holding the pool's `parking_lot` mutex across them would block every other
        // load and status read for their duration.
        //
        // `n_gpu_layers` is taken from the status, which reports what the engine *achieved* — it is
        // `Some(0)` on a build that could not offload however many layers were asked for. That is the
        // right number for weighing what this model currently occupies.
        let entries: Vec<(String, Option<String>, u32, Option<LoadedMemory>)> = self
            .entries
            .lock()
            .iter()
            .filter(|e| e.model_id != except)
            .map(|e| {
                let status = e.sup.status.lock();
                (
                    e.model_id.clone(),
                    status.loaded_model_path.clone(),
                    status.n_gpu_layers.unwrap_or(0),
                    e.sup.memory.lock().clone(),
                )
            })
            .collect();
        entries
            .into_iter()
            .map(|(model_id, path, n_gpu_layers, memory)| {
                let size_bytes = path
                    .as_deref()
                    .and_then(|p| crate::gguf::read_model_layout(Path::new(p)).ok())
                    .map(|layout| layout.size_bytes)
                    // Already-loaded legacy entries still reserve their on-disk
                    // size if their old metadata cannot be parsed.
                    .or_else(|| {
                        path.as_deref()
                            .and_then(|p| std::fs::metadata(p).ok())
                            .map(|m| m.len())
                    })
                    .unwrap_or(0);
                // Its own depth, so a hybrid resident's split is arithmetic rather than a guess against
                // a constant — the same reason the incoming load reads its header.
                let block_count = path
                    .as_deref()
                    .and_then(|p| crate::gguf::read_gguf_metadata(Path::new(p)).ok())
                    .and_then(|header| header.block_count);
                ResidentModel {
                    id: model_id,
                    size_bytes,
                    n_gpu_layers,
                    block_count,
                    demand: memory.map(|mut memory| {
                        if !selected.is_empty() && !memory.allocations.is_empty() {
                            memory.demand.vram_gb = memory
                                .allocations
                                .iter()
                                .filter(|(name, _)| selected.iter().any(|d| d.name == *name))
                                .map(|(_, bytes)| *bytes)
                                .sum();
                        }
                        memory.demand
                    }),
                }
            })
            .collect()
    }

    /// The most recently loaded model's status, or a default `stopped` one when
    /// nothing is resident.
    pub fn snapshot(&self) -> LlamaServerStatus {
        let entries = self.entries.lock();
        let statuses: Vec<_> = entries
            .iter()
            .filter(|entry| !entry.staged)
            .map(|entry| (entry.model_id.clone(), entry.sup.snapshot()))
            .collect();
        let mut primary = statuses
            .last()
            .map(|(_, status)| status.clone())
            .unwrap_or_default();
        primary.resident_models = statuses
            .into_iter()
            .map(|(model_id, status)| ResidentModelStatus {
                model_id,
                base_url: status.base_url,
                state: status.state,
                running: status.running
                    && status.state == LlamaState::Ready
                    && status.inference_verified,
                inference_verified: status.inference_verified,
            })
            .collect();
        primary
    }

    /// Only current, public supervisors with a live qualified child can authorize inference.
    pub(crate) fn ready_for_inference(&self) -> Vec<ResidentModelStatus> {
        self.entries
            .lock()
            .iter()
            .filter(|entry| !entry.staged)
            .filter_map(|entry| {
                let generation = entry.sup.generation.load(Ordering::SeqCst);
                let base_url = {
                    let status = entry.sup.status.lock();
                    if status.state != LlamaState::Ready
                        || !status.running
                        || !status.inference_verified
                        || status.loaded_model_id.as_deref() != Some(entry.model_id.as_str())
                    {
                        return None;
                    }
                    status.base_url.clone()?
                };
                let mut child = entry.sup.child.lock();
                if !child
                    .as_mut()
                    .is_some_and(|process| matches!(process.try_wait(), Ok(None)))
                    || entry.sup.generation.load(Ordering::SeqCst) != generation
                {
                    return None;
                }
                Some(ResidentModelStatus {
                    model_id: entry.model_id.clone(),
                    base_url: Some(base_url),
                    state: LlamaState::Ready,
                    running: true,
                    inference_verified: true,
                })
            })
            .collect()
    }

    /// Resident model ids, oldest load first. Test-only: the renderer asks for
    /// the primary, and a pool-wide status command belongs with the routing that
    /// needs one (task 11.8) rather than being added here with no caller.
    #[cfg(test)]
    fn resident_ids(&self) -> Vec<String> {
        self.entries
            .lock()
            .iter()
            .filter(|entry| !entry.staged)
            .map(|e| e.model_id.clone())
            .collect()
    }

    /// Stop and forget every resident model except `keep`, returning the ids
    /// evicted. This is what a load does by default: one model in, the previous
    /// one out, so a user who wants one model keeps one process (UR10.6).
    #[cfg(test)]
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
        self.stop(model_id, false).await
    }

    async fn stop(&self, model_id: Option<&str>, pending_only: bool) -> Vec<String> {
        let doomed = {
            let mut requests = self.requests.lock();
            match model_id {
                Some(id) => {
                    requests.remove(id);
                }
                None => requests.clear(),
            }
            self.take_entries_matching(|entry| {
                model_id.map_or(true, |id| entry.model_id == id)
                    && (!pending_only
                        || entry.staged
                        || !entry.sup.status.lock().inference_verified)
            })
        };
        let mut unloaded = Vec::with_capacity(doomed.len());
        for entry in doomed {
            entry.sup.reset().await;
            if !unloaded.contains(&entry.model_id) {
                unloaded.push(entry.model_id);
            }
        }
        unloaded
    }

    fn take_entries(&self, model_id: Option<&str>) -> Vec<PoolEntry> {
        self.take_entries_matching(|entry| model_id.map_or(true, |id| entry.model_id == id))
    }

    fn take_entries_matching(&self, remove: impl Fn(&PoolEntry) -> bool) -> Vec<PoolEntry> {
        let mut entries = self.entries.lock();
        let (doomed, kept) = std::mem::take(&mut *entries).into_iter().partition(remove);
        *entries = kept;
        doomed
    }

    async fn evict_for_request(
        &self,
        owner: &str,
        ticket: u64,
        victim: &str,
    ) -> Result<(), String> {
        // Cancellation and choosing an eviction share a commit boundary. An
        // already-cancelled load cannot take a victim between check and await.
        let doomed = {
            let mut requests = self.requests.lock();
            if requests.get(owner) != Some(&ticket) {
                return Err("llama-server load was cancelled".to_string());
            }
            requests.remove(victim);
            self.take_entries(Some(victim))
        };
        for entry in doomed {
            entry.sup.reset().await;
        }
        Ok(())
    }

    /// A candidate that fits beside its predecessors can warm up in place.
    /// Record only the actual entries and generations present at admission.
    fn replacement_targets(&self, owner: &str, ticket: u64) -> Vec<ReplacementTarget> {
        let requests = self.requests.lock();
        self.entries
            .lock()
            .iter()
            .filter(|entry| {
                !entry.staged
                    && entry.model_id != owner
                    && requests
                        .get(&entry.model_id)
                        .map_or(true, |value| *value < ticket)
            })
            .map(|entry| {
                (
                    entry.model_id.clone(),
                    Arc::clone(&entry.sup),
                    entry.sup.generation.load(Ordering::SeqCst),
                )
            })
            .collect()
    }

    /// Claim a completed replacement without touching models selected or
    /// reloaded after this request was admitted.
    fn claim_replacements(
        &self,
        owner: &str,
        ticket: u64,
        targets: &[ReplacementTarget],
    ) -> Result<Vec<PoolEntry>, String> {
        let mut requests = self.requests.lock();
        if requests.get(owner) != Some(&ticket) {
            return Err("llama-server load was cancelled".into());
        }
        let mut entries = self.entries.lock();
        if !entries.iter().any(|entry| {
            let status = entry.sup.status.lock();
            entry.model_id == owner && !entry.staged && status.running && status.inference_verified
        }) {
            return Err("The local model stopped before replacement could finish.".into());
        }
        let (doomed, kept) = std::mem::take(&mut *entries)
            .into_iter()
            .partition(|entry| {
                let selected = targets.iter().any(|(id, supervisor, generation)| {
                    entry.model_id == *id
                        && Arc::ptr_eq(&entry.sup, supervisor)
                        && entry.sup.generation.load(Ordering::SeqCst) == *generation
                        && requests.get(id).map_or(true, |request| *request < ticket)
                });
                if selected {
                    requests.remove(&entry.model_id);
                }
                selected
            });
        *entries = kept;
        Ok(doomed)
    }

    /// App-quit hook. Kills every child so no GPU process outlives the window,
    /// and leaves the runtime-state file saying nothing is resident.
    pub fn shutdown(&self) {
        let entries = {
            let mut requests = self.requests.lock();
            requests.clear();
            self.take_entries(None)
        };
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

fn choose_port(host: &str, plan: &PortPlan, taken: &[(String, u16)]) -> Result<u16, String> {
    match plan {
        PortPlan::Pinned(port) => port_free(host, *port).map(|()| *port),
        PortPlan::Dynamic { .. } => {
            for _ in 0..16 {
                let port = allocate_port(host)?;
                if !taken.iter().any(|(_, reserved)| *reserved == port) {
                    return Ok(port);
                }
            }
            Err("The OS could not assign an unreserved model port.".into())
        }
    }
}

fn has_reload_headroom(incoming: &FitInputs, plan: &ResidencyPlan) -> bool {
    incoming.available_memory_gb.is_some()
        && (incoming.n_gpu_layers == 0 || incoming.vram_is_available)
        && matches!(plan, ResidencyPlan::Admit)
}

/// Compatibility status for local diagnostics and sidecar consumers.
/// The canonical agent runtime obtains admission from the live supervisor.
pub(crate) fn runtime_state_path() -> std::path::PathBuf {
    let base = dirs::home_dir()
        .map(|h| h.join(".zoc-studio"))
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    let _ = std::fs::create_dir_all(&base);
    base.join(RUNTIME_STATE_FILENAME)
}

fn write_runtime_state(status: &LlamaServerStatus) {
    let _publishing = RUNTIME_STATE_WRITE.lock();
    write_runtime_state_locked(status);
}

static RUNTIME_STATE_WRITE: Mutex<()> = Mutex::new(());

fn write_pool_runtime_state(pool: &LlamaPool) {
    // Snapshot inside the publication lock: a delayed older writer must observe
    // the current pool after a newer unload/load published, not overwrite it.
    let _publishing = RUNTIME_STATE_WRITE.lock();
    write_runtime_state_locked(&pool.snapshot());
}

fn write_runtime_state_locked(status: &LlamaServerStatus) {
    let path = runtime_state_path();
    if let Err(error) = publish_or_invalidate_runtime_state(&path, || {
        let parent = path.parent().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid runtime state path",
            )
        })?;
        std::fs::create_dir_all(parent)?;
        let temp = tempfile::NamedTempFile::new_in(parent)?;
        serde_json::to_writer_pretty(temp.as_file(), status)?;
        temp.as_file().sync_all()?;
        temp.persist(&path).map_err(|failure| failure.error)?;
        Ok(())
    }) {
        tracing::error!(target: "llama_server", %error, "could not publish local model runtime state");
    }
}

fn publish_or_invalidate_runtime_state(
    path: &Path,
    publish: impl FnOnce() -> std::io::Result<()>,
) -> std::io::Result<()> {
    if let Err(error) = publish() {
        match std::fs::remove_file(path) {
            Ok(()) => return Err(error),
            Err(missing) if missing.kind() == std::io::ErrorKind::NotFound => return Err(error),
            Err(unlink) => {
                return Err(std::io::Error::new(
                    unlink.kind(),
                    format!("{error}. Could not invalidate previous runtime state: {unlink}"),
                ));
            }
        }
    }
    Ok(())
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
    request: (&str, u64),
    msg: String,
) -> String {
    let requests = pool.requests.lock();
    if requests.get(request.0) != Some(&request.1) {
        return "llama-server load was cancelled".into();
    }
    let tail = sup.log_tail_snapshot();
    {
        let mut s = sup.status.lock();
        s.clear_connection();
        s.set_state(LlamaState::Error);
        s.last_error = Some(msg.clone());
        s.log_tail = tail;
    }
    if pool.is_public(sup) {
        write_pool_runtime_state(pool);
        let _ = app.emit("llamacpp://status", pool.snapshot());
    }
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
    let tail = sup.log_tail_snapshot();
    let emit = {
        let mut s = sup.status.lock();
        if sup.generation.load(Ordering::SeqCst) == generation
            && matches!(s.state, LlamaState::Ready | LlamaState::Starting)
        {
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
    if emit && pool.is_public(sup) {
        write_pool_runtime_state(pool);
        let _ = app.emit("llamacpp://status", pool.snapshot());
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
    // Which accelerators to offload to — the comma-separated `--list-devices`
    // names the Hardware page's per-device toggles write. Absent → llama.cpp's
    // own default of every device it finds, which is wrong on any machine with
    // an integrated GPU beside a discrete one. See `ServerArgs::devices`.
    devices: Option<String>,
    // Keep the KV cache in VRAM. Absent → llama.cpp's default of `true`; `false` emits
    // `--no-kv-offload`, which is how a model whose weights fit the card but whose context does not
    // still runs accelerated. See `ServerArgs::kv_offload`.
    kv_offload: Option<bool>,
    // Keep the MoE weights of the first N layers in system RAM (`--n-cpu-moe`). Absent or 0 →
    // llama.cpp's default of every expert on the accelerator. Only meaningful for a MoE model, which
    // `gguf_metadata` is what tells the UI. See `ServerArgs::n_cpu_moe`.
    n_cpu_moe: Option<u32>,
    // KV cache element type for both halves (`--cache-type-k/v`). Absent → llama.cpp's `f16`.
    // Validated against `KV_CACHE_TYPES` here, not by the caller. See `ServerArgs::kv_cache_type`.
    kv_cache_type: Option<String>,
    // Render the chat template with jinja (`--jinja`). Absent → **true**, against llama.cpp's own
    // default, because the model's real template is what makes a tool call parse.
    jinja: Option<bool>,
    // R3.10/R3.11: the per-model `Readiness_Deadline` override in seconds.
    // Absent → `DEFAULT_READINESS_DEADLINE` (120s). Named `readiness_deadline_secs`
    // to match the exact `LocalModel` key the deadline-expiry error points at.
    readiness_deadline_secs: Option<u64>,
    // UR10.1/UR10.6: keep the models already resident running instead of
    // evicting them. Absent → `false`, which is the single-model default: one
    // model in, the previous one out, one process.
    keep_resident: Option<bool>,
) -> Result<LlamaServerStatus, String> {
    validate_model_id(&model_id)?;
    let request = pool.begin_request(&model_id);
    validate_gguf(&path)?;
    let (actual_host, url_host) = local_engine_address(host.as_deref())?;
    let client = reqwest::Client::builder()
        .timeout(HEALTH_PROBE_TIMEOUT)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "The local engine readiness client could not be started.")?;
    // Validate the complete shard set before touching any working resident.
    let layout = crate::gguf::read_model_layout(Path::new(&path))?;
    let request_key = (model_id.as_str(), request);
    let deadline = readiness_deadline_secs
        .map(Duration::from_secs)
        .unwrap_or(DEFAULT_READINESS_DEADLINE);

    // Which cards this load offloads to, decided against what the engine actually enumerates.
    //
    // Two failures, one probe. An **unset** selection used to inherit llama.cpp's "every device", which
    // puts a share of the weights on a 512 MB integrated GPU beside a 12 GB card — see
    // `default_devices`. A **stale** selection — engine-specific names left over from a build that has
    // since been swapped, `ROCm0` under a Vulkan build — reached `--device` unchanged and llama-server
    // refused the load with its own "invalid device", naming a card the user never chose. See
    // `reconcile_devices`.
    //
    // Run before the admission lock so a cold driver stack does not serialise a concurrent load of
    // another model, and skipped entirely for a CPU-only load, which allocates no accelerator at all.
    // The list is cached per resolved binary (`engine_devices_for_load`), so this is one spawn per
    // engine rather than one per load.
    let mut devices = if n_gpu_layers == 0 {
        devices
    } else {
        match engine_devices_for_load().await {
            Ok(found) => {
                let resolved_devices = reconcile_devices(devices.as_deref(), &found);
                if resolved_devices.as_deref() != devices.as_deref() {
                    tracing::info!(
                        target: "llama_server",
                        requested = ?devices,
                        using = ?resolved_devices,
                        enumerated = found.len(),
                        "resolved the offload target against the engine's own device list"
                    );
                }
                resolved_devices
            }
            // Not fatal: the load proceeds on whatever the model asked for, which is what it did before
            // any of this existed. A refused load would be a worse outcome than an unreconciled one.
            Err(e) => {
                tracing::warn!(
                    target: "llama_server",
                    error = %e,
                    "could not enumerate devices; leaving the offload target as configured"
                );
                devices
            }
        }
    };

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
    if !pool.request_current(&model_id, request) {
        return Err("llama-server load was cancelled".to_string());
    }

    // Resolve port errors before stopping a working model. A port owned by
    // even the same model gets a fresh address for this launch.
    if let Some(displaced) = pool.take_staged(&model_id, None) {
        displaced.sup.reset().await;
    }
    let taken = pool.taken_ports();
    let port_plan = plan_port(port, &taken);
    choose_port(actual_host, &port_plan, &taken)?;

    // A reload keeps the last verified process public while its candidate warms up.
    let staged = pool.stage_reload(&model_id, request)?;
    let sup = match staged.as_ref() {
        Some(reload) => Arc::clone(&reload.sup),
        None => pool.admit_for_request(&model_id, request)?,
    };

    // Iterations of an unverified load reuse their supervisor. A staged reload
    // uses its own supervisor and port, separate from the qualified predecessor.
    let _load_guard = sup.load_lock.lock().await;
    if !pool.request_current(&model_id, request) {
        return Err("llama-server load was cancelled".to_string());
    }

    // Stop and reap any unverified process left in the chosen supervisor.
    {
        let requests = pool.requests.lock();
        if requests.get(&model_id) != Some(&request) {
            return Err("llama-server load was cancelled".into());
        }
        {
            let mut status = sup.status.lock();
            status.clear_connection();
            status.set_state(LlamaState::Starting);
        }
        if staged.is_none() {
            write_pool_runtime_state(&pool);
        }
    }
    sup.kill_child_and_wait().await;
    sup.clear_log_lines();
    let my_gen = sup.generation.load(Ordering::SeqCst);

    let actual_port = {
        // `llamacpp_unload` deliberately takes no admission lock — switching the
        // local server off should not queue behind a model that is still
        // starting — so it is the one operation that can supersede this load
        // from here. Cancelled before evicting anything: a load the user has
        // already unloaded must not take another model down with it.
        if sup.generation.load(Ordering::SeqCst) != my_gen
            || !pool.request_current(&model_id, request)
        {
            return Err("llama-server load was cancelled".to_string());
        }

        {
            // UR10.5 — the machine has to hold this model *and* the ones already
            // loaded. Refuse before anything is spawned, and name the model that
            // would have to go: the alternative is an OOM inside llama-server whose
            // log tail says nothing about the other resident model that caused it.
            let mut settle_ticks = 0;
            loop {
                if sup.generation.load(Ordering::SeqCst) != my_gen
                    || !pool.request_current(&model_id, request)
                {
                    return Err("llama-server load was cancelled".to_string());
                }
                // Device identities may be cached; free memory must never be.
                let fresh = if n_gpu_layers > 0 {
                    probe_engine_devices().await.ok()
                } else {
                    Some(Vec::new())
                };
                if let Some(ref fresh) = fresh {
                    devices = reconcile_devices(devices.as_deref(), fresh);
                }
                if sup.generation.load(Ordering::SeqCst) != my_gen
                    || !pool.request_current(&model_id, request)
                {
                    return Err("llama-server load was cancelled".to_string());
                }
                let profile = hardware_probe::probe();
                let (incoming, memory, selected) = admission_fit(
                    &layout,
                    &profile,
                    fresh.as_deref(),
                    AdmissionOptions {
                        selection: devices.as_deref(),
                        ngl: n_gpu_layers,
                        context: n_ctx,
                        kv_offload: kv_offload.unwrap_or(true),
                        cpu_moe: n_cpu_moe.unwrap_or(0),
                        cache: kv_cache_type.as_deref(),
                    },
                );
                let excluded = if staged.is_some() { "" } else { &model_id };
                let footprints = pool.resident_footprints_for(excluded, &selected);
                let plan = plan_residency(incoming, &footprints);
                if staged.is_some() && !has_reload_headroom(&incoming, &plan) {
                    return Err(fail_load(
                        &app,
                        &pool,
                        &sup,
                        request_key,
                        "There is not enough verified free memory to reload beside the running model. Stop the model before applying these settings.".into(),
                    ));
                }
                // Give driver allocations a bounded chance to disappear after an
                // awaited process exit, before choosing another victim.
                if settle_ticks > 0 && !matches!(plan, ResidencyPlan::Admit) {
                    settle_ticks -= 1;
                    sleep(Duration::from_millis(125)).await;
                    continue;
                }
                match plan {
                    ResidencyPlan::Admit => {
                        *sup.memory.lock() = Some(memory);
                        break;
                    }
                    // Room can be made, so make it. The user asked for this model with the others kept;
                    // the honest reading of that is "keep what you can", not "go and unload something
                    // yourself from another page and then ask again". Oldest first, and only as many as
                    // the arithmetic needs — see `plan_residency`.
                    ResidencyPlan::Evict { evict, reason } => {
                        tracing::info!(
                            target: "llama_server",
                            model = %model_id,
                            evict = ?evict,
                            %reason,
                            "evicting to make room for a keep-resident load"
                        );
                        if sup.generation.load(Ordering::SeqCst) != my_gen
                            || !pool.request_current(&model_id, request)
                        {
                            return Err("llama-server load was cancelled".to_string());
                        }
                        // Replan from new OS/engine readings after each victim.
                        pool.evict_for_request(&model_id, request, &evict[0])
                            .await?;
                        settle_ticks = if n_gpu_layers > 0 { 8 } else { 0 };
                    }
                    // Nothing would help. Nothing is evicted: freeing every other model and failing
                    // anyway costs the user what they had as well as what they asked for.
                    ResidencyPlan::Refuse { reason } => {
                        tracing::warn!(
                            target: "llama_server",
                            model = %model_id,
                            "refused a residency that will not fit at any occupancy"
                        );
                        return Err(fail_load(&app, &pool, &sup, request_key, reason));
                    }
                }
            }
        }

        // Device probes and eviction may have taken time since initial
        // validation. Check again as close as possible to spawning the child.
        let chosen = choose_port(actual_host, &port_plan, &taken)
            .map_err(|reason| fail_load(&app, &pool, &sup, request_key, reason))?;

        // Reset transient status and transition to `Starting`, recording the port
        // immediately: `taken_ports` reads it, so this is what stops the next
        // load from choosing the same one while this server is still starting.
        // `base_url` stays `None` until `Ready` — a caller that resolves it must
        // not be handed a server that cannot answer yet.
        {
            // Lock order is requests -> entries/status, never status -> requests.
            let requests = pool.requests.lock();
            let mut s = sup.status.lock();
            if sup.generation.load(Ordering::SeqCst) != my_gen
                || requests.get(&model_id) != Some(&request)
            {
                return Err("llama-server load was cancelled".to_string());
            }
            *s = LlamaServerStatus::default();
            s.set_state(LlamaState::Starting);
            s.host = Some(actual_host.to_string());
            s.port = Some(chosen);
            s.loaded_model_id = Some(model_id.clone());
            s.loaded_model_path = Some(path.clone());
        }
        chosen
    };

    {
        let requests = pool.requests.lock();
        if requests.get(&model_id) != Some(&request)
            || sup.generation.load(Ordering::SeqCst) != my_gen
        {
            return Err("llama-server load was cancelled".to_string());
        }
        if staged.is_none() {
            write_pool_runtime_state(&pool);
            let _ = app.emit("llamacpp://status", pool.snapshot());
        }
    }

    let replacements = if keep_resident.unwrap_or(false) {
        Vec::new()
    } else {
        pool.replacement_targets(&model_id, request)
    };

    // What the file itself says, logged once per load. This is the one place that can tell a user
    // their MoE model is leaving its biggest lever unused: a dense model has no expert tensors to
    // place, but a MoE model loaded with every expert on a card that is short of VRAM is the case
    // `--n-cpu-moe` exists for, and nothing else in the log would name it.
    match crate::gguf::read_gguf_metadata(Path::new(&path)) {
        Ok(header) => {
            tracing::info!(
                target: "llama_server",
                architecture = ?header.architecture,
                block_count = ?header.block_count,
                expert_count = ?header.expert_count,
                n_cpu_moe = n_cpu_moe.unwrap_or(0),
                "gguf header"
            );
            if header.is_moe() && n_cpu_moe.unwrap_or(0) == 0 {
                tracing::info!(
                    target: "llama_server",
                    experts = ?header.expert_count,
                    routed = ?header.expert_used_count,
                    "mixture-of-experts model with every expert on the accelerator; Settings → \
                     Hardware can move expert layers to system RAM without spilling attention"
                );
            }
        }
        // Not fatal: the header is a diagnostic here, and `llama-server` reports a bad file itself.
        Err(e) => tracing::debug!(target: "llama_server", error = %e, "could not read gguf header"),
    }

    let args = build_server_args(&ServerArgs {
        model_path: &path,
        model_id: &model_id,
        n_gpu_layers,
        host: actual_host,
        port: actual_port,
        n_ctx,
        n_threads,
        n_batch,
        flash_attn: flash_attn.unwrap_or(false),
        top_k,
        devices: devices.as_deref(),
        // Absent → llama.cpp's own default, which is on. Only an explicit `false` from Settings →
        // Hardware turns it off.
        kv_offload: kv_offload.unwrap_or(true),
        n_cpu_moe: n_cpu_moe.unwrap_or(0),
        kv_cache_type: kv_cache_type.as_deref(),
        jinja: jinja.unwrap_or(true),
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
    // Recorded before the spawn, so a failed spawn still reports *which* binary failed — that is the
    // difference between "the engine you selected is gone" and "llama-server crashed".
    {
        let mut status = sup.status.lock();
        status.binary_source = Some(resolved.source);
        status.binary_path = Some(resolved.program.display().to_string());
    }

    let mut cmd = build_server_command(&resolved, &args);

    let mut child = match cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(e) => {
            let hint = match resolved.source {
                ServerBinarySource::Installed => format!(
                    "the selected engine is at {}. Reinstall it from Settings → Runtime, or clear the \
                     selection to fall back to the bundled build",
                    resolved.program.display()
                ),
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
                request_key,
                format!(
                    "failed to spawn llama-server ({:?}): {e}. {hint}",
                    resolved.source
                ),
            ));
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    // The engine is the orphan a user actually feels: `kill_on_drop` needs this process to run its
    // destructors, and a `SIGKILL`'d app runs none — so a crashed session leaves a `llama-server`
    // holding its VRAM until the machine is rebooted or the pid is found by hand. Recorded here so the
    // next launch can find it by identity (P3 item 19).
    if let Some(pid) = child.id() {
        crate::backend_lease::record_child(
            &crate::backend_lease::default_path(),
            crate::backend_lease::ENGINE,
            pid,
            &crate::backend_lease::LiveTable,
        );
    }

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
    if sup.generation.load(Ordering::SeqCst) != my_gen || !pool.request_current(&model_id, request)
    {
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
                if sup_for_drain.generation.load(Ordering::SeqCst) != drain_gen {
                    break;
                }
                tracing::debug!(target: "llama_server::stdout", "{line}");
                append_log(&format!("stdout: {line}"));
                sup_for_drain.push_log_line(drain_gen, format!("stdout: {line}"));
            }
            handle_unexpected_exit(&app_for_drain, &pool_for_drain, &sup_for_drain, drain_gen);
        });
    }
    if let Some(err) = stderr {
        // llama.cpp writes load progress and fatal load errors to stderr, so
        // this is the stream the error tail most needs to capture.
        let sup_for_drain = Arc::clone(&sup);
        let drain_gen = my_gen;
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if sup_for_drain.generation.load(Ordering::SeqCst) != drain_gen {
                    break;
                }
                tracing::debug!(target: "llama_server::stderr", "{line}");
                append_log(&format!("stderr: {line}"));
                sup_for_drain.push_log_line(drain_gen, format!("stderr: {line}"));
            }
        });
    }

    // Poll /health, driving the state machine through `next_state`, until the
    // model is ready, the deadline elapses, or the child dies.
    let endpoint = format!("http://{url_host}:{actual_port}");
    let url = format!("{endpoint}/health");
    let start_time = Instant::now();
    let mut state = LlamaState::Starting;
    loop {
        // Superseded by an unload or a newer load? Bail without clobbering the
        // state the superseding operation has already published.
        if sup.generation.load(Ordering::SeqCst) != my_gen
            || !pool.request_current(&model_id, request)
        {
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

        if sup.generation.load(Ordering::SeqCst) != my_gen
            || !pool.request_current(&model_id, request)
        {
            return Err("llama-server load was cancelled".to_string());
        }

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
                return Err(fail_load(&app, &pool, &sup, request_key, msg));
            }
            _ => sleep(HEALTH_INTERVAL).await,
        }
    }

    let result = {
        let verification = verify_inference(&client, &endpoint, &model_id);
        tokio::pin!(verification);
        loop {
            tokio::select! {
                result = &mut verification => break result,
                _ = sleep(Duration::from_millis(100)) => {
                    if !pool.request_current(&model_id, request)
                        || sup.generation.load(Ordering::SeqCst) != my_gen
                    {
                        return Err("llama-server load was cancelled".into());
                    }
                }
            }
        }
    };
    if !pool.request_current(&model_id, request) || sup.generation.load(Ordering::SeqCst) != my_gen
    {
        return Err("llama-server load was cancelled".into());
    }
    if let Err(reason) = result {
        sup.kill_child_and_wait().await;
        return Err(fail_load(&app, &pool, &sup, request_key, reason));
    }

    // The offload the engine actually performed. A CPU-only build ignores
    // `-ngl` with a warning and loads every layer into system memory, so
    // publishing the request here is what made a VRAM load report itself as
    // resident in VRAM while nothing was.
    let (effective_ngl, no_offload) = sup.effective_gpu_offload(n_gpu_layers);
    if no_offload && n_gpu_layers > 0 {
        tracing::warn!(
            target: "llama_server",
            requested = n_gpu_layers,
            "llama-server has no usable GPU backend; the model is resident in system memory"
        );
    }

    // Commit `Ready` — but only if we have not been superseded meanwhile. The
    // generation check happens under the status lock so an unload racing the
    // final tick cannot leave the status `Ready` with a dead child.
    let committed = {
        let requests = pool.requests.lock();
        let alive = sup
            .child
            .lock()
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
        let mut s = sup.status.lock();
        if sup.generation.load(Ordering::SeqCst) == my_gen
            && requests.get(&model_id) == Some(&request)
            && s.state == LlamaState::Starting
            && alive
        {
            s.set_state(LlamaState::Ready);
            s.host = Some(actual_host.to_string());
            s.port = Some(actual_port);
            s.base_url = Some(endpoint);
            s.inference_verified = true;
            s.loaded_model_path = Some(path);
            s.n_gpu_layers = effective_ngl;
            s.gpu_offload_unsupported = no_offload;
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
            if let (Some(layers), Some(memory)) = (effective_ngl, sup.memory.lock().as_mut()) {
                memory.set_observed_demand(model_demand(
                    &layout,
                    layers,
                    n_ctx,
                    layers > 0 && kv_offload.unwrap_or(true),
                    n_cpu_moe.unwrap_or(0),
                    kv_cache_type.as_deref(),
                ));
            }
            true
        } else {
            false
        }
    };
    if !committed {
        sup.kill_child_and_wait().await;
        return Err(fail_load(
            &app,
            &pool,
            &sup,
            request_key,
            "The local model stopped before readiness could be published.".into(),
        ));
    }
    // Another request for this model waits for its load lock under the admission
    // mutex. Release it before reacquiring admission for pool-wide replacement.
    drop(_load_guard);
    if staged.is_some() || !replacements.is_empty() {
        // Admit later loads only after these children release their memory and ports.
        let _replacement_guard = pool.admission.lock().await;
        if let Some(reload) = staged.as_ref() {
            let previous = pool.promote_reload(reload, request, my_gen, || {
                sup.child
                    .lock()
                    .as_mut()
                    .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
            })?;
            // New inference requests should see the verified replacement
            // before the previous endpoint is retired.
            write_pool_runtime_state(&pool);
            if let Some(previous) = previous {
                previous.sup.reset().await;
            }
        }
        for entry in pool.claim_replacements(&model_id, request, &replacements)? {
            entry.sup.reset().await;
        }
    }

    {
        let requests = pool.requests.lock();
        if requests.get(&model_id) != Some(&request)
            || sup.generation.load(Ordering::SeqCst) != my_gen
        {
            return Err("llama-server load was cancelled".to_string());
        }
        write_pool_runtime_state(&pool);
        let status = pool.snapshot();
        let mut loaded = sup.snapshot();
        if loaded.state != LlamaState::Ready || !loaded.inference_verified {
            return Err(loaded.last_error.unwrap_or_else(|| {
                "The local model stopped before readiness was published.".into()
            }));
        }
        loaded.resident_models = status.resident_models.clone();
        let _ = app.emit("llamacpp://status", status);
        Ok(loaded)
    }
}

#[tauri::command]
pub async fn llamacpp_unload<R: Runtime>(
    app: AppHandle<R>,
    pool: tauri::State<'_, Arc<LlamaPool>>,
    // UR10.1: which resident model to stop. Absent → all of them, which is what
    // "stop the local server" means to a user with one model loaded, and the
    // only thing a renderer that knows about one model can mean by it.
    model_id: Option<String>,
    pending_only: Option<bool>,
) -> Result<LlamaServerStatus, String> {
    // Awaits each child's exit so a follow-on load never races a dying process
    // for its port (R3.6). Bumping the generation also cancels any in-flight
    // load's readiness wait.
    let unloaded = if pending_only == Some(true) {
        pool.stop(model_id.as_deref(), true).await
    } else {
        pool.unload(model_id.as_deref()).await
    };
    tracing::info!(target: "llama_server", unloaded = ?unloaded, "unloaded");
    // The primary after the unload: `stopped` when the pool is empty, and the
    // still-resident model when one of several was unloaded.
    let snap = pool.snapshot();
    write_pool_runtime_state(&pool);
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
        let mut status = LlamaServerStatus {
            loaded_model_id: Some("local:qwen".into()),
            loaded_model_path: Some("/models/qwen.gguf".into()),
            host: Some(HOST.into()),
            port: Some(port),
            base_url: Some(format!("http://{HOST}:{port}")),
            ..Default::default()
        };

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
        sup.push_log_line(0, "stderr: llama_model_load: loading model".into());
        sup.push_log_line(0, "stderr: error: failed to allocate KV cache".into());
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
            sup.push_log_line(0, format!("line {i}"));
        }
        let tail = sup.log_tail_snapshot();
        assert_eq!(tail.len(), LOG_TAIL_CAP);
        // The oldest lines are evicted; the newest is retained.
        assert_eq!(tail.first().unwrap(), &format!("line {}", 25));
        assert_eq!(tail.last().unwrap(), &format!("line {}", LOG_TAIL_CAP + 24));
    }

    /// The literal `llama-server` prints from `common/arg.cpp` when it is handed
    /// `-ngl` on a build with no GPU backend, prefixed the way the drain tasks
    /// prefix captured lines. If a submodule bump rewords this, the picker goes
    /// back to reporting VRAM for a model in RAM — so the string is a test.
    #[test]
    fn no_gpu_offload_warning_is_recognised() {
        assert!(line_reports_no_gpu_offload(
            "stderr: warning: no usable GPU found, --gpu-layers option will be ignored"
        ));
        // The draft-model variant of the same notice.
        assert!(line_reports_no_gpu_offload(
            "stderr: warning: no usable GPU found, --gpu-layers-draft option will be ignored"
        ));
        // Neither the follow-up lines nor an ordinary load line may trip it: the
        // second is what a *working* GPU build prints while offloading.
        assert!(!line_reports_no_gpu_offload(
            "stderr: warning: consult docs/build.md for compilation instructions"
        ));
        assert!(!line_reports_no_gpu_offload(
            "stderr: load_tensors: offloaded 29/29 layers to GPU"
        ));
    }

    /// The flag latches on the way past `push_log_line` and survives the tail
    /// filling up — a load whose warning scrolled out of a bounded buffer must
    /// still report `0` layers offloaded.
    #[test]
    fn ignored_offload_latches_and_survives_tail_eviction() {
        let sup = LlamaServerSupervisor::default();
        assert_eq!(sup.effective_gpu_offload(99), (None, false));

        sup.push_log_line(
            0,
            "stderr: warning: no usable GPU found, --gpu-layers option will be ignored".into(),
        );
        assert_eq!(sup.effective_gpu_offload(99), (Some(0), true));

        for i in 0..(LOG_TAIL_CAP + 5) {
            sup.push_log_line(0, format!("stderr: load line {i}"));
        }
        assert!(
            !sup.log_tail_snapshot()
                .iter()
                .any(|l| l.contains("no usable GPU")),
            "the warning must have been evicted for this test to mean anything"
        );
        assert_eq!(sup.effective_gpu_offload(99), (Some(0), true));

        // The next load starts clean: this engine could be a different binary.
        sup.clear_log_lines();
        assert_eq!(sup.effective_gpu_offload(99), (None, false));
    }

    #[test]
    fn effective_offload_uses_the_current_engine_count_instead_of_the_requested_limit() {
        let sup = LlamaServerSupervisor::default();
        assert_eq!(sup.effective_gpu_offload(0), (Some(0), false));
        sup.push_log_line(
            0,
            "stderr: load_tensors: offloaded 99/29 layers to GPU".into(),
        );
        assert_eq!(sup.effective_gpu_offload(99), (None, false));
        sup.push_log_line(
            0,
            "stderr: load_tensors: offloaded 21/29 layers to GPU".into(),
        );
        for _ in 0..LOG_TAIL_CAP {
            sup.push_log_line(0, "stderr: more output".into());
        }
        assert_eq!(sup.effective_gpu_offload(99), (Some(21), false));
        sup.generation.store(1, Ordering::SeqCst);
        sup.clear_log_lines();
        sup.push_log_line(
            0,
            "stderr: load_tensors: offloaded 21/29 layers to GPU".into(),
        );
        assert_eq!(sup.effective_gpu_offload(99), (None, false));
    }

    #[test]
    fn observed_memory_revises_the_per_device_reclaim_estimate() {
        let mut memory = LoadedMemory {
            demand: MemoryDemand {
                ram_gb: 2.0,
                vram_gb: 8.0,
                uncertain: true,
            },
            allocations: vec![("Vulkan0".into(), 6.0), ("Vulkan1".into(), 2.0)],
        };
        memory.set_observed_demand(MemoryDemand {
            ram_gb: 6.0,
            vram_gb: 4.0,
            uncertain: false,
        });
        assert_eq!(memory.demand.ram_gb, 6.0);
        assert!(memory.demand.uncertain);
        assert_eq!(
            memory.allocations,
            [("Vulkan0".into(), 3.0), ("Vulkan1".into(), 1.0)]
        );
    }

    #[test]
    fn clear_log_lines_empties_the_tail() {
        let sup = LlamaServerSupervisor::default();
        sup.push_log_line(0, "a".into());
        sup.push_log_line(0, "b".into());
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

    /// The engine registry's whole promise, decided without a spawn: an installed build the user
    /// selected outranks the bundled sidecar, and a selection whose file is gone does not.
    #[test]
    fn a_selected_installed_engine_outranks_the_bundle_but_only_while_it_exists() {
        let bundle = tempfile::tempdir().expect("tempdir");
        std::fs::write(bundle.path().join(sidecar_filename()), b"bundled").expect("write");
        let engines = tempfile::tempdir().expect("tempdir");
        let installed = engines.path().join(sidecar_filename());

        // Selected but not yet on disk — the deleted-behind-our-back case. Falling through to the
        // bundle is the difference between "the app still loads models" and "spawn failed: no such
        // file", which is why this is asserted rather than assumed.
        let resolved = resolve_server_binary_with(Some(&installed), Some(bundle.path()));
        assert_eq!(resolved.source, ServerBinarySource::Bundled);
        assert_eq!(resolved.program, bundle.path().join(sidecar_filename()));

        std::fs::write(&installed, b"downloaded").expect("write");
        let resolved = resolve_server_binary_with(Some(&installed), Some(bundle.path()));
        assert_eq!(resolved.source, ServerBinarySource::Installed);
        assert_eq!(resolved.program, installed);

        // No bundle either: still the installed one, and `PATH` only when nothing was selected.
        let resolved = resolve_server_binary_with(Some(&installed), None);
        assert_eq!(resolved.source, ServerBinarySource::Installed);
        assert_eq!(
            resolve_server_binary_with(None, None).source,
            ServerBinarySource::Path
        );
        // A directory at the selected path is not a binary.
        let as_dir = engines.path().join("dir-not-a-file");
        std::fs::create_dir(&as_dir).expect("mkdir");
        assert_eq!(
            resolve_server_binary_with(Some(&as_dir), None).source,
            ServerBinarySource::Path
        );
    }

    // without spawning a process. The pure `build_server_args` is the seam
    // `llamacpp_load` uses to build the command, so this is the real argv.
    #[test]
    fn model_api_identity_refuses_vendor_alias_splitting_and_trimming() {
        for value in [
            "",
            " local:one",
            "local:one ",
            "local:one,local:two",
            "local:\n",
            "local:\0",
        ] {
            assert!(validate_model_id(value).is_err(), "accepted {value:?}");
        }
        assert!(validate_model_id(&"a".repeat(257)).is_err());
        assert!(validate_model_id(&"🦀".repeat(129)).is_err());
        for value in [
            "local:L21vZGVscy9tLmdndWY=",
            "local:/models/模型 with spaces.gguf",
        ] {
            assert!(validate_model_id(value).is_ok());
        }
        assert!(validate_model_id(&"a".repeat(256)).is_ok());
        assert!(validate_model_id(&"🦀".repeat(128)).is_ok());
    }

    #[test]
    fn model_api_identity_is_the_only_alias_in_the_supervised_command() {
        let resolved = ResolvedServerBinary {
            program: PathBuf::from("/unused/llama-server"),
            source: ServerBinarySource::Bundled,
        };
        let argv = maximal_argv();
        let command = build_server_command(&resolved, &argv);
        let command = command.as_std();
        let actual: Vec<_> = command
            .get_args()
            .map(|arg| arg.to_str().unwrap())
            .collect();
        assert_eq!(actual.iter().filter(|arg| **arg == "--alias").count(), 1);
        assert!(actual
            .windows(2)
            .any(|pair| pair == ["--alias", "local:contract"]));
        assert!(!actual.windows(2).any(|pair| pair == ["--alias", "m.gguf"]));
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == "LLAMA_ARG_ALIAS")
                .map(|(_, value)| value),
            Some(None),
            "inherited aliases must not accumulate ahead of the selected API model ID"
        );
        assert!(command.get_envs().any(|(key, value)| {
            key == "LLAMA_ARG_OFFLINE" && value.is_some_and(|value| value == "1")
        }));
    }

    #[test]
    fn readiness_requires_generation_from_the_exact_model() {
        assert!(verify_probe_response(
            br#"{"model":"local:one","choices":[{"message":{"content":"OK"}}]}"#,
            "local:one",
        )
        .is_ok());
        assert!(verify_probe_response(
            br#"{"model":"local:one","choices":[{"message":{"content":null,"reasoning_content":"a thought"}}]}"#,
            "local:one",
        )
        .is_ok());
        for bad in [
            br#"{"status":"ok"}"#.as_slice(),
            br#"{"model":"local:other","choices":[{"message":{"content":"OK"}}]}"#,
            br#"{"model":"local:one","choices":[{"message":{"content":" "}}]}"#,
            br#"{"model":"local:one","choices":[]}"#,
        ] {
            assert!(verify_probe_response(bad, "local:one").is_err());
        }
    }

    #[test]
    fn managed_model_hosts_use_only_loopback_and_format_ipv6() {
        assert_eq!(local_engine_address(None).unwrap(), (HOST, HOST));
        assert_eq!(
            local_engine_address(Some("localhost")).unwrap(),
            (HOST, HOST)
        );
        assert_eq!(local_engine_address(Some("::1")).unwrap(), ("::1", "[::1]"));
        for invalid in [
            "0.0.0.0",
            "::",
            "192.0.2.1",
            "localhost.example",
            "127.0.0.1:42",
        ] {
            assert!(local_engine_address(Some(invalid)).is_err());
        }
    }

    #[test]
    fn build_server_args_minimal() {
        let args = build_server_args(&ServerArgs {
            model_path: "/models/m.gguf",
            model_id: "local:contract",
            n_gpu_layers: 33,
            host: "127.0.0.1",
            port: 8080,
            n_ctx: None,
            n_threads: None,
            n_batch: None,
            flash_attn: false,
            top_k: None,
            devices: None,
            kv_offload: true,
            n_cpu_moe: 0,
            kv_cache_type: None,
            jinja: false,
        });
        assert_eq!(
            args,
            vec![
                "-m",
                "/models/m.gguf",
                "--alias",
                "local:contract",
                "-ngl",
                "33",
                // One slot, always: upstream's default is `-1` = auto = four, which is a shared-endpoint
                // choice. See `SERVER_SLOTS`.
                "--parallel",
                "1",
                "--host",
                "127.0.0.1",
                "--port",
                "8080",
                // Always present, always with a value: `--flash-attn` is `[on|off|auto]` in this
                // llama.cpp, and a bare flag eats the next argument. `auto` is llama.cpp's own
                // judgement per backend, which is the right answer when the user has not asked.
                "--flash-attn",
                "auto",
            ]
        );
    }

    #[test]
    fn build_server_args_full() {
        let args = build_server_args(&ServerArgs {
            model_path: "/models/big.gguf",
            model_id: "local:contract",
            n_gpu_layers: 99,
            host: "127.0.0.1",
            port: 9099,
            n_ctx: Some(8192),
            n_threads: Some(12),
            n_batch: Some(512),
            flash_attn: true,
            top_k: Some(40),
            devices: None,
            kv_offload: true,
            n_cpu_moe: 0,
            kv_cache_type: None,
            jinja: false,
        });
        assert_eq!(
            args,
            vec![
                "-m",
                "/models/big.gguf",
                "--alias",
                "local:contract",
                "-ngl",
                "99",
                "--parallel",
                "1",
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
                // The exact pair the old bare flag broke on: `--flash-attn` consumed `--top-k` as its
                // value and llama-server exited with `unknown value for --flash-attn: '--top-k'`.
                "--flash-attn",
                "on",
                "--top-k",
                "40",
            ]
        );
    }

    #[test]
    fn flash_attn_always_carries_a_value_and_never_eats_the_next_flag() {
        let args = build_server_args(&ServerArgs {
            model_path: "/m.gguf",
            model_id: "local:contract",
            n_gpu_layers: 0,
            host: "0.0.0.0",
            port: 8080,
            n_ctx: Some(4096),
            n_threads: None,
            n_batch: None,
            flash_attn: false,
            top_k: None,
            devices: Some("Vulkan1"),
            kv_offload: true,
            n_cpu_moe: 0,
            kv_cache_type: None,
            jinja: false,
        });
        // Off asks for `auto`, not for the feature to be forbidden: llama.cpp decides per backend, and
        // a supervisor second-guessing that per GPU is how a working card ends up without it.
        assert!(args.windows(2).any(|w| w == ["--flash-attn", "auto"]));
        assert!(args.windows(2).any(|w| w == ["--ctx-size", "4096"]));
        assert!(args.windows(2).any(|w| w == ["--device", "none"]));
        // CPU mode wins over a device selection: two `--device` flags would let the
        // last one decide, and the mode is the more explicit of the two.
        assert_eq!(args.iter().filter(|a| *a == "--device").count(), 1);

        // The regression this test exists for. `--flash-attn` declares a `value_hint`, so
        // `common_params_parse` does `check_arg(i); val = argv[++i]` unconditionally — a bare flag
        // consumes whatever follows and llama-server exits with `unknown value for --flash-attn`. So the
        // token after it must never be another flag, and it must never be last.
        for a in [
            build_server_args(&ServerArgs {
                model_path: "/m.gguf",
                model_id: "local:contract",
                n_gpu_layers: 99,
                host: "127.0.0.1",
                port: 8080,
                n_ctx: Some(8192),
                n_threads: Some(8),
                n_batch: Some(2048),
                flash_attn: true,
                top_k: Some(40),
                devices: Some("Vulkan1"),
                kv_offload: false,
                n_cpu_moe: 28,
                kv_cache_type: Some("q8_0"),
                jinja: true,
            }),
            args.clone(),
        ] {
            let at = a
                .iter()
                .position(|x| x == "--flash-attn")
                .expect("--flash-attn is always emitted");
            let value = a.get(at + 1).expect("--flash-attn was the last argument");
            assert!(
                !value.starts_with('-'),
                "--flash-attn would eat {value:?} as its value"
            );
            assert!(
                matches!(value.as_str(), "on" | "off" | "auto"),
                "not a value llama.cpp accepts: {value:?}"
            );
        }
    }

    // ── Which cards a load offloads to (dual-GPU machines) ──────────────────

    #[test]
    fn a_device_selection_is_passed_when_offloading() {
        let args = build_server_args(&ServerArgs {
            model_path: "/m.gguf",
            model_id: "local:contract",
            n_gpu_layers: 99,
            host: "127.0.0.1",
            port: 8080,
            n_ctx: None,
            n_threads: None,
            n_batch: None,
            flash_attn: false,
            top_k: None,
            devices: Some("Vulkan1"),
            kv_offload: true,
            n_cpu_moe: 0,
            kv_cache_type: None,
            jinja: false,
        });
        assert!(args.windows(2).any(|w| w == ["--device", "Vulkan1"]));
        assert!(!args.iter().any(|a| a == "none"));
    }

    #[test]
    fn an_empty_device_selection_is_llamacpp_s_own_default() {
        for list in ["", "   "] {
            let args = build_server_args(&ServerArgs {
                model_path: "/m.gguf",
                model_id: "local:contract",
                n_gpu_layers: 99,
                host: "127.0.0.1",
                port: 8080,
                n_ctx: None,
                n_threads: None,
                n_batch: None,
                flash_attn: false,
                top_k: None,
                devices: Some(list),
                kv_offload: true,
                n_cpu_moe: 0,
                kv_cache_type: None,
                jinja: false,
            });
            assert!(!args.iter().any(|a| a == "--device"), "list {list:?}");
        }
    }

    #[test]
    fn device_list_is_parsed_from_the_engine_s_own_output() {
        // The real thing, from `common_print_available_devices` — an iGPU first, the card the
        // user bought second, which is the ordering that makes the default wrong.
        let devices = parse_devices(
            "Available devices:\n\
             \x20 Vulkan0: AMD Radeon Graphics (512 MiB, 480 MiB free)\n\
             \x20 Vulkan1: AMD Radeon RX 7800 XT (12288 MiB, 12000 MiB free)\n",
        );
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].name, "Vulkan0");
        assert_eq!(devices[0].total_mib, Some(512));
        assert_eq!(devices[1].name, "Vulkan1");
        assert_eq!(devices[1].description, "AMD Radeon RX 7800 XT");
        assert_eq!(devices[1].total_mib, Some(12288));
        assert_eq!(devices[1].free_mib, Some(12000));
    }

    #[test]
    fn a_build_with_no_gpu_backend_lists_nothing() {
        // Exactly what the bundled CPU-only sidecar prints, verified by running it.
        assert!(parse_devices("Available devices:\n  (none)\n").is_empty());
        assert!(parse_devices("").is_empty());
    }

    #[test]
    fn a_bracketed_description_does_not_eat_the_memory_pair() {
        let devices = parse_devices(
            "  CUDA0: NVIDIA GeForce RTX 4070 (compute 8.9) (12282 MiB, 11900 MiB free)",
        );
        assert_eq!(devices.len(), 1);
        assert_eq!(
            devices[0].description,
            "NVIDIA GeForce RTX 4070 (compute 8.9)"
        );
        assert_eq!(devices[0].total_mib, Some(12282));
    }

    #[test]
    fn the_argv_asks_for_one_slot_not_upstream_s_four() {
        // Upstream's `-1` auto default is four slots with `kv_unified`, which sizes the batch
        // allocator's sequence bookkeeping for LLAMA_MAX_SEQ (256). One conversation needs one slot,
        // and the usable context is unchanged because `n_ctx_seq` is `n_ctx / n_seq_max`.
        let args = build_server_args(&ServerArgs {
            model_path: "/m.gguf",
            model_id: "local:contract",
            n_gpu_layers: 99,
            host: "127.0.0.1",
            port: 8080,
            n_ctx: Some(8192),
            n_threads: None,
            n_batch: None,
            flash_attn: false,
            top_k: None,
            devices: None,
            kv_offload: true,
            n_cpu_moe: 0,
            kv_cache_type: None,
            jinja: false,
        });
        let at = args
            .iter()
            .position(|a| a == "--parallel")
            .expect("no --parallel");
        assert_eq!(args[at + 1], "1");
        // The context is still the one that was asked for; the slot count does not divide it away.
        let ctx = args
            .iter()
            .position(|a| a == "--ctx-size")
            .expect("no --ctx-size");
        assert_eq!(args[ctx + 1], "8192");
    }

    #[test]
    fn kv_offload_emits_only_its_negation() {
        // Upstream default is on, so the common case emits nothing — argv a user reads on the Runtime
        // page should not carry a flag restating a default.
        let args = |kv_offload: bool| {
            build_server_args(&ServerArgs {
                model_path: "/m.gguf",
                model_id: "local:contract",
                n_gpu_layers: 99,
                host: "127.0.0.1",
                port: 8080,
                n_ctx: None,
                n_threads: None,
                n_batch: None,
                flash_attn: false,
                top_k: None,
                devices: None,
                kv_offload,
                n_cpu_moe: 0,
                kv_cache_type: None,
                jinja: false,
            })
        };
        assert!(!args(true).iter().any(|a| a.contains("kv-offload")));
        // Off is the case that needs saying: the weights stay on the card and the context does not.
        assert!(args(false).iter().any(|a| a == "--no-kv-offload"));
    }

    #[test]
    fn cpu_moe_is_a_layer_count_not_an_all_or_nothing_switch() {
        let args = |n_cpu_moe: u32| {
            build_server_args(&ServerArgs {
                model_path: "/m.gguf",
                model_id: "local:contract",
                n_gpu_layers: 99,
                host: "127.0.0.1",
                port: 8080,
                n_ctx: None,
                n_threads: None,
                n_batch: None,
                flash_attn: false,
                top_k: None,
                devices: None,
                kv_offload: true,
                n_cpu_moe,
                kv_cache_type: None,
                jinja: false,
            })
        };
        // Off by default: a dense model has no experts to place, and llama.cpp's own default is
        // every expert on the accelerator.
        assert!(!args(0).iter().any(|a| a.contains("cpu-moe")));

        // `--n-cpu-moe <block_count>` is what `--cpu-moe` expands to, so the "all experts to RAM"
        // case needs no sentinel — the UI passes the model's real depth, which `gguf::block_count`
        // now supplies. 28 is Mellum2-12B-A2.5B, the MoE model on the machine this was written on.
        let all = args(28);
        let at = all
            .iter()
            .position(|a| a == "--n-cpu-moe")
            .expect("no --n-cpu-moe");
        assert_eq!(all[at + 1], "28");

        // A partial split is the same flag with a smaller number — the point of expressing it as a
        // count rather than a boolean.
        let half = args(14);
        let at = half
            .iter()
            .position(|a| a == "--n-cpu-moe")
            .expect("no --n-cpu-moe");
        assert_eq!(half[at + 1], "14");

        // Both levers can be in play at once: `-ngl` still decides how many blocks the card holds,
        // and the expert override moves tensors within them.
        assert!(half.windows(2).any(|w| w[0] == "-ngl" && w[1] == "99"));
    }

    #[test]
    fn kv_cache_type_is_allowlisted_at_the_rust_boundary() {
        let args = |kind: Option<&str>, jinja: bool| {
            build_server_args(&ServerArgs {
                model_path: "/m.gguf",
                model_id: "local:contract",
                n_gpu_layers: 99,
                host: "127.0.0.1",
                port: 8080,
                n_ctx: None,
                n_threads: None,
                n_batch: None,
                flash_attn: false,
                top_k: None,
                devices: None,
                kv_offload: true,
                n_cpu_moe: 0,
                kv_cache_type: kind,
                jinja,
            })
        };
        // Absent leaves llama.cpp's f16 — no flag, because restating a default is argv noise.
        assert!(!args(None, false).iter().any(|a| a.contains("cache-type")));

        // Both halves together: they are quantised as a pair in every case anyone has a reason for.
        let q8 = args(Some("q8_0"), false);
        let k = q8
            .iter()
            .position(|a| a == "--cache-type-k")
            .expect("no -ctk");
        let v = q8
            .iter()
            .position(|a| a == "--cache-type-v")
            .expect("no -ctv");
        assert_eq!(q8[k + 1], "q8_0");
        assert_eq!(q8[v + 1], "q8_0");

        // Case-folded, because a hand-edited desktop.json will say Q8_0.
        assert!(args(Some("  Q8_0 "), false).contains(&"q8_0".to_string()));

        // A trust boundary: this value reaches an argv, so an unknown type is DROPPED here rather
        // than passed through for llama-server to reject — and rather than trusted because the UI
        // "only offers valid ones".
        for bad in [
            "",
            "  ",
            "f8",
            "q3_k_m",
            "--jinja",
            "f16; rm -rf /",
            "Q8_0extra",
        ] {
            assert!(
                !args(Some(bad), false)
                    .iter()
                    .any(|a| a.contains("cache-type")),
                "{bad:?} should not have reached the argv"
            );
        }
        // Every type upstream lists is accepted, so the allowlist cannot drift from llama.cpp's.
        for good in KV_CACHE_TYPES {
            assert!(
                args(Some(good), false)
                    .iter()
                    .any(|a| a == "--cache-type-k"),
                "{good}"
            );
        }
    }

    #[test]
    fn jinja_is_on_by_default_against_upstreams_own_default() {
        let args = |jinja: bool| {
            build_server_args(&ServerArgs {
                model_path: "/m.gguf",
                model_id: "local:contract",
                n_gpu_layers: 0,
                host: "127.0.0.1",
                port: 8080,
                n_ctx: None,
                n_threads: None,
                n_batch: None,
                flash_attn: false,
                top_k: None,
                devices: None,
                kv_offload: true,
                n_cpu_moe: 0,
                kv_cache_type: None,
                jinja,
            })
        };
        // The model's real `tokenizer.chat_template` is what makes a tool call parse; llama.cpp
        // defaults this off and uses a built-in approximation, which is how a tool-calling model
        // starts emitting malformed calls.
        assert!(args(true).iter().any(|a| a == "--jinja"));
        assert!(!args(false).iter().any(|a| a == "--jinja"));
    }

    // ── The argv is a contract with a vendored CLI that moves ────────────────
    //
    // Three bugs of one shape have already shipped here, each because `build_server_args` was written
    // against an older `llama-server`:
    //
    //   * `--parallel` was never passed, so upstream's `-1` auto default gave **four** server slots and
    //     sized the batch allocator for `LLAMA_MAX_SEQ` (256) sequences;
    //   * `--no-kv-offload` was believed not to exist, and the UI toggle said so;
    //   * `--flash-attn` stopped being a boolean and became `[on|off|auto]`, so the bare flag ate the
    //     next argument and **every load with it enabled failed before starting**.
    //
    // A one-off audit would rot the next time the submodule is bumped. These two tests read the
    // vendored `common/arg.cpp` and fail instead.

    /// Where the vendored llama.cpp CLI definition lives, or `None` when the submodule is not checked
    /// out.
    ///
    /// `vendor/llama.cpp` is a git submodule, so a fresh clone without `--recurse-submodules` has no
    /// `arg.cpp` at all. These tests skip in that case rather than failing: a missing submodule is a
    /// checkout state, not a drift in our argv, and turning it into a red test would train people to
    /// ignore red.
    fn vendored_arg_cpp() -> Option<String> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../vendor/llama.cpp/common/arg.cpp");
        std::fs::read_to_string(path).ok()
    }

    /// Every flag `build_server_args` can emit, with whether llama.cpp expects a value after it.
    ///
    /// Declared here rather than parsed out of `arg.cpp`, because the interesting assertion is that
    /// *our belief* matches upstream — inferring our belief from upstream would make the test vacuous.
    /// A new flag added to `build_server_args` without an entry here fails
    /// `every_flag_emitted_is_classified`.
    const EMITTED_FLAGS: &[(&str, bool)] = &[
        ("-m", true),
        ("--alias", true),
        ("-ngl", true),
        ("--parallel", true),
        ("--device", true),
        ("--host", true),
        ("--port", true),
        ("--ctx-size", true),
        ("--threads", true),
        ("--batch-size", true),
        ("--flash-attn", true),
        ("--n-cpu-moe", true),
        ("--cache-type-k", true),
        ("--cache-type-v", true),
        ("--top-k", true),
        // The only two that are genuinely bare: both are declared in `arg.cpp` with no value hint, so
        // `common_params_parse` fills the value itself instead of consuming `argv[++i]`.
        ("--no-kv-offload", false),
        ("--jinja", false),
    ];

    /// An argv with every option in play, so each flag has a real neighbour after it.
    fn maximal_argv() -> Vec<String> {
        build_server_args(&ServerArgs {
            model_path: "/models/m.gguf",
            model_id: "local:contract",
            n_gpu_layers: 48,
            host: "127.0.0.1",
            port: 8080,
            n_ctx: Some(8192),
            n_threads: Some(8),
            n_batch: Some(2048),
            flash_attn: true,
            top_k: Some(40),
            devices: Some("Vulkan1"),
            kv_offload: false,
            n_cpu_moe: 28,
            kv_cache_type: Some("q8_0"),
            jinja: true,
        })
    }

    #[test]
    fn every_flag_we_emit_still_exists_in_the_vendored_cli() {
        let Some(source) = vendored_arg_cpp() else {
            eprintln!("skipping: vendor/llama.cpp submodule is not checked out");
            return;
        };
        for (flag, _) in EMITTED_FLAGS {
            // Matched inside its quotes so `--port` cannot be satisfied by `--port-2`, and a mention in
            // a help string or a comment cannot stand in for a declaration.
            let needle = format!("\"{flag}\"");
            assert!(
                source.contains(&needle),
                "{flag} is no longer declared in vendor/llama.cpp/common/arg.cpp — the submodule moved \
                 and build_server_args did not"
            );
        }
    }

    #[test]
    fn a_valued_flag_never_swallows_the_next_flag() {
        // The generalised form of the `--flash-attn` failure. Walks a maximal argv and checks each
        // token against `EMITTED_FLAGS`: a valued flag must be followed by something that is not a
        // flag and is not the end of the vector; a bare flag must be followed by a flag or nothing.
        let argv = maximal_argv();
        let classified: std::collections::HashMap<&str, bool> =
            EMITTED_FLAGS.iter().copied().collect();

        let mut i = 0usize;
        while i < argv.len() {
            let token = argv[i].as_str();
            if !token.starts_with('-') {
                // A value belonging to the flag before it. Reached only when that flag was classified
                // as valued, because the valued branch below skips past its own value.
                panic!("stray value {token:?} at position {i} with no flag before it");
            }
            let takes_value = *classified.get(token).unwrap_or_else(|| {
                panic!(
                    "{token} is emitted by build_server_args but not classified in EMITTED_FLAGS — \
                     add it, and check against arg.cpp whether llama.cpp expects a value after it"
                )
            });
            if takes_value {
                let value = argv
                    .get(i + 1)
                    .unwrap_or_else(|| panic!("{token} expects a value but was the last argument"));
                assert!(
                    !value.starts_with('-'),
                    "{token} would consume {value:?} as its value"
                );
                i += 2;
            } else {
                // Nothing to skip: llama.cpp fills a bare flag's value itself.
                i += 1;
            }
        }
    }

    #[test]
    fn every_flag_emitted_is_classified() {
        // The other direction: a flag added to `build_server_args` and forgotten here would make the
        // walk above panic on the specific argv it happens to appear in. This asserts the whole set at
        // once, over the argv that turns every option on.
        let argv = maximal_argv();
        let known: std::collections::HashSet<&str> =
            EMITTED_FLAGS.iter().map(|(flag, _)| *flag).collect();
        let unknown: Vec<&String> = argv
            .iter()
            .filter(|token| token.starts_with('-') && !known.contains(token.as_str()))
            .collect();
        assert!(
            unknown.is_empty(),
            "unclassified flags in the argv: {unknown:?}"
        );

        // And every classified flag actually appears, so an entry cannot go stale after the code that
        // emitted it was removed.
        for (flag, _) in EMITTED_FLAGS {
            assert!(
                argv.iter().any(|token| token == flag),
                "{flag} is classified but the maximal argv never emits it"
            );
        }
    }

    #[test]
    fn a_stale_device_list_is_reconciled_instead_of_reaching_the_engine() {
        // The failure this closes. A build swapped from ROCm to Vulkan renames every device, so a stored
        // `ROCm0,ROCm1` names nothing the engine has. It used to reach `--device` unchanged and
        // llama-server refused the load with its own "invalid device" — naming a card the user never
        // chose, with no hint that swapping the engine was the cause.
        let vulkan = [dev("Vulkan0", Some(512)), dev("Vulkan1", Some(12288))];
        assert_eq!(
            reconcile_devices(Some("ROCm0,ROCm1"), &vulkan).as_deref(),
            // Falls back to the narrowed default: the discrete card, not the iGPU.
            Some("Vulkan1"),
        );

        // A partly-stale list keeps the half that still exists rather than falling back wholesale — the
        // user's intent survives whatever the engine can still honour.
        assert_eq!(
            reconcile_devices(Some("ROCm0,Vulkan0"), &vulkan).as_deref(),
            Some("Vulkan0"),
        );

        // A list that is entirely current passes through untouched.
        assert_eq!(
            reconcile_devices(Some("Vulkan0,Vulkan1"), &vulkan).as_deref(),
            Some("Vulkan0,Vulkan1"),
        );

        // Order is the engine's, not the stored string's: the flag is read by a human on the Runtime
        // page, and a list that reordered itself per load would be unreadable.
        assert_eq!(
            reconcile_devices(Some("Vulkan1,Vulkan0"), &vulkan).as_deref(),
            Some("Vulkan0,Vulkan1"),
        );
    }

    #[test]
    fn an_unset_selection_still_gets_the_narrowed_default() {
        // Unchanged behaviour, asserted through the new seam so the two jobs cannot drift apart.
        let mixed = [dev("Vulkan0", Some(512)), dev("Vulkan1", Some(12288))];
        assert_eq!(reconcile_devices(None, &mixed).as_deref(), Some("Vulkan1"));
        assert_eq!(
            reconcile_devices(Some("   "), &mixed).as_deref(),
            Some("Vulkan1")
        );

        // A build with no GPU backend enumerates nothing. Both a stale list and an unset one collapse to
        // `None`, which is llama.cpp deciding — exactly what happened before any of this existed.
        assert_eq!(reconcile_devices(Some("ROCm0"), &[]), None);
        assert_eq!(reconcile_devices(None, &[]), None);
    }

    #[test]
    fn reconciling_never_emits_a_device_the_engine_does_not_have() {
        // The invariant behind both cases above: whatever comes out is a subset of what was enumerated.
        // This is what makes "invalid device" unreachable rather than merely unlikely.
        let engine = [
            dev("Vulkan0", Some(512)),
            dev("Vulkan1", None),
            dev("Vulkan2", Some(12288)),
        ];
        let names: Vec<&str> = engine.iter().map(|d| d.name.as_str()).collect();
        for stored in [
            None,
            Some(""),
            Some("ROCm0"),
            Some("Vulkan0"),
            Some("Vulkan9,Vulkan2"),
            Some("Vulkan0,Vulkan1,Vulkan2"),
            Some(",,Vulkan2,,"),
        ] {
            if let Some(list) = reconcile_devices(stored, &engine) {
                for part in list.split(',') {
                    assert!(
                        names.contains(&part),
                        "{stored:?} produced unknown device {part:?}"
                    );
                }
            }
        }
    }

    /// One enumerated device, for the default-narrowing table below.
    fn dev(name: &str, total_mib: Option<u64>) -> EngineDevice {
        EngineDevice {
            name: name.to_string(),
            description: name.to_string(),
            total_mib,
            free_mib: None,
        }
    }

    #[test]
    fn the_default_offload_drops_the_integrated_gpu() {
        // The machine this was written on, and the load it used to break: a 512 MiB Raphael iGPU is
        // device 0, so llama.cpp's own "every device" default puts a share of the weights somewhere
        // they cannot fit. Only the card the user bought survives.
        let list = default_devices(&[dev("Vulkan0", Some(512)), dev("Vulkan1", Some(12288))]);
        assert_eq!(list.as_deref(), Some("Vulkan1"));
    }

    #[test]
    fn a_genuine_multi_card_rig_keeps_every_card() {
        // Two real cards within a factor of two: nothing to narrow, so the default stands and no
        // `--device` is emitted at all.
        assert_eq!(
            default_devices(&[dev("ROCm0", Some(24576)), dev("ROCm1", Some(12288))]),
            None
        );
        // …and neither is one card, or none.
        assert_eq!(default_devices(&[dev("Vulkan0", Some(12288))]), None);
        assert_eq!(default_devices(&[]), None);
    }

    #[test]
    fn a_device_with_no_memory_reading_is_kept_not_dropped() {
        // Upstream has printed rows without the memory suffix before. A card that cannot be judged is
        // not a card to exclude — the alternative is silently refusing to use a working GPU.
        let list = default_devices(&[
            dev("Vulkan0", Some(512)),
            dev("Vulkan1", None),
            dev("Vulkan2", Some(12288)),
        ]);
        assert_eq!(list.as_deref(), Some("Vulkan1,Vulkan2"));
        // Nothing measurable at all: no basis to narrow, so llama.cpp's default stands.
        assert_eq!(
            default_devices(&[dev("Vulkan0", None), dev("Vulkan1", None)]),
            None
        );
    }

    #[test]
    fn the_narrowed_default_is_a_list_build_server_args_accepts() {
        // The two halves have to compose: whatever `default_devices` returns is what reaches `--device`.
        let devices = parse_devices(
            "Available devices:\n\
             \x20 Vulkan0: AMD Radeon Graphics (512 MiB, 480 MiB free)\n\
             \x20 Vulkan1: AMD Radeon RX 7800 XT (12288 MiB, 12000 MiB free)\n",
        );
        let list = default_devices(&devices).expect("the iGPU should have been dropped");
        let args = build_server_args(&ServerArgs {
            model_path: "/m.gguf",
            model_id: "local:contract",
            n_gpu_layers: 99,
            host: "127.0.0.1",
            port: 8080,
            n_ctx: None,
            n_threads: None,
            n_batch: None,
            flash_attn: false,
            top_k: None,
            devices: Some(&list),
            kv_offload: true,
            n_cpu_moe: 0,
            kv_cache_type: None,
            jinja: false,
        });
        let at = args
            .iter()
            .position(|a| a == "--device")
            .expect("no --device");
        assert_eq!(args[at + 1], "Vulkan1");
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

    fn admission_layout() -> crate::gguf::ModelLayout {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.gguf");
        let mut metadata = Vec::new();
        let string = |out: &mut Vec<u8>, s: &str| {
            out.extend((s.len() as u64).to_le_bytes());
            out.extend(s.as_bytes());
        };
        string(&mut metadata, "general.architecture");
        metadata.extend(8u32.to_le_bytes());
        string(&mut metadata, "llama");
        for (key, value) in [
            ("block_count", 32u32),
            ("context_length", 4096),
            ("embedding_length", 4096),
            ("attention.head_count", 32),
            ("attention.head_count_kv", 8),
        ] {
            string(&mut metadata, &format!("llama.{key}"));
            metadata.extend(4u32.to_le_bytes());
            metadata.extend(value.to_le_bytes());
        }
        let mut bytes = b"GGUF".to_vec();
        bytes.extend(3u32.to_le_bytes());
        bytes.extend(1u64.to_le_bytes());
        bytes.extend(6u64.to_le_bytes());
        bytes.extend(metadata);
        string(&mut bytes, "blk.31.attn_q.weight");
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(1024u64.to_le_bytes());
        bytes.extend(0u32.to_le_bytes());
        bytes.extend(0u64.to_le_bytes());
        bytes.resize(bytes.len().div_ceil(32) * 32, 0);
        std::fs::write(&path, &bytes).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(4 * 1024 * 1024 * 1024)
            .unwrap();
        crate::gguf::read_model_layout(&path).unwrap()
    }

    fn admission_profile(free: f64) -> hardware_probe::HardwareProfile {
        hardware_probe::HardwareProfile {
            system_memory_gb: Some(16.0),
            available_memory_gb: Some(free),
            ..Default::default()
        }
    }

    #[test]
    fn admission_uses_selected_device_free_memory_and_rechecks_changed_readings() {
        let layout = admission_layout();
        let found = parse_devices("Vulkan0: Integrated (512 MiB, 256 MiB free)\nVulkan1: Discrete (24576 MiB, 12288 MiB free)");
        let profile = admission_profile(12.0);
        let (small, _, _) = admission_fit(
            &layout,
            &profile,
            Some(&found),
            AdmissionOptions {
                selection: Some("Vulkan0"),
                ngl: 99,
                context: Some(4096),
                kv_offload: true,
                cpu_moe: 0,
                cache: None,
            },
        );
        assert_eq!(
            crate::hardware_fit::classify_fit(small).state,
            crate::hardware_fit::FitState::Exceeds
        );
        assert!(small.vram_is_available);
        let (large, _, _) = admission_fit(
            &layout,
            &profile,
            Some(&found),
            AdmissionOptions {
                selection: Some("Vulkan1"),
                ngl: 99,
                context: Some(4096),
                kv_offload: true,
                cpu_moe: 0,
                cache: None,
            },
        );
        assert_eq!(
            crate::hardware_fit::classify_fit(large).state,
            crate::hardware_fit::FitState::Fits
        );
        let mut changed = found;
        changed[1].free_mib = Some(512);
        let (fresh, _, _) = admission_fit(
            &layout,
            &profile,
            Some(&changed),
            AdmissionOptions {
                selection: Some("Vulkan1"),
                ngl: 99,
                context: Some(4096),
                kv_offload: true,
                cpu_moe: 0,
                cache: None,
            },
        );
        assert_eq!(
            crate::hardware_fit::classify_fit(fresh).state,
            crate::hardware_fit::FitState::Exceeds
        );
    }

    #[test]
    fn cpu_engine_and_cpu_cache_are_checked_against_current_ram() {
        let layout = admission_layout();
        let (cpu, _, _) = admission_fit(
            &layout,
            &admission_profile(4.0),
            Some(&[]),
            AdmissionOptions {
                selection: None,
                ngl: 99,
                context: Some(4096),
                kv_offload: true,
                cpu_moe: 0,
                cache: None,
            },
        );
        assert_eq!(cpu.n_gpu_layers, 0);
        assert_eq!(
            crate::hardware_fit::classify_fit(cpu).state,
            crate::hardware_fit::FitState::Exceeds
        );
        let found = parse_devices("Vulkan1: Discrete (24576 MiB, 12288 MiB free)");
        let (gpu_cache, _, _) = admission_fit(
            &layout,
            &admission_profile(0.1),
            Some(&found),
            AdmissionOptions {
                selection: None,
                ngl: 99,
                context: Some(4096),
                kv_offload: true,
                cpu_moe: 0,
                cache: None,
            },
        );
        let (cpu_cache, _, _) = admission_fit(
            &layout,
            &admission_profile(0.1),
            Some(&found),
            AdmissionOptions {
                selection: None,
                ngl: 99,
                context: Some(4096),
                kv_offload: false,
                cpu_moe: 0,
                cache: None,
            },
        );
        assert_ne!(
            crate::hardware_fit::classify_fit(gpu_cache).state,
            crate::hardware_fit::FitState::Exceeds
        );
        assert_eq!(
            crate::hardware_fit::classify_fit(cpu_cache).state,
            crate::hardware_fit::FitState::Exceeds
        );
    }

    #[tokio::test]
    async fn unload_cancels_requests_before_a_supervisor_exists() {
        let pool = LlamaPool::default();
        let first = pool.begin_request("pending");
        assert!(pool.request_current("pending", first));
        assert!(pool.unload(Some("pending")).await.is_empty());
        assert!(!pool.request_current("pending", first));
        let second = pool.begin_request("pending");
        assert!(pool.request_current("pending", second));
        assert!(!pool.request_current("pending", first));
        pool.unload(None).await;
        assert!(!pool.request_current("pending", second));
    }

    #[tokio::test]
    async fn a_new_request_supersedes_the_old_one_and_cancelled_work_stops_evicting() {
        let pool = LlamaPool::default();
        seed(&pool, "victim-one", 8080);
        seed(&pool, "victim-two", 8081);
        let old = pool.begin_request("incoming");
        let newer = pool.begin_request("incoming");
        assert!(!pool.request_current("incoming", old));
        assert!(pool.request_current("incoming", newer));
        pool.evict_for_request("incoming", newer, "victim-one")
            .await
            .unwrap();
        assert!(
            pool.request_current("incoming", newer),
            "evicting another model does not cancel the incoming request"
        );
        pool.unload(Some("incoming")).await;
        assert!(pool
            .evict_for_request("incoming", newer, "victim-two")
            .await
            .is_err());
        assert_eq!(pool.resident_ids(), ["victim-two"]);
    }

    #[tokio::test]
    async fn replacement_claim_preserves_reloaded_and_cancelled_targets() {
        let pool = LlamaPool::default();
        seed(&pool, "keep-reloaded", 8080);
        seed(&pool, "replace-after-ready", 8081);
        let load = pool.begin_request("incoming");
        let targets = pool.replacement_targets("incoming", load);
        assert_eq!(
            pool.resident_ids().len(),
            2,
            "admission preserves coexisting models"
        );
        let incoming = seed(&pool, "incoming", 8082);
        incoming.status.lock().inference_verified = false;
        assert!(pool.claim_replacements("incoming", load, &targets).is_err());
        assert_eq!(
            pool.resident_ids().len(),
            3,
            "health alone preserves the previous models"
        );
        incoming.status.lock().inference_verified = true;

        let newer = pool.begin_request("keep-reloaded");
        let stopped = pool.claim_replacements("incoming", load, &targets).unwrap();
        assert_eq!(stopped.len(), 1);
        assert_eq!(stopped[0].model_id, "replace-after-ready");
        assert!(pool.request_current("keep-reloaded", newer));
        let reconsidered = pool.replacement_targets("incoming", load);
        pool.unload(Some("incoming")).await;
        assert!(pool
            .claim_replacements("incoming", load, &reconsidered)
            .is_err());
        assert_eq!(pool.resident_ids(), ["keep-reloaded"]);
    }

    #[test]
    fn resident_device_accounting_excludes_allocations_on_other_cards() {
        let pool = LlamaPool::default();
        let sup = seed(&pool, "on-second-card", 8080);
        *sup.memory.lock() = Some(LoadedMemory {
            demand: MemoryDemand {
                ram_gb: 2.0,
                vram_gb: 6.0,
                uncertain: false,
            },
            allocations: vec![("Vulkan1".to_string(), 6.0)],
        });
        let first = parse_devices("Vulkan0: Card (8192 MiB, 8192 MiB free)");
        let footprint = pool.resident_footprints_for("incoming", &first);
        assert_eq!(footprint[0].demand.unwrap().vram_gb, 0.0);
        assert_eq!(footprint[0].demand.unwrap().ram_gb, 2.0);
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
            s.inference_verified = true;
        }
        sup
    }

    #[test]
    fn same_model_reload_publishes_one_endpoint_only_after_verification() {
        let pool = LlamaPool::default();
        let old = seed(&pool, "reload", 8080);
        let ticket = pool.begin_request("reload");
        let staged = pool.stage_reload("reload", ticket).unwrap().unwrap();
        {
            let mut candidate = staged.sup.status.lock();
            *candidate = old.snapshot();
            candidate.port = Some(8081);
            candidate.base_url = Some("http://127.0.0.1:8081".to_owned());
            candidate.inference_verified = false;
        }
        assert_eq!(pool.snapshot().port, Some(8080));
        assert_eq!(pool.snapshot().resident_models.len(), 1);
        assert_eq!(
            pool.taken_ports(),
            taken(&[("reload", 8080), ("reload", 8081)])
        );
        assert!(pool.promote_reload(&staged, ticket, 0, || true).is_err());
        staged.sup.status.lock().inference_verified = true;
        assert!(pool.promote_reload(&staged, ticket, 0, || false).is_err());
        assert_eq!(pool.snapshot().port, Some(8080));
        let retired = pool
            .promote_reload(&staged, ticket, 0, || true)
            .unwrap()
            .unwrap();
        assert!(Arc::ptr_eq(&retired.sup, &old));
        drop(staged);
        assert_eq!(pool.snapshot().port, Some(8081));
        assert_eq!(pool.snapshot().resident_models.len(), 1);
    }

    #[tokio::test]
    async fn same_model_reload_failure_supersession_and_cancellation_preserve_the_original() {
        let pool = LlamaPool::default();
        seed(&pool, "reload", 8080);
        let first = pool.begin_request("reload");
        let candidate = pool.stage_reload("reload", first).unwrap().unwrap();
        candidate.sup.status.lock().set_state(LlamaState::Error);
        drop(candidate);
        assert_eq!(pool.snapshot().port, Some(8080));
        assert_eq!(pool.taken_ports(), taken(&[("reload", 8080)]));

        let second = pool.begin_request("reload");
        let cancelled = pool.stage_reload("reload", second).unwrap().unwrap();
        let third = pool.begin_request("reload");
        assert!(pool.promote_reload(&cancelled, second, 0, || true).is_err());
        let displaced = pool.take_staged("reload", None).unwrap();
        assert!(Arc::ptr_eq(&displaced.sup, &cancelled.sup));
        displaced.sup.reset().await;
        let staged = pool.stage_reload("reload", third).unwrap().unwrap();
        drop(cancelled);
        assert!(pool
            .stop(Some("reload"), true)
            .await
            .contains(&"reload".to_owned()));
        assert!(!pool.request_current("reload", third));
        assert!(pool.promote_reload(&staged, third, 0, || true).is_err());
        assert_eq!(pool.snapshot().port, Some(8080));
        assert_eq!(pool.unload(Some("reload")).await, ["reload"]);
        assert_eq!(pool.snapshot().state, LlamaState::Stopped);
    }

    #[test]
    fn same_model_reload_requires_free_memory_without_eviction() {
        let cpu = FitInputs {
            available_memory_gb: Some(8.0),
            ..FitInputs::default()
        };
        assert!(has_reload_headroom(&cpu, &ResidencyPlan::Admit));
        assert!(!has_reload_headroom(
            &cpu,
            &ResidencyPlan::Evict {
                evict: vec!["reload".to_owned()],
                reason: "pressure".to_owned(),
            }
        ));
        assert!(!has_reload_headroom(
            &FitInputs {
                available_memory_gb: None,
                ..cpu
            },
            &ResidencyPlan::Admit
        ));
        let gpu = FitInputs {
            n_gpu_layers: 1,
            vram_gb: Some(8.0),
            ..cpu
        };
        assert!(!has_reload_headroom(&gpu, &ResidencyPlan::Admit));
        assert!(has_reload_headroom(
            &FitInputs {
                vram_is_available: true,
                ..gpu
            },
            &ResidencyPlan::Admit
        ));
    }

    #[test]
    fn runtime_state_names_primary_and_secondary_resident_model_endpoints() {
        let pool = LlamaPool::default();
        seed(&pool, "local:first", 8080);
        seed(&pool, "local:second", 8081);
        let document = serde_json::to_value(pool.snapshot()).unwrap();
        assert_eq!(document["loaded_model_id"], "local:second");
        assert_eq!(document["base_url"], "http://127.0.0.1:8081");
        assert_eq!(
            document["resident_models"],
            serde_json::json!([
                {"model_id": "local:first", "base_url": "http://127.0.0.1:8080", "state": "ready", "running": true, "inference_verified": true},
                {"model_id": "local:second", "base_url": "http://127.0.0.1:8081", "state": "ready", "running": true, "inference_verified": true}
            ])
        );
    }

    #[test]
    fn runtime_state_refuses_a_resident_without_inference_evidence() {
        let pool = LlamaPool::default();
        let instance = seed(&pool, "local:unverified", 8080);
        instance.status.lock().inference_verified = false;
        let snapshot = pool.snapshot();
        assert!(!snapshot.resident_models[0].running);
        assert!(!snapshot.resident_models[0].inference_verified);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn live_inference_query_refuses_stale_ready_flags_after_child_exit() {
        let pool = LlamaPool::default();
        let resident = seed(&pool, "local:parser", 8080);
        assert!(pool.ready_for_inference().is_empty());
        let child = tokio::process::Command::new("/bin/sleep")
            .arg("10")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        *resident.child.lock() = Some(child);
        let ready = pool.ready_for_inference();
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].model_id, "local:parser");

        let mut child = resident.child.lock().take().unwrap();
        child.kill().await.unwrap();
        *resident.child.lock() = Some(child);
        assert!(pool.snapshot().resident_models[0].inference_verified);
        assert!(pool.ready_for_inference().is_empty());
    }

    #[test]
    fn runtime_state_never_qualifies_a_failed_or_removed_resident_endpoint() {
        let pool = LlamaPool::default();
        seed(&pool, "local:first", 8080);
        let second = seed(&pool, "local:second", 8081);
        {
            let mut status = second.status.lock();
            status.clear_connection();
            status.set_state(LlamaState::Error);
        }
        let document = serde_json::to_value(pool.snapshot()).unwrap();
        assert_eq!(document["resident_models"][1]["state"], "error");
        assert_eq!(document["resident_models"][1]["running"], false);
        assert!(document["resident_models"][1]["base_url"].is_null());
        pool.take_entries(Some("local:second"));
        let document = serde_json::to_value(pool.snapshot()).unwrap();
        assert_eq!(document["loaded_model_id"], "local:first");
        assert_eq!(document["resident_models"].as_array().unwrap().len(), 1);
        pool.take_entries(None);
        let document = serde_json::to_value(pool.snapshot()).unwrap();
        assert_eq!(document["resident_models"], serde_json::json!([]));
        assert_eq!(document["running"], false);
    }

    #[test]
    fn failed_runtime_state_publication_invalidates_the_previous_descriptor() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RUNTIME_STATE_FILENAME);
        std::fs::write(&path, br#"{"running":true,"inference_verified":true}"#).unwrap();
        let error = publish_or_invalidate_runtime_state(&path, || {
            Err(std::io::Error::other("model state storage is full"))
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "model state storage is full");
        assert!(!path.exists());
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
    fn a_model_reloading_reserves_a_fresh_port() {
        let pool = LlamaPool::default();
        seed(&pool, "local:a", 8080);
        seed(&pool, "local:b", 8081);

        assert_eq!(
            plan_port(Some(8080), &pool.taken_ports()),
            PortPlan::Dynamic {
                collided_with: Some("local:a".to_owned())
            }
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
        assert_eq!(pool.taken_ports(), taken(&[("local:slow", 8080)]));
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
        assert!(pool.taken_ports().is_empty());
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

        // `seed` leaves the status without an offload count, so both read as CPU-only — which is the
        // honest default: a model the supervisor never reported layers for is not on the card.
        a.status.lock().n_gpu_layers = Some(48);

        let all = pool.resident_footprints("local:c");
        assert_eq!(
            all.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["local:a", "local:b"]
        );
        assert_eq!(all[0].size_bytes, 4096);
        // Its OWN offload count, not the incoming load's — the whole point of carrying it. A CPU-only
        // resident charged against VRAM is what this replaced.
        assert_eq!(all[0].n_gpu_layers, 48);
        // A 4096-byte file is not a GGUF, so the header read fails and the depth stays absent rather
        // than the footprint being dropped.
        assert_eq!(all[0].block_count, None);
        assert_eq!(all[1].size_bytes, 0, "an unmeasurable file counts as zero");
        assert_eq!(all[1].n_gpu_layers, 0);

        // A model is never weighed against itself: re-loading a resident model
        // replaces its process rather than adding one.
        let without_a = pool.resident_footprints("local:a");
        assert_eq!(
            without_a.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["local:b"]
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
