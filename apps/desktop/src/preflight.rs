//! Preflight — P3 item 18: check the machine *before* the app says it is ready.
//!
//! ## The failure this closes
//!
//! Every one of these conditions used to be discovered by trying to use the app and failing: no
//! inference engine resolved (a bundling regression, or a selected build the user deleted), loopback
//! refused (a corporate firewall, a container with no `lo`), `~/.zoc-studio` unwritable (a read-only
//! home, a full disk), no room for the model about to be downloaded. Each produced its own confusing
//! symptom somewhere else — most often a runtime that sat at `starting` while the supervisor retried a
//! spawn that could never work.
//!
//! So this asks the four questions up front and answers them in one report, with a remedy per row.
//!
//! ## Why `evaluate` is separate from `gather`
//!
//! Because the *judgement* is the part worth testing and the probing is the part that cannot be:
//! "9 GB free is a warning, 0.5 GB is a failure" is a decision, and binding a socket or reading a
//! filesystem is not. So [`gather`] does the I/O and hands [`evaluate`] a plain struct — which is how
//! the thresholds, the ordering and the `ready` verdict are asserted here against fabricated machines
//! rather than against whichever one CI happens to run on. It is the same split
//! `llama_server::resolve_server_binary_with` makes, for the same reason.
//!
//! ## What it deliberately does not do
//!
//! It does not fail on a missing GPU. The bundled `llama-server` is CPU-only, so no VRAM is the
//! *expected* configuration and a red row for it would be a lie told at every launch. Small system RAM
//! is a warning rather than a failure for the same reason: a 3B model runs fine in 8 GB, and refusing
//! to declare the app ready over a number would be the app deciding what the user may attempt.

use std::net::TcpListener;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::llama_server::{resolve_server_binary_public, ServerBinarySource};

/// Below this, writing a model, a log or a checkpoint can fail — so it is a failure, not a warning.
const DISK_FAIL_GB: f64 = 1.0;
/// Below this, the app works but the next model download will not fit.
const DISK_WARN_GB: f64 = 10.0;
/// Below this, a local model of any useful size will swap rather than run.
const MEMORY_WARN_GB: f64 = 8.0;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Pass,
    /// The app works; something the user will hit later does not.
    Warn,
    /// The app cannot do what it claims. `ready` is false while any of these stands.
    Fail,
}

