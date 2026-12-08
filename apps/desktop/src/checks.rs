//! Validation/check runner (develop.md Phase 5).
//!
//! Runs a *known* checker (never an arbitrary command) inside the workspace and
//! returns its raw output for the frontend to parse with a problem matcher. The
//! `kind` is an allow-listed enum, and the optional `cwd` is validated to stay
//! inside the workspace, so this can't be used to execute arbitrary binaries or
//! escape the workspace.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::workspace::{ensure_within_root, ensure_within_workspace, WorkspaceState};

#[derive(Serialize, Debug, Clone)]
pub struct CheckResult {
    pub kind: String,
    pub stdout: String,
    pub stderr: String,
    /// Process exit code (checkers exit non-zero when they find problems —
    /// that is expected, not an error).
    pub code: i32,
}

/// Map an allow-listed kind to its argv. Returns None for unknown kinds.
fn checker(kind: &str) -> Option<(&'static str, &'static [&'static str])> {
    match kind {
        "tsc" => Some(("tsc", &["--noEmit", "--pretty", "false"])),
        "eslint" => Some(("eslint", &[".", "-f", "stylish", "--no-color"])),
        "ruff" => Some((
            "ruff",
            &[
                "check",
                "--output-format",
                "concise",
                "--no-fix",
                "--no-fix-only",
                "--no-cache",
            ],
        )),
        "cargo" => Some((
            "cargo",
            &[
                "check",
                "--offline",
                "--message-format=short",
                "--color",
                "never",
                "-q",
            ],
        )),
        _ => None,
    }
}

fn checker_command(kind: &str, root: &Path, dir: &Path) -> Result<Command, String> {
    let (bin, args) = checker(kind).ok_or_else(|| format!("Unknown check kind: {kind}"))?;
    let local = match kind {
        "ruff" => Some(if cfg!(windows) {
            ".venv/Scripts/ruff.exe"
        } else {
            ".venv/bin/ruff"
        }),
        "tsc" => Some(if cfg!(windows) {
            "node_modules/.bin/tsc.cmd"
        } else {
            "node_modules/.bin/tsc"
        }),
        "eslint" => Some(if cfg!(windows) {
            "node_modules/.bin/eslint.cmd"
        } else {
            "node_modules/.bin/eslint"
        }),
        _ => None,
    };
    let program = local
        .and_then(|relative| {
            dir.ancestors()
                .take_while(|ancestor| ancestor.starts_with(root))
                .map(|ancestor| ancestor.join(relative))
                .find(|candidate| candidate.is_file())
        })
        .unwrap_or_else(|| PathBuf::from(bin));
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(dir)
        .env("NO_COLOR", "1")
        .env_remove("FORCE_COLOR");
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn checker_uses_nearest_project_installation_without_looking_above_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let nested = root.join("packages/client");
        fs::create_dir_all(&nested).unwrap();
        let relative = if cfg!(windows) {
            "node_modules/.bin/tsc.cmd"
        } else {
            "node_modules/.bin/tsc"
        };
        for base in [temp.path(), &root, &nested] {
            let path = base.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, []).unwrap();
        }
        assert_eq!(
            checker_command("tsc", &root, &nested)
                .unwrap()
                .get_program(),
            nested.join(relative)
        );
        fs::remove_file(nested.join(relative)).unwrap();
        assert_eq!(
            checker_command("tsc", &root, &nested)
                .unwrap()
                .get_program(),
            root.join(relative)
        );
        fs::remove_file(root.join(relative)).unwrap();
        assert_eq!(
            checker_command("tsc", &root, &nested)
                .unwrap()
                .get_program(),
            "tsc"
        );
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "integration: requires the workspace Ruff installation or Ruff on PATH"]
    fn ruff_project_checker_produces_locations_without_applying_project_fixes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let project_tool = root.join(".venv/bin/ruff");
        fs::create_dir_all(project_tool.parent().unwrap()).unwrap();
        let checkout_tool = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.venv/bin/ruff");
        let binary = if checkout_tool.is_file() {
            checkout_tool.canonicalize().unwrap()
        } else {
            let found = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .map(|dir| dir.join("ruff"))
                .find(|path| path.is_file());
            found.expect("Install the workspace Python dependencies or put Ruff on PATH.")
        };
        std::os::unix::fs::symlink(binary, &project_tool).unwrap();
        fs::write(
            root.join("ruff.toml"),
            "fix = true\nfix-only = true\noutput-format = \"full\"\n",
        )
        .unwrap();
        let source = root.join("sample.py");
        fs::write(&source, "import sys\n").unwrap();
        let checked = checker_command("ruff", root, root)
            .unwrap()
            .output()
            .unwrap();
        assert_eq!(checked.status.code(), Some(1));
        assert!(String::from_utf8(checked.stdout)
            .unwrap()
            .contains("sample.py:1:8: F401"));
        assert_eq!(fs::read_to_string(source).unwrap(), "import sys\n");
    }
}