#[derive(Serialize, Clone, Debug)]
pub struct Check {
    pub id: &'static str,
    pub name: &'static str,
    pub outcome: Outcome,
    /// What was actually found, in one sentence. Never a bare code.
    pub detail: String,
    /// What to do about it. `None` only when there is nothing to do.
    pub remedy: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Report {
    /// False while any check failed. This is the claim the shell may not make on its own.
    pub ready: bool,
    pub checks: Vec<Check>,
    pub at: String,
}

/// What the machine answered. Gathered by [`gather`], judged by [`evaluate`].
#[derive(Clone, Debug, Default)]
pub struct Facts {
    /// The engine that would be spawned, and how it was found. `None` means nothing resolved.
    pub engine: Option<(PathBuf, ServerBinarySource)>,
    /// False when the resolved path exists but cannot be executed — a permission bit, not a bundling
    /// bug, and a different remedy.
    pub engine_executable: bool,
    /// Why a loopback listener could not be opened, if it could not.
    pub loopback_error: Option<String>,
    pub state_dir: PathBuf,
    /// Why the state directory could not be written, if it could not.
    pub state_dir_error: Option<String>,
    /// Free space where the state directory lives. `None` when the filesystem is not enumerable.
    pub free_disk_gb: Option<f64>,
    pub system_memory_gb: Option<f64>,
    pub gpu_memory_gb: Option<f64>,
}

fn gb(value: f64) -> String {
    format!("{value:.1} GB")
}

/// The judgement. Pure, ordered worst-cause-first within its own fixed row order.
pub fn evaluate(facts: &Facts) -> Report {
    let checks = vec![
        engine_check(facts),
        loopback_check(facts),
        state_dir_check(facts),
        disk_check(facts),
        memory_check(facts),
    ];
    Report {
        ready: !checks.iter().any(|check| check.outcome == Outcome::Fail),
        checks,
        at: chrono::Utc::now().to_rfc3339(),
    }
}

fn engine_check(facts: &Facts) -> Check {
    let (outcome, detail, remedy) = match &facts.engine {
        None => (
            Outcome::Fail,
            "No llama.cpp server was found: not installed, not bundled beside the app, and not on PATH."
                .to_string(),
            Some("Install a build from Settings → Runtime.".to_string()),
        ),
        Some((path, _)) if !facts.engine_executable => (
            Outcome::Fail,
            format!("{} is present but not executable.", path.display()),
            Some("Restore its execute permission, or reinstall the engine from Settings → Runtime."
                .to_string()),
        ),
        Some((path, ServerBinarySource::Path)) => (
            // A warning, not a pass: it works, and it means the app is running against whatever
            // `llama-server` the shell happens to resolve — which is right for a dev build and wrong
            // for an installed one.
            Outcome::Warn,
            format!("Using {} from PATH rather than a bundled or installed build.", path.display()),
            Some("Expected in a dev build. Install a build from Settings → Runtime to pin it."
                .to_string()),
        ),
        Some((path, source)) => (
            Outcome::Pass,
            format!(
                "{} ({})",
                path.display(),
                match source {
                    ServerBinarySource::Installed => "installed build",
                    ServerBinarySource::Bundled => "bundled with the app",
                    ServerBinarySource::Path => "on PATH",
                }
            ),
            None,
        ),
    };
    Check {
        id: "engine",
        name: "Inference engine",
        outcome,
        detail,
        remedy,
    }
}

fn loopback_check(facts: &Facts) -> Check {
    match &facts.loopback_error {
        // Fail, and the harshest row here: every sidecar, the runtime and the bridge all speak over
        // 127.0.0.1, so this is the condition that leaves the runtime at `starting` forever.
        Some(error) => Check {
            id: "loopback",
            name: "Loopback networking",
            outcome: Outcome::Fail,
            detail: format!("127.0.0.1 could not be listened on: {error}"),
            remedy: Some(
                "Allow Zoc AI to bind local ports. A firewall or container without a loopback \
                 interface blocks the agent runtime entirely."
                    .to_string(),
            ),
        },
        None => Check {
            id: "loopback",
            name: "Loopback networking",
            outcome: Outcome::Pass,
            detail: "A local port can be opened for the sidecars.".to_string(),
            remedy: None,
        },
    }
}

fn state_dir_check(facts: &Facts) -> Check {
    match &facts.state_dir_error {
        Some(error) => Check {
            id: "state-dir",
            name: "Application data",
            outcome: Outcome::Fail,
            detail: format!("{} is not writable: {error}", facts.state_dir.display()),
            remedy: Some(
                "Settings, models, logs and checkpoints all live here. Check its permissions and \
                 that the disk is not full."
                    .to_string(),
            ),
        },
        None => Check {
            id: "state-dir",
            name: "Application data",
            outcome: Outcome::Pass,
            detail: format!("{} is writable.", facts.state_dir.display()),
            remedy: None,
        },
    }
}

fn disk_check(facts: &Facts) -> Check {
    let (outcome, detail, remedy) = match facts.free_disk_gb {
        None => (
            // Unknown, not bad: a filesystem `sysinfo` does not enumerate is common in containers, and
            // a warning for it would train the user to ignore this row.
            Outcome::Pass,
            "Free space could not be determined for this filesystem.".to_string(),
            None,
        ),
        Some(free) if free < DISK_FAIL_GB => (
            Outcome::Fail,
            format!("{} free where application data lives.", gb(free)),
            Some(
                "Free some space: below a gigabyte, writing a log or a checkpoint can fail."
                    .to_string(),
            ),
        ),
        Some(free) if free < DISK_WARN_GB => (
            Outcome::Warn,
            format!("{} free where application data lives.", gb(free)),
            Some(
                "Enough to run, not enough for a model download — most useful weights are 4–20 GB."
                    .to_string(),
            ),
        ),
        Some(free) => (Outcome::Pass, format!("{} free.", gb(free)), None),
    };
    Check {
        id: "disk",
        name: "Disk space",
        outcome,
        detail,
        remedy,
    }
}

fn memory_check(facts: &Facts) -> Check {
    let vram = match facts.gpu_memory_gb {
        // Stated rather than warned about: the bundled engine is CPU-only, so this is the ordinary
        // case and the Hardware page is where offload is decided.
        None => "no GPU memory detected (CPU inference)".to_string(),
        Some(vram) => format!("{} of GPU memory", gb(vram)),
    };
    let (outcome, detail, remedy) = match facts.system_memory_gb {
        None => (
            Outcome::Pass,
            format!("System memory could not be read; {vram}."),
            None,
        ),
        Some(ram) if ram < MEMORY_WARN_GB => (
            Outcome::Warn,
            format!("{} of system memory, {vram}.", gb(ram)),
            Some(
                "Small models only. Settings → Hardware shows what fits before you load it."
                    .to_string(),
            ),
        ),
        Some(ram) => (
            Outcome::Pass,
            format!("{} of system memory, {vram}.", gb(ram)),
            None,
        ),
    };
    Check {
        id: "memory",
        name: "Memory",
        outcome,
        detail,
        remedy,
    }
}

/// Probe the machine. Every failure becomes a `Facts` field rather than an error: a preflight that
/// cannot complete is the one thing worse than a preflight that reports bad news.
pub fn gather() -> Facts {
    let resolved = resolve_server_binary_public();
    let engine_path = resolved.program.clone();
    // `PATH` resolution answers a bare name that does not exist as a file; `Installed` and `Bundled`
    // only ever win by existing, so the metadata check is what separates "found" from "spawnable".
    let metadata = std::fs::metadata(&engine_path);
    let engine = match (&metadata, resolved.source) {
        (Err(_), ServerBinarySource::Path) => None,
        _ => Some((engine_path, resolved.source)),
    };
    let engine_executable = match &metadata {
        Ok(meta) => is_executable(meta),
        // A bare `PATH` name we could not stat: the shell will resolve it or it will not, and claiming
        // it is unexecutable would be a second, wronger failure than the one already reported.
        Err(_) => resolved.source == ServerBinarySource::Path,
    };

    let state_dir = state_dir();
    Facts {
        engine,
        engine_executable,
        loopback_error: TcpListener::bind(("127.0.0.1", 0))
            .err()
            .map(|e| e.to_string()),
        free_disk_gb: hardware_probe::free_disk_gb(&state_dir),
        state_dir_error: probe_writable(&state_dir).err(),
        state_dir,
        system_memory_gb: hardware_probe::probe().system_memory_gb,
        gpu_memory_gb: hardware_probe::probe().gpu_memory_gb,
    }
}

#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    // Windows has no execute bit; a file is enough.
    meta.is_file()
}