#[tauri::command]
pub async fn run_check(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    kind: String,
    cwd: Option<String>,
    expected_workspace_root: String,
) -> Result<CheckResult, String> {
    let root = workspace
        .get()
        .ok_or_else(|| "Open a workspace before running checks.".to_string())?;
    if Path::new(&expected_workspace_root)
        .canonicalize()
        .map_err(|error| error.to_string())?
        != root
    {
        return Err("The workspace changed. Run the check in the current workspace.".into());
    }
    let dir = match cwd.as_deref().filter(|value| !value.trim().is_empty()) {
        Some(path) => ensure_within_root(&root, Path::new(path))?,
        None => root.clone(),
    };
    let mut command = checker_command(&kind, &root, &dir)?;
    let out = tokio::task::spawn_blocking(move || {
        zoc_studio_hotpath::process::run(&mut command, Duration::from_secs(300))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("Could not start the {kind} checker. Check its local installation and working directory: {e}"))?;
    if out.stdout_truncated || out.stderr_truncated {
        return Err(format!(
            "The {kind} diagnostic output was incomplete. Narrow the check and run it again."
        ));
    }
    if out.timed_out {
        return Err(format!("The {kind} check timed out after 300 seconds."));
    }

    Ok(CheckResult {
        kind,
        stdout: out.stdout,
        stderr: out.stderr,
        code: out.status_code.unwrap_or(-1),
    })
}

#[derive(Serialize, Debug, Clone)]
pub struct TaskResult {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

/// Run a user-defined task command inside the workspace. The command comes from
/// the project's own tasks.json / package scripts / manifests (i.e. the user's
/// own config), and the working directory is validated to stay inside the
/// workspace. Output and process lifetime are bounded; execution runs off the webview thread.
#[tauri::command]
pub async fn run_task(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
) -> Result<TaskResult, String> {
    if command.trim().is_empty() {
        return Err("task command is empty".into());
    }
    let dir = match &cwd {
        Some(rel) if !rel.trim().is_empty() => ensure_within_workspace(&workspace, Path::new(rel))?,
        _ => workspace
            .get()
            .ok_or_else(|| "no workspace root configured".to_string())?,
    };
    let out = tokio::task::spawn_blocking(move || {
        let mut process = Command::new(&command);
        process.args(&args).current_dir(&dir);
        zoc_studio_hotpath::process::run(&mut process, Duration::from_secs(900))
            .map_err(|e| format!("could not run {command}: {e}"))
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(TaskResult {
        stdout: out.stdout,
        stderr: if out.timed_out {
            format!("{}\nTask timed out after 900 seconds.", out.stderr)
        } else {
            out.stderr
        },
        code: if out.timed_out {
            124
        } else {
            out.status_code.unwrap_or(-1)
        },
    })
}

// ── Devtools (Settings → Developer) ────────────────────────────────────────
//
// Lives here rather than in a module of its own because it is one command with no state: `checks.rs`
// is already the home for "small things the Developer surface invokes".

/// Open or close the webview inspector.
///
/// A real control, not a debug convenience, and that took one line in `Cargo.toml`: `open_devtools`
/// exists only under `debug_assertions` *or* tauri's `devtools` feature, so a release build could not
/// call it and Settings → Developer shipped the toggle disabled with a tooltip blaming a capability
/// that does not exist (the real permission is `core:webview:allow-internal-toggle-devtools`, and it
/// gates Tauri's own context-menu path rather than this one). Enabling the feature — which pulls in no
/// new crate — makes the inspector reachable in the shipped app, which is where a user debugging their
/// own agent actually needs it.
///
/// Returns the state it left the window in, so the renderer's switch reflects what happened rather
/// than what it asked for.
#[tauri::command]
pub fn toggle_devtools<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    open: bool,
) -> Result<bool, String> {
    use tauri::Manager;
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "no main window".to_string())?;
    if open {
        window.open_devtools();
    } else {
        window.close_devtools();
    }
    Ok(window.is_devtools_open())
}

/// Is the inspector open right now? Read on mount so the switch starts in the right position.
#[tauri::command]
pub fn devtools_open<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<bool, String> {
    use tauri::Manager;
    Ok(app
        .get_webview_window("main")
        .ok_or_else(|| "no main window".to_string())?
        .is_devtools_open())
}