/// `~/.zoc-studio`, the one directory every other module derives its paths from.
fn state_dir() -> PathBuf {
    dirs::home_dir()
        .map(|home| home.join(".zoc-studio"))
        .unwrap_or_else(|| PathBuf::from(".zoc-studio"))
}

/// Create the directory and write a probe file into it, so the answer is "writable" rather than
/// "exists" — a read-only home passes an existence check and fails every real write.
pub fn probe_writable(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let probe = dir.join(".preflight-probe");
    std::fs::write(&probe, b"zoc").map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

/// The report, as Settings → Runtime reads it and as the shell logs it at startup.
#[tauri::command]
pub fn preflight() -> Report {
    evaluate(&gather())
}

/// Write the report to the log at startup, one line per row that is not a pass.
///
/// Passes are summarised rather than listed: a log that prints five green lines every launch is a log
/// nobody reads, and the point of this record is that the *next* confusing symptom has its cause
/// written above it.
pub fn log_report(report: &Report) {
    let failed = report
        .checks
        .iter()
        .filter(|check| check.outcome == Outcome::Fail)
        .count();
    tracing::info!(
        ready = report.ready,
        checks = report.checks.len(),
        failed,
        "preflight complete"
    );
    for check in &report.checks {
        match check.outcome {
            Outcome::Fail => {
                tracing::error!(check = check.id, detail = %check.detail, "preflight failed")
            }
            Outcome::Warn => {
                tracing::warn!(check = check.id, detail = %check.detail, "preflight warning")
            }
            Outcome::Pass => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn healthy() -> Facts {
        Facts {
            engine: Some((
                PathBuf::from("/opt/zoc/llama-server"),
                ServerBinarySource::Bundled,
            )),
            engine_executable: true,
            loopback_error: None,
            state_dir: PathBuf::from("/home/u/.zoc-studio"),
            state_dir_error: None,
            free_disk_gb: Some(120.0),
            system_memory_gb: Some(32.0),
            gpu_memory_gb: Some(16.0),
        }
    }

    fn check<'a>(report: &'a Report, id: &str) -> &'a Check {
        report
            .checks
            .iter()
            .find(|c| c.id == id)
            .expect("check present")
    }

    #[test]
    fn a_healthy_machine_is_ready_with_no_warnings() {
        let report = evaluate(&healthy());
        assert!(report.ready);
        assert!(report.checks.iter().all(|c| c.outcome == Outcome::Pass));
    }

    #[test]
    fn a_missing_engine_is_not_ready_and_says_where_to_get_one() {
        let report = evaluate(&Facts {
            engine: None,
            ..healthy()
        });
        assert!(!report.ready);
        assert_eq!(check(&report, "engine").outcome, Outcome::Fail);
        assert!(check(&report, "engine")
            .remedy
            .as_deref()
            .expect("remedy")
            .contains("Settings → Runtime"));
    }

    #[test]
    fn an_unexecutable_engine_fails_differently_from_a_missing_one() {
        let report = evaluate(&Facts {
            engine_executable: false,
            ..healthy()
        });
        assert_eq!(check(&report, "engine").outcome, Outcome::Fail);
        // The path is named, because the remedy is a permission on that file.
        assert!(check(&report, "engine").detail.contains("llama-server"));
    }

    #[test]
    fn a_path_engine_warns_without_blocking_a_dev_build() {
        let report = evaluate(&Facts {
            engine: Some((PathBuf::from("llama-server"), ServerBinarySource::Path)),
            ..healthy()
        });
        assert!(report.ready);
        assert_eq!(check(&report, "engine").outcome, Outcome::Warn);
    }

    #[test]
    fn no_loopback_is_the_failure_that_explains_a_runtime_stuck_at_starting() {
        let report = evaluate(&Facts {
            loopback_error: Some("Permission denied".to_string()),
            ..healthy()
        });
        assert!(!report.ready);
        assert_eq!(check(&report, "loopback").outcome, Outcome::Fail);
    }

    #[test]
    fn an_unwritable_state_dir_is_a_failure_naming_the_directory() {
        let report = evaluate(&Facts {
            state_dir_error: Some("Read-only file system".to_string()),
            ..healthy()
        });
        assert!(!report.ready);
        assert!(check(&report, "state-dir").detail.contains(".zoc-studio"));
    }

    #[test]
    fn disk_thresholds_separate_cannot_run_from_cannot_download() {
        let full = evaluate(&Facts {
            free_disk_gb: Some(0.4),
            ..healthy()
        });
        assert!(!full.ready);
        assert_eq!(check(&full, "disk").outcome, Outcome::Fail);

        let tight = evaluate(&Facts {
            free_disk_gb: Some(6.0),
            ..healthy()
        });
        // Still ready: the app runs, and only the next download does not fit.
        assert!(tight.ready);
        assert_eq!(check(&tight, "disk").outcome, Outcome::Warn);
    }

    #[test]
    fn unknown_free_space_is_not_treated_as_bad_news() {
        let report = evaluate(&Facts {
            free_disk_gb: None,
            ..healthy()
        });
        assert!(report.ready);
        assert_eq!(check(&report, "disk").outcome, Outcome::Pass);
    }

    #[test]
    fn a_machine_with_no_gpu_is_ready() {
        let report = evaluate(&Facts {
            gpu_memory_gb: None,
            ..healthy()
        });
        // The bundled engine is CPU-only, so this is the ordinary machine, not a broken one.
        assert!(report.ready);
        assert_eq!(check(&report, "memory").outcome, Outcome::Pass);
        assert!(check(&report, "memory").detail.contains("CPU inference"));
    }

    #[test]
    fn small_memory_warns_and_still_runs() {
        let report = evaluate(&Facts {
            system_memory_gb: Some(6.0),
            ..healthy()
        });
        assert!(report.ready);
        assert_eq!(check(&report, "memory").outcome, Outcome::Warn);
    }

    #[test]
    fn the_probe_writes_and_cleans_up_after_itself() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("nested").join(".zoc-studio");
        probe_writable(&target).expect("writable");
        assert!(target.is_dir());
        assert!(!target.join(".preflight-probe").exists());
    }

    #[test]
    fn gather_answers_on_this_machine_without_panicking() {
        // The one test of the I/O half: it must complete and produce a judgeable struct wherever CI
        // runs, which is exactly what a preflight that throws would not do.
        let report = evaluate(&gather());
        assert_eq!(report.checks.len(), 5);
    }
}
