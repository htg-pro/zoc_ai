//! Source control commands (develop.md Phase 4).
//!
//! Thin, workspace-scoped wrappers over the `git` CLI. We shell out rather than
//! link libgit2 to keep the dependency surface small and behavior identical to
//! the user's own git. Every command runs with `current_dir` = the active
//! workspace root, and any file paths the renderer supplies are validated with
//! `ensure_within_workspace` before they reach git.
//!
//! ## Repository guard (R14.1–R14.5)
//!
//! Every `#[tauri::command]` routes through [`git_guarded`], whose first git
//! invocation is always `rev-parse --is-inside-work-tree`. When the workspace
//! is not a repository no further subcommand runs and the caller receives a
//! typed [`GitError::NotARepository`]; a non-zero subcommand yields a typed
//! [`GitError::CommandFailed`] carrying the subcommand name and captured
//! output. The guard is generic over a [`GitRunner`] so its invocation order
//! and count are property-tested with a recording runner and no real repo.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::workspace::{ensure_within_workspace, WorkspaceState};
pub(crate) mod github;
mod workspace_ops;
use workspace_ops::{GitConflictPreview, GitLocalBranch};

/// Typed git failure (R14.2, R14.4). Serialized as a tagged object so the
/// frontend can switch on `kind` and route `command-failed.output` to the Logs
/// panel without ever rendering raw stderr in the chat (R14.5).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum GitError {
    /// R14.2 — the workspace is not inside a git repository; no subcommand ran.
    NotARepository { root: String },
    /// No workspace root is configured, so no operation is possible.
    NoWorkspace,
    /// R14.4 — a subcommand exited non-zero; carries the subcommand and stderr.
    CommandFailed { subcommand: String, output: String },
    /// The `git` binary could not be executed at all (not on PATH).
    GitUnavailable { detail: String },
}

#[derive(Serialize, Debug, Clone)]
pub struct GitEntry {
    pub path: String,
    pub x: String,
    pub y: String,
    pub label: String,
}

#[derive(Serialize, Debug, Clone, Default)]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: i32,
    pub behind: i32,
    pub staged: Vec<GitEntry>,
    pub unstaged: Vec<GitEntry>,
    pub untracked: Vec<GitEntry>,
    pub conflicts: Vec<GitEntry>,
}

#[derive(Serialize, Debug)]
pub struct GitWorkspaceSnapshot {
    pub workspace_root: String,
    pub status: GitStatus,
    pub token: String,
    pub supported_actions: Vec<String>,
    pub branches: Vec<GitLocalBranch>,
    pub operation: Option<String>,
    pub conflict_files: Vec<GitConflictPreview>,
}

#[derive(Deserialize, Debug)]
pub struct GitWorkspaceAction {
    pub workspace_root: String,
    pub expected_token: String,
    pub operation: String,
    pub paths: Vec<String>,
    pub message: Option<String>,
    pub branch: Option<String>,
    pub resolution: Option<String>,
    pub content: Option<String>,
}

static CHECKED_GIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn git_snapshot(root: &Path) -> Result<GitWorkspaceSnapshot, GitError> {
    use std::io::Read;
    let runner = SystemGitRunner;
    ensure_repository(&runner, root)?;
    let raw = runner.run(
        root,
        &[
            "status",
            "--porcelain=v1",
            "--branch",
            "-z",
            "--untracked-files=all",
        ],
    )?;
    let mut status = parse_status(&raw);
    status.is_repo = true;
    let mut digest = Sha256::new();
    digest.update(root.to_string_lossy().as_bytes());
    digest.update(raw.as_bytes());
    for args in [
        &["diff", "--binary", "--no-ext-diff", "--no-textconv"][..],
        &[
            "diff",
            "--cached",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
        ][..],
    ] {
        digest.update(runner.run(root, args)?.as_bytes());
    }
    let head = runner.run(root, &["rev-parse", "--verify", "HEAD"]);
    match head {
        Ok(value) => digest.update(value.as_bytes()),
        Err(GitError::CommandFailed { .. }) => digest.update(b"unborn"),
        Err(error) => return Err(error),
    }
    for entry in &status.untracked {
        let path = crate::workspace::ensure_within_root(root, Path::new(&entry.path)).map_err(
            |output| GitError::CommandFailed {
                subcommand: "status".into(),
                output,
            },
        )?;
        let mut file = std::fs::File::open(path).map_err(|error| GitError::CommandFailed {
            subcommand: "status".into(),
            output: error.to_string(),
        })?;
        let mut chunk = [0u8; 65536];
        loop {
            let read = file
                .read(&mut chunk)
                .map_err(|error| GitError::CommandFailed {
                    subcommand: "status".into(),
                    output: error.to_string(),
                })?;
            if read == 0 {
                break;
            }
            digest.update(&chunk[..read]);
        }
    }
    let extras = workspace_ops::extras(root, &status)?;
    digest.update(extras.identity.as_bytes());
    let mut supported_actions = ["git.stage", "git.unstage", "git.discard", "git.commit"]
        .into_iter()
        .map(str::to_string)
        .collect::<Vec<_>>();
    if extras.operation.is_none() {
        supported_actions.extend(["git.branch-create", "git.branch-switch"].map(str::to_string));
    }
    if !status.conflicts.is_empty() {
        supported_actions.push("git.resolve".into());
    }
    if extras.operation.as_deref() == Some("merge") {
        supported_actions.push("git.abort".into());
    } else if extras.operation.is_some() {
        supported_actions.retain(|action| action != "git.commit");
    }
    Ok(GitWorkspaceSnapshot {
        workspace_root: root.to_string_lossy().into_owned(),
        status,
        token: format!("sha256:{:x}", digest.finalize()),
        supported_actions,
        branches: extras.branches,
        operation: extras.operation,
        conflict_files: extras.conflicts,
    })
}

fn checked_git_root(workspace: &WorkspaceState, expected: &str) -> Result<PathBuf, GitError> {
    let root = workspace.get().ok_or(GitError::NoWorkspace)?;
    if std::fs::canonicalize(expected).map_err(|error| GitError::CommandFailed {
        subcommand: "status".into(),
        output: error.to_string(),
    })? != root
    {
        return Err(GitError::CommandFailed {
            subcommand: "status".into(),
            output: "The workspace changed. Refresh Git before acting.".into(),
        });
    }
    Ok(root)
}

#[tauri::command]
pub fn git_workspace_snapshot(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    workspace_root: String,
) -> Result<GitWorkspaceSnapshot, GitError> {
    let _lock = CHECKED_GIT_LOCK
        .lock()
        .map_err(|_| GitError::GitUnavailable {
            detail: "Git action lock failed.".into(),
        })?;
    git_snapshot(&checked_git_root(&workspace, &workspace_root)?)
}

#[tauri::command]
pub fn git_workspace_action(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    checkpoints: tauri::State<'_, Arc<zoc_studio_hotpath::checkpoint::CheckpointStore>>,
    args: GitWorkspaceAction,
) -> Result<String, GitError> {
    let _lock = CHECKED_GIT_LOCK
        .lock()
        .map_err(|_| GitError::GitUnavailable {
            detail: "Git action lock failed.".into(),
        })?;
    checked_git_action(&workspace, &checkpoints, args)
}

fn checked_git_action(
    workspace: &WorkspaceState,
    checkpoints: &zoc_studio_hotpath::checkpoint::CheckpointStore,
    args: GitWorkspaceAction,
) -> Result<String, GitError> {
    let root = checked_git_root(workspace, &args.workspace_root)?;
    let root_guard = workspace.root.lock();
    if root_guard.as_ref() != Some(&root) {
        return Err(GitError::CommandFailed {
            subcommand: "git".into(),
            output: "The workspace changed before the Git action.".into(),
        });
    }
    let _documents = crate::fs_commands::DOCUMENT_IO.lock();
    let snapshot = git_snapshot(&root)?;
    let invalid = |output: &str| GitError::CommandFailed {
        subcommand: "workspace-git".into(),
        output: output.into(),
    };
    if snapshot.token != args.expected_token {
        return Err(invalid("Git changed after review. Refresh before acting."));
    }
    let runner = SystemGitRunner;
    if ["branch-create", "branch-switch", "resolve", "abort"].contains(&args.operation.as_str()) {
        return workspace_ops::act(&root, checkpoints, &snapshot, &args);
    }
    if args.operation == "commit" {
        if snapshot.operation.is_some() && snapshot.operation.as_deref() != Some("merge") {
            return Err(invalid(
                "Complete this Git operation in your Git client before committing.",
            ));
        }
        if !snapshot.status.conflicts.is_empty() {
            return Err(invalid("Resolve Git conflicts before committing."));
        }
        if snapshot.status.staged.is_empty() && snapshot.operation.as_deref() != Some("merge") {
            return Err(invalid("Stage files before committing."));
        }
        let message = args
            .message
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| invalid("Enter a commit message."))?;
        runner.run(&root, &["commit", "-m", message])?;
        return runner
            .run(&root, &["rev-parse", "HEAD"])
            .map(|hash| format!("Committed {}.", hash.trim()));
    }
    if args.paths.is_empty() {
        return Err(invalid("Select files before acting."));
    }
    let allowed: Vec<&GitEntry> = match args.operation.as_str() {
        "stage" => snapshot
            .status
            .unstaged
            .iter()
            .chain(snapshot.status.untracked.iter())
            .collect(),
        "unstage" => snapshot.status.staged.iter().collect(),
        "discard" => snapshot
            .status
            .unstaged
            .iter()
            .filter(|entry| entry.x == " ")
            .collect(),
        _ => return Err(invalid("Unsupported Git action.")),
    };
    if args
        .paths
        .iter()
        .any(|path| !allowed.iter().any(|entry| &entry.path == path))
    {
        return Err(invalid(
            "The selected files are unavailable for this action.",
        ));
    }
    let paths: Vec<String> = args
        .paths
        .iter()
        .map(|path| {
            crate::workspace::ensure_within_root(&root, Path::new(path))
                .map(|path| path.to_string_lossy().into_owned())
                .map_err(|error| invalid(&error))
        })
        .collect::<Result<_, _>>()?;
    let recovery = if args.operation == "discard" {
        let changes: Vec<_> = args
            .paths
            .iter()
            .map(|path| zoc_studio_hotpath::checkpoint::PlannedChange {
                path: path.clone(),
                action: "modify".into(),
                source_path: None,
            })
            .collect();
        Some(
            checkpoints
                .capture(&root, "user-git-discard", "Git discard", None, &changes)
                .map_err(|error| invalid(&error.to_string()))?
                .id,
        )
    } else {
        None
    };
    let mut command = match args.operation.as_str() {
        "stage" => vec!["add", "--"],
        "unstage" => {
            if runner
                .run(&root, &["rev-parse", "--verify", "HEAD"])
                .is_ok()
            {
                vec!["restore", "--staged", "--"]
            } else {
                vec!["rm", "--cached", "--"]
            }
        }
        "discard" => vec!["restore", "--worktree", "--"],
        _ => unreachable!(),
    };
    command.extend(paths.iter().map(String::as_str));
    runner.run(&root, &command)?;
    Ok(format!(
        "{} completed for {} files.{}",
        args.operation,
        paths.len(),
        recovery
            .map(|id| format!(" Recovery checkpoint: {id}."))
            .unwrap_or_default()
    ))
}

#[derive(Serialize, Debug, Clone)]
pub struct GitBranch {
    pub name: String,
    pub current: bool,
}

#[derive(Serialize, Debug, Clone)]
pub struct GitCommit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub email: String,
    pub timestamp: i64,
    pub subject: String,
}

#[derive(Serialize, Debug, Clone)]
pub struct BlameLine {
    pub line: usize,
    pub sha: String,
    pub author: String,
    pub summary: String,
}

/// Abstraction over invoking `git`, so the guard's invocation order and count
/// can be property-tested with a recording runner and no real repository.
///
/// `pub(crate)` for [`crate::worktree`], which needs the same abstraction for the
/// same reason and must not grow a second one: two runners would be two places a
/// confinement or a `--force` could be reviewed.
pub(crate) trait GitRunner {
    /// Run `git <args>` in `root`. Returns stdout on success, a typed error on
    /// failure. A non-zero exit is reported as [`GitError::CommandFailed`];
    /// the guard translates a failing `rev-parse` into `NotARepository`.
    fn run(&self, root: &Path, args: &[&str]) -> Result<String, GitError>;

    fn add_worktree(
        &self,
        root: &Path,
        branch: &str,
        path: &str,
        base: &str,
    ) -> Result<(), GitError> {
        self.run(root, &["worktree", "add", "-b", branch, path, base])
            .map(|_| ())
    }
}

/// The production runner: shells out to the user's own `git`.
pub(crate) struct SystemGitRunner;

pub(crate) const GIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

impl SystemGitRunner {
    fn run_with_timeout(
        &self,
        root: &Path,
        args: &[&str],
        timeout: Duration,
    ) -> Result<String, GitError> {
        self.run_bytes_with_timeout(
            root,
            args,
            timeout,
            zoc_studio_hotpath::process::OUTPUT_LIMIT_BYTES,
        )
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }

    pub(crate) fn run_bytes(
        &self,
        root: &Path,
        args: &[&str],
        output_limit: usize,
    ) -> Result<Vec<u8>, GitError> {
        self.run_bytes_with_timeout(root, args, GIT_COMMAND_TIMEOUT, output_limit)
    }

    fn run_bytes_with_timeout(
        &self,
        root: &Path,
        args: &[&str],
        timeout: Duration,
        output_limit: usize,
    ) -> Result<Vec<u8>, GitError> {
        let mut command = Command::new("git");
        command.current_dir(root).args(args);
        captured_git(
            &mut command,
            args.first().copied().unwrap_or(""),
            timeout,
            output_limit,
            &[0],
        )
    }
}

pub(crate) fn captured_git(
    command: &mut Command,
    subcommand: &str,
    timeout: Duration,
    output_limit: usize,
    accepted: &[i32],
) -> Result<Vec<u8>, GitError> {
    let out =
        zoc_studio_hotpath::process::run_bytes(command, timeout, output_limit).map_err(|e| {
            GitError::GitUnavailable {
                detail: format!("git could not start or capture its output: {e}"),
            }
        })?;
    let failure = if out.timed_out {
        Some(format!(
                "git {subcommand} exceeded its {} ms deadline; its process tree was stopped. Check repository hooks or retry the operation.",
                timeout.as_millis(),
            ))
    } else if out.stdout_truncated || out.stderr_truncated {
        Some(format!(
                "git {subcommand} output exceeded the {} byte per-stream capture limit or could not be captured completely. No partial result was accepted.",
                output_limit,
            ))
    } else if !out.status_code.is_some_and(|code| accepted.contains(&code)) {
        Some(format!("git {subcommand} failed"))
    } else {
        None
    };
    if let Some(reason) = failure {
        let stderr_text = String::from_utf8_lossy(&out.stderr);
        let stderr = stderr_text.trim();
        let output = if stderr.is_empty() {
            reason
        } else if !out.timed_out && !out.stdout_truncated && !out.stderr_truncated {
            stderr.to_owned()
        } else {
            format!("{reason}\n{stderr}")
        };
        Err(GitError::CommandFailed {
            subcommand: subcommand.to_string(),
            output,
        })
    } else {
        Ok(out.stdout)
    }
}

impl GitRunner for SystemGitRunner {
    fn run(&self, root: &Path, args: &[&str]) -> Result<String, GitError> {
        self.run_with_timeout(root, args, GIT_COMMAND_TIMEOUT)
    }
}

/// R14.1 — the repository check, always the first git invocation of a guarded
/// operation. A failing or non-`true` `rev-parse` becomes `NotARepository`
/// (R14.2); a runner that could not execute git at all propagates as
/// `GitUnavailable`.
pub(crate) fn ensure_repository<R: GitRunner>(runner: &R, root: &Path) -> Result<(), GitError> {
    match runner.run(root, &["rev-parse", "--is-inside-work-tree"]) {
        Ok(out) if out.trim() == "true" => Ok(()),
        Ok(_) => Err(GitError::NotARepository {
            root: root.display().to_string(),
        }),
        Err(GitError::CommandFailed { .. }) => Err(GitError::NotARepository {
            root: root.display().to_string(),
        }),
        Err(other) => Err(other),
    }
}

/// The guarded runner: refuses without a workspace, checks the repository
/// first, then runs the requested subcommand. Generic over the runner so tests
/// can assert order and count.
fn git_guarded_with<R: GitRunner>(
    runner: &R,
    root: Option<PathBuf>,
    args: &[&str],
) -> Result<String, GitError> {
    let root = root.ok_or(GitError::NoWorkspace)?;
    ensure_repository(runner, &root)?;
    runner.run(&root, args)
}

/// R14.1 — every git operation goes through here, and the repository check is
/// always the first invocation. Replaces the old ad-hoc `rev-parse` check in
/// `git_status` so no command can bypass the guard.
fn git_guarded(workspace: &WorkspaceState, args: &[&str]) -> Result<String, GitError> {
    git_guarded_with(&SystemGitRunner, workspace.get(), args)
}

/// Validate each renderer-supplied path and return absolute strings safe to
/// pass to git after `--`. A path escaping the workspace is refused before any
/// git subcommand runs; the confinement message is developer-facing (routed to
/// Logs via `CommandFailed.output`, never rendered in chat — R14.5).
fn safe_paths(
    workspace: &WorkspaceState,
    subcommand: &str,
    paths: &[String],
) -> Result<Vec<String>, GitError> {
    let mut out = Vec::with_capacity(paths.len());
    for p in paths {
        let resolved = ensure_within_workspace(workspace, Path::new(p)).map_err(|output| {
            GitError::CommandFailed {
                subcommand: subcommand.to_string(),
                output,
            }
        })?;
        out.push(resolved.to_string_lossy().into_owned());
    }
    Ok(out)
}

fn label_for(x: char, y: char) -> String {
    if x == '?' && y == '?' {
        return "Untracked".into();
    }
    if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
        return "Conflict".into();
    }
    let c = if x != ' ' && x != '?' { x } else { y };
    match c {
        'M' => "Modified",
        'A' => "Added",
        'D' => "Deleted",
        'R' => "Renamed",
        'C' => "Copied",
        'T' => "Type changed",
        _ => "Changed",
    }
    .to_string()
}

fn is_conflict(x: char, y: char) -> bool {
    matches!((x, y), ('D', 'D') | ('A', 'A') | ('U', _) | (_, 'U'))
}

fn parse_branch_header(line: &str, status: &mut GitStatus) {
    // Forms: "## main", "## main...origin/main [ahead 1, behind 2]",
    //        "## HEAD (no branch)".
    let rest = line.trim_start_matches("## ").trim();
    if rest.starts_with("HEAD (no branch)") {
        status.branch = None;
        return;
    }
    let (branch_part, track_part) = match rest.find(" [") {
        Some(i) => (&rest[..i], &rest[i + 2..rest.len().saturating_sub(1)]),
        None => (rest, ""),
    };
    if let Some(i) = branch_part.find("...") {
        status.branch = Some(branch_part[..i].to_string());
        status.upstream = Some(branch_part[i + 3..].to_string());
    } else {
        status.branch = Some(branch_part.to_string());
    }
    for token in track_part.split(", ") {
        if let Some(n) = token.strip_prefix("ahead ") {
            status.ahead = n.trim().parse().unwrap_or(0);
        } else if let Some(n) = token.strip_prefix("behind ") {
            status.behind = n.trim().parse().unwrap_or(0);
        }
    }
}

/// Full working-tree status, grouped into staged / unstaged / untracked /
/// conflicts. Routes through the guard, so a non-repository workspace returns a
/// typed [`GitError::NotARepository`] (R14.2, R14.3) rather than a synthetic
/// `is_repo: false` — the surface renders the non-repo state from the typed
/// error and hides git-dependent controls.
#[tauri::command]
pub fn git_status(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    _root: Option<String>,
) -> Result<GitStatus, GitError> {
    let raw = git_guarded(&workspace, &["status", "--porcelain=v1", "--branch", "-z"])?;
    let mut status = parse_status(&raw);
    status.is_repo = true;
    Ok(status)
}

/// Parse `git status --porcelain=v1 --branch -z` output into grouped lists.
/// Pure so it can be unit-tested without a git repo.
pub fn parse_status(raw: &str) -> GitStatus {
    let mut status = GitStatus::default();
    let mut parts = raw.split('\0');
    while let Some(record) = parts.next() {
        if record.is_empty() {
            continue;
        }
        if let Some(rest) = record.strip_prefix("## ") {
            parse_branch_header(&format!("## {rest}"), &mut status);
            continue;
        }
        if record.len() < 3 {
            continue;
        }
        let bytes: Vec<char> = record.chars().collect();
        let x = bytes[0];
        let y = bytes[1];
        let path: String = record[3..].to_string();
        // A rename record is followed by the original path (consume + ignore).
        if x == 'R' || x == 'C' {
            let _ = parts.next();
        }
        let entry = GitEntry {
            path,
            x: x.to_string(),
            y: y.to_string(),
            label: label_for(x, y),
        };
        if x == '?' && y == '?' {
            status.untracked.push(entry);
        } else if is_conflict(x, y) {
            status.conflicts.push(entry);
        } else {
            if x != ' ' {
                status.staged.push(entry.clone());
            }
            if y != ' ' {
                status.unstaged.push(entry);
            }
        }
    }
    status
}

#[tauri::command]
pub fn git_diff(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
    staged: bool,
) -> Result<String, GitError> {
    let abs = safe_paths(&workspace, "diff", std::slice::from_ref(&path))?;
    let mut args = vec!["diff"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(&abs[0]);
    git_guarded(&workspace, &args)
}

#[tauri::command]
pub fn git_stage(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    paths: Vec<String>,
) -> Result<(), GitError> {
    let abs = safe_paths(&workspace, "add", &paths)?;
    let mut args = vec!["add", "--"];
    args.extend(abs.iter().map(String::as_str));
    git_guarded(&workspace, &args).map(|_| ())
}

#[tauri::command]
pub fn git_unstage(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    paths: Vec<String>,
) -> Result<(), GitError> {
    let abs = safe_paths(&workspace, "reset", &paths)?;
    let mut args = vec!["reset", "-q", "HEAD", "--"];
    args.extend(abs.iter().map(String::as_str));
    git_guarded(&workspace, &args).map(|_| ())
}

/// Discard worktree changes for tracked files (destructive — the UI confirms).
#[tauri::command]
pub fn git_discard(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    paths: Vec<String>,
) -> Result<(), GitError> {
    let abs = safe_paths(&workspace, "checkout", &paths)?;
    let mut args = vec!["checkout", "--"];
    args.extend(abs.iter().map(String::as_str));
    git_guarded(&workspace, &args).map(|_| ())
}

#[tauri::command]
pub fn git_commit(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    message: String,
) -> Result<String, GitError> {
    if message.trim().is_empty() {
        return Err(GitError::CommandFailed {
            subcommand: "commit".to_string(),
            output: "commit message is required".to_string(),
        });
    }
    git_guarded(&workspace, &["commit", "-m", &message])?;
    Ok(git_guarded(&workspace, &["rev-parse", "HEAD"])?
        .trim()
        .to_string())
}

#[tauri::command]
pub fn git_branches(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
) -> Result<Vec<GitBranch>, GitError> {
    let raw = git_guarded(
        &workspace,
        &["branch", "--format=%(HEAD)%00%(refname:short)"],
    )?;
    let mut out = Vec::new();
    for line in raw.lines() {
        let mut it = line.splitn(2, '\0');
        let head = it.next().unwrap_or("");
        let name = it.next().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        out.push(GitBranch {
            name: name.to_string(),
            current: head.trim() == "*",
        });
    }
    Ok(out)
}

#[tauri::command]
pub fn git_pull(workspace: tauri::State<'_, Arc<WorkspaceState>>) -> Result<String, GitError> {
    git_guarded(&workspace, &["pull", "--ff-only"])
}

#[tauri::command]
pub fn git_push(workspace: tauri::State<'_, Arc<WorkspaceState>>) -> Result<String, GitError> {
    // If the branch has no upstream, set it on first push.
    match git_guarded(&workspace, &["push"]) {
        Ok(o) => Ok(o),
        Err(GitError::CommandFailed { output, .. })
            if output.contains("no upstream") || output.contains("--set-upstream") =>
        {
            let branch = git_guarded(&workspace, &["rev-parse", "--abbrev-ref", "HEAD"])?
                .trim()
                .to_string();
            git_guarded(&workspace, &["push", "-u", "origin", &branch])
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub fn git_log(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    limit: Option<usize>,
) -> Result<Vec<GitCommit>, GitError> {
    let n = format!("-n{}", limit.unwrap_or(50));
    // Field sep \x1f, record sep \x1e.
    let raw = git_guarded(
        &workspace,
        &[
            "log",
            &n,
            "--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s%x1e",
        ],
    )?;
    let mut out = Vec::new();
    for record in raw.split('\u{1e}') {
        let record = record.trim_start_matches('\n');
        if record.trim().is_empty() {
            continue;
        }
        let f: Vec<&str> = record.split('\u{1f}').collect();
        if f.len() < 6 {
            continue;
        }
        out.push(GitCommit {
            hash: f[0].to_string(),
            short: f[1].to_string(),
            author: f[2].to_string(),
            email: f[3].to_string(),
            timestamp: f[4].trim().parse().unwrap_or(0),
            subject: f[5].to_string(),
        });
    }
    Ok(out)
}

#[tauri::command]
pub fn git_conflicts(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
) -> Result<Vec<String>, GitError> {
    let raw = git_guarded(
        &workspace,
        &["diff", "--name-only", "--diff-filter=U", "-z"],
    )?;
    Ok(raw
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect())
}

#[tauri::command]
pub fn git_blame(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<Vec<BlameLine>, GitError> {
    let abs = safe_paths(&workspace, "blame", std::slice::from_ref(&path))?;
    let raw = git_guarded(&workspace, &["blame", "--line-porcelain", "--", &abs[0]])?;
    let mut out = Vec::new();
    let mut sha = String::new();
    let mut author = String::new();
    let mut summary = String::new();
    let mut line_no = 0usize;
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("author ") {
            author = rest.to_string();
        } else if let Some(rest) = line.strip_prefix("summary ") {
            summary = rest.to_string();
        } else if line.starts_with('\t') {
            line_no += 1;
            out.push(BlameLine {
                line: line_no,
                sha: sha.chars().take(8).collect(),
                author: author.clone(),
                summary: summary.clone(),
            });
        } else if let Some(first) = line.split(' ').next() {
            // A header line begins with a 40-char sha.
            if first.len() == 40 && first.chars().all(|c| c.is_ascii_hexdigit()) {
                sha = first.to_string();
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_git_selects_files_rejects_stale_content_and_preserves_discard_recovery() {
        let guard = tempfile::tempdir().unwrap();
        let root = guard.path().join("repo");
        std::fs::create_dir(&root).unwrap();
        let runner = SystemGitRunner;
        runner.run(&root, &["init"]).unwrap();
        runner
            .run(&root, &["config", "user.email", "test@example.com"])
            .unwrap();
        runner.run(&root, &["config", "user.name", "Test"]).unwrap();
        runner
            .run(&root, &["config", "commit.gpgsign", "false"])
            .unwrap();
        std::fs::write(root.join("a.txt"), "original a").unwrap();
        std::fs::write(root.join("b.txt"), "original b").unwrap();
        runner.run(&root, &["add", "a.txt", "b.txt"]).unwrap();
        runner.run(&root, &["commit", "-m", "base"]).unwrap();
        std::fs::write(root.join("a.txt"), "modified a").unwrap();
        std::fs::write(root.join("b.txt"), "modified b").unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(root.clone()));
        let checkpoints =
            zoc_studio_hotpath::checkpoint::CheckpointStore::new(guard.path().join("checkpoints"));
        let action = |operation: &str, paths: Vec<String>, snapshot: &GitWorkspaceSnapshot| {
            GitWorkspaceAction {
                workspace_root: root.to_string_lossy().into_owned(),
                expected_token: snapshot.token.clone(),
                operation: operation.into(),
                paths,
                message: Some("selected commit".into()),
                branch: None,
                resolution: None,
                content: None,
            }
        };
        let first = git_snapshot(&root).unwrap();
        checked_git_action(
            &workspace,
            &checkpoints,
            action("stage", vec!["a.txt".into()], &first),
        )
        .unwrap();
        let staged = git_snapshot(&root).unwrap();
        assert_eq!(staged.status.staged.len(), 1);
        assert_eq!(staged.status.staged[0].path, "a.txt");
        std::fs::write(root.join("b.txt"), "a newer edit with the same Git status").unwrap();
        assert!(checked_git_action(
            &workspace,
            &checkpoints,
            action("stage", vec!["b.txt".into()], &staged)
        )
        .is_err());
        let fresh = git_snapshot(&root).unwrap();
        checked_git_action(&workspace, &checkpoints, action("commit", vec![], &fresh)).unwrap();
        assert_eq!(
            runner.run(&root, &["show", "HEAD:a.txt"]).unwrap(),
            "modified a"
        );
        assert_eq!(
            runner.run(&root, &["show", "HEAD:b.txt"]).unwrap(),
            "original b"
        );
        let fresh = git_snapshot(&root).unwrap();
        checked_git_action(
            &workspace,
            &checkpoints,
            action("discard", vec!["b.txt".into()], &fresh),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("b.txt")).unwrap(),
            "original b"
        );
        let recovery = checkpoints.list(&root).unwrap().remove(0);
        let preview = checkpoints.preview(&recovery.id, &root).unwrap();
        checkpoints
            .rollback_checked(&recovery.id, &root, &preview.token)
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("b.txt")).unwrap(),
            "a newer edit with the same Git status"
        );
        workspace.set(Some(guard.path().to_path_buf()));
        assert!(checked_git_action(
            &workspace,
            &checkpoints,
            action("stage", vec!["b.txt".into()], &fresh)
        )
        .is_err());
    }

    #[test]
    fn checked_git_can_unstage_before_the_first_commit() {
        let guard = tempfile::tempdir().unwrap();
        let runner = SystemGitRunner;
        runner.run(guard.path(), &["init"]).unwrap();
        std::fs::write(guard.path().join("new.txt"), "new file").unwrap();
        runner.run(guard.path(), &["add", "new.txt"]).unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(guard.path().to_path_buf()));
        let snapshot = git_snapshot(guard.path()).unwrap();
        let checkpoints =
            zoc_studio_hotpath::checkpoint::CheckpointStore::new(guard.path().join("store"));
        checked_git_action(
            &workspace,
            &checkpoints,
            GitWorkspaceAction {
                workspace_root: guard.path().to_string_lossy().into_owned(),
                expected_token: snapshot.token,
                operation: "unstage".into(),
                paths: vec!["new.txt".into()],
                message: None,
                branch: None,
                resolution: None,
                content: None,
            },
        )
        .unwrap();
        assert!(git_snapshot(guard.path()).unwrap().status.staged.is_empty());
        assert_eq!(
            std::fs::read_to_string(guard.path().join("new.txt")).unwrap(),
            "new file"
        );
    }

    #[test]
    fn parses_branch_with_upstream_and_tracking() {
        let mut s = GitStatus::default();
        parse_branch_header("## main...origin/main [ahead 2, behind 1]", &mut s);
        assert_eq!(s.branch.as_deref(), Some("main"));
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert_eq!(s.ahead, 2);
        assert_eq!(s.behind, 1);
    }

    #[test]
    fn parses_plain_branch_and_detached_head() {
        let mut s = GitStatus::default();
        parse_branch_header("## feature/x", &mut s);
        assert_eq!(s.branch.as_deref(), Some("feature/x"));
        let mut d = GitStatus::default();
        parse_branch_header("## HEAD (no branch)", &mut d);
        assert!(d.branch.is_none());
    }

    #[test]
    fn groups_files_into_staged_unstaged_untracked_conflicts() {
        // "## branch" + staged-add, worktree-modified, both, untracked, conflict.
        let raw = "## main\0A  added.ts\0 M worktree.ts\0MM both.ts\0?? new.ts\0UU conflict.ts\0";
        let s = parse_status(raw);
        assert_eq!(s.branch.as_deref(), Some("main"));
        // added.ts (staged), both.ts (staged side)
        assert_eq!(
            s.staged.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(),
            vec!["added.ts", "both.ts"]
        );
        // worktree.ts + both.ts (worktree side)
        assert_eq!(
            s.unstaged
                .iter()
                .map(|e| e.path.as_str())
                .collect::<Vec<_>>(),
            vec!["worktree.ts", "both.ts"]
        );
        assert_eq!(s.untracked.len(), 1);
        assert_eq!(s.untracked[0].path, "new.ts");
        assert_eq!(s.conflicts.len(), 1);
        assert_eq!(s.conflicts[0].path, "conflict.ts");
        assert_eq!(s.conflicts[0].label, "Conflict");
    }

    #[test]
    fn labels_match_status_codes() {
        assert_eq!(label_for('A', ' '), "Added");
        assert_eq!(label_for(' ', 'M'), "Modified");
        assert_eq!(label_for('D', ' '), "Deleted");
        assert_eq!(label_for('R', ' '), "Renamed");
        assert_eq!(label_for('?', '?'), "Untracked");
        assert_eq!(label_for('U', 'U'), "Conflict");
    }

    #[test]
    fn consumes_rename_original_path() {
        // Rename: "R  new" followed by the original path record.
        let raw = "## main\0R  new.ts\0old.ts\0 M other.ts\0";
        let s = parse_status(raw);
        assert_eq!(s.staged.len(), 1);
        assert_eq!(s.staged[0].path, "new.ts");
        // The original-path record must not be mis-parsed as its own entry.
        assert_eq!(s.unstaged.len(), 1);
        assert_eq!(s.unstaged[0].path, "other.ts");
    }
}

// Feature: zoc-agent-chat-rebuild — real Git fixtures, without a runtime socket or external repo.
#[cfg(all(test, unix))]
mod bounded_runner_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    fn repository() -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        let runner = SystemGitRunner;
        for args in [
            &["init"][..],
            &["config", "user.name", "Test"][..],
            &["config", "user.email", "test@example.com"][..],
            &["config", "commit.gpgsign", "false"][..],
        ] {
            runner.run(root.path(), args).unwrap();
        }
        root
    }

    #[test]
    fn bounded_git_keeps_stdout_and_nonzero_stderr_diagnostics() {
        let root = repository();
        let runner = SystemGitRunner;
        assert_eq!(
            runner
                .run(
                    root.path(),
                    &[
                        "-c",
                        "alias.receipt=!printf stdout; printf warning >&2",
                        "receipt"
                    ],
                )
                .unwrap(),
            "stdout",
        );
        assert_eq!(
            runner.run(
                root.path(),
                &[
                    "-c",
                    "alias.receipt=!printf diagnostic >&2; exit 7",
                    "receipt"
                ],
            ),
            Err(GitError::CommandFailed {
                subcommand: "-c".into(),
                output: "diagnostic".into(),
            }),
        );
    }

    #[test]
    fn bounded_git_rejects_partial_success_and_caps_failure_diagnostics() {
        let root = repository();
        let runner = SystemGitRunner;
        for script in [
            "alias.noisy=!head -c 2097152 /dev/zero",
            "alias.noisy=!head -c 2097152 /dev/zero >&2; exit 7",
        ] {
            let error = runner
                .run(root.path(), &["-c", script, "noisy"])
                .unwrap_err();
            let GitError::CommandFailed { output, .. } = error else {
                panic!("expected a typed capture-limit failure")
            };
            assert!(output.contains("capture limit"));
            assert!(output.len() <= zoc_studio_hotpath::process::OUTPUT_LIMIT_BYTES + 512);
        }
    }

    #[test]
    fn bounded_git_refuses_a_snapshot_token_from_an_oversized_diff() {
        let root = repository();
        std::fs::write(root.path().join("tracked.txt"), "original\n").unwrap();
        SystemGitRunner
            .run(root.path(), &["add", "tracked.txt"])
            .unwrap();
        SystemGitRunner
            .run(root.path(), &["commit", "-m", "base"])
            .unwrap();
        std::fs::write(
            root.path().join("tracked.txt"),
            vec![b'a'; zoc_studio_hotpath::process::OUTPUT_LIMIT_BYTES + 128],
        )
        .unwrap();
        assert!(matches!(
            git_snapshot(root.path()),
            Err(GitError::CommandFailed { subcommand, output })
                if subcommand == "diff" && output.contains("capture limit"),
        ));
    }

    #[test]
    fn bounded_git_deadline_stops_a_hanging_commit_hook_and_its_descendants() {
        let root = repository();
        let hook = root.path().join(".git/hooks/pre-commit");
        std::fs::write(
            &hook,
            "#!/bin/sh\nprintf 'hook is waiting' >&2\n(sleep 1; printf escaped > late-marker) &\nwait\n",
        )
        .unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(root.path().join("tracked.txt"), "original\n").unwrap();
        SystemGitRunner
            .run(root.path(), &["add", "tracked.txt"])
            .unwrap();
        let started = Instant::now();
        let error = SystemGitRunner
            .run_with_timeout(
                root.path(),
                &["commit", "-m", "blocked"],
                Duration::from_millis(100),
            )
            .unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(matches!(
            error,
            GitError::CommandFailed { subcommand, output }
                if subcommand == "commit" && output.contains("deadline") && output.contains("hook is waiting"),
        ));
        std::thread::sleep(Duration::from_millis(1100));
        assert!(!root.path().join("late-marker").exists());
    }

    #[test]
    fn bounded_git_preserves_binary_blobs_and_the_existing_large_text_review_limit() {
        let root = repository();
        let bytes = [vec![b'a'; 1_500_000], vec![0, 255, 254]].concat();
        std::fs::write(root.path().join("blob.bin"), &bytes).unwrap();
        let oid = SystemGitRunner
            .run(root.path(), &["hash-object", "-w", "blob.bin"])
            .unwrap();
        assert_eq!(
            SystemGitRunner
                .run_bytes(root.path(), &["cat-file", "blob", oid.trim()], 2_000_000)
                .unwrap(),
            bytes,
        );
        assert!(matches!(
            SystemGitRunner.run_bytes(root.path(), &["cat-file", "blob", oid.trim()], 100),
            Err(GitError::CommandFailed { output, .. }) if output.contains("capture limit"),
        ));
    }
}

#[cfg(test)]
mod guard_tests {
    use super::*;
    use proptest::prelude::*;
    use std::cell::RefCell;

    const REV_PARSE: [&str; 2] = ["rev-parse", "--is-inside-work-tree"];

    /// How the recording runner answers `rev-parse --is-inside-work-tree`.
    #[derive(Clone, Copy, Debug)]
    enum RepoAnswer {
        /// Inside a work tree — `rev-parse` prints "true".
        Yes,
        /// `rev-parse` fails as it does outside a repository.
        NotRepo,
        /// `git` cannot be executed at all.
        Unavailable,
    }

    /// A recording [`GitRunner`]: records every invocation's args and returns
    /// programmed responses, so the guard's order and count are asserted with
    /// no real repository (Property 29).
    struct RecordingRunner {
        calls: RefCell<Vec<Vec<String>>>,
        repo: RepoAnswer,
        sub_result: Result<String, GitError>,
    }

    impl RecordingRunner {
        fn new(repo: RepoAnswer, sub_result: Result<String, GitError>) -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                repo,
                sub_result,
            }
        }

        fn calls(&self) -> Vec<Vec<String>> {
            self.calls.borrow().clone()
        }
    }

    impl GitRunner for RecordingRunner {
        fn run(&self, _root: &Path, args: &[&str]) -> Result<String, GitError> {
            self.calls
                .borrow_mut()
                .push(args.iter().map(|s| s.to_string()).collect());
            if args == REV_PARSE {
                return match self.repo {
                    RepoAnswer::Yes => Ok("true\n".to_string()),
                    RepoAnswer::NotRepo => Err(GitError::CommandFailed {
                        subcommand: "rev-parse".to_string(),
                        output: "fatal: not a git repository".to_string(),
                    }),
                    RepoAnswer::Unavailable => Err(GitError::GitUnavailable {
                        detail: "git is not available on PATH".to_string(),
                    }),
                };
            }
            self.sub_result.clone()
        }
    }

    #[test]
    fn no_workspace_invokes_no_git() {
        let runner = RecordingRunner::new(RepoAnswer::Yes, Ok(String::new()));
        let result = git_guarded_with(&runner, None, &["status"]);
        assert_eq!(result, Err(GitError::NoWorkspace));
        assert!(
            runner.calls().is_empty(),
            "no git subcommand may run without a workspace"
        );
    }

    #[test]
    fn not_a_repository_stops_after_the_check() {
        let runner = RecordingRunner::new(RepoAnswer::NotRepo, Ok("unreachable".to_string()));
        let result = git_guarded_with(&runner, Some(PathBuf::from("/tmp/x")), &["status"]);
        assert_eq!(
            result,
            Err(GitError::NotARepository {
                root: "/tmp/x".to_string()
            })
        );
        // Exactly one invocation: the repository check, and nothing after it.
        assert_eq!(
            runner.calls(),
            vec![vec!["rev-parse", "--is-inside-work-tree"]]
        );
    }

    #[test]
    fn git_unavailable_propagates_from_the_check() {
        let runner = RecordingRunner::new(RepoAnswer::Unavailable, Ok(String::new()));
        let result = git_guarded_with(&runner, Some(PathBuf::from("/tmp/x")), &["status"]);
        assert!(matches!(result, Err(GitError::GitUnavailable { .. })));
        assert_eq!(runner.calls().len(), 1);
    }

    #[test]
    fn subcommand_failure_carries_name_and_output() {
        let runner = RecordingRunner::new(
            RepoAnswer::Yes,
            Err(GitError::CommandFailed {
                subcommand: "push".to_string(),
                output: "error: failed to push some refs".to_string(),
            }),
        );
        let result = git_guarded_with(&runner, Some(PathBuf::from("/repo")), &["push"]);
        assert_eq!(
            result,
            Err(GitError::CommandFailed {
                subcommand: "push".to_string(),
                output: "error: failed to push some refs".to_string(),
            })
        );
        assert_eq!(
            runner.calls(),
            vec![vec!["rev-parse", "--is-inside-work-tree"], vec!["push"]]
        );
    }

    #[test]
    fn git_error_serializes_as_kebab_tagged_object() {
        let json = serde_json::to_value(GitError::NotARepository {
            root: "/r".to_string(),
        })
        .unwrap();
        assert_eq!(json["kind"], "not-a-repository");
        assert_eq!(json["root"], "/r");

        let json = serde_json::to_value(GitError::CommandFailed {
            subcommand: "diff".to_string(),
            output: "boom".to_string(),
        })
        .unwrap();
        assert_eq!(json["kind"], "command-failed");
        assert_eq!(json["subcommand"], "diff");
        assert_eq!(json["output"], "boom");

        let json = serde_json::to_value(GitError::NoWorkspace).unwrap();
        assert_eq!(json["kind"], "no-workspace");
    }

    fn any_subcommand() -> impl Strategy<Value = String> {
        prop::sample::select(vec![
            "status", "diff", "add", "reset", "checkout", "commit", "log", "push", "pull",
            "branch", "blame",
        ])
        .prop_map(|s| s.to_string())
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        /// Feature: zoc-ai-agent-chat-overhaul, Property 29: Git operations are
        /// guarded and reported as typed results.
        ///
        /// The repository check is the first git invocation; a non-repository
        /// workspace runs no further subcommand and yields NotARepository; a
        /// failing subcommand yields CommandFailed carrying its name and output;
        /// no raw output escapes the typed result.
        #[test]
        fn prop_guard_order_and_typed_results(
            subcommand in any_subcommand(),
            is_repo in any::<bool>(),
            sub_fails in any::<bool>(),
            stderr in "[^\u{0}]{0,64}",
        ) {
            let sub_result: Result<String, GitError> = if sub_fails {
                Err(GitError::CommandFailed {
                    subcommand: subcommand.clone(),
                    output: stderr.clone(),
                })
            } else {
                Ok("ok-stdout".to_string())
            };
            let repo = if is_repo { RepoAnswer::Yes } else { RepoAnswer::NotRepo };
            let runner = RecordingRunner::new(repo, sub_result);
            let sub = subcommand.clone();
            let result = git_guarded_with(&runner, Some(PathBuf::from("/repo")), &[sub.as_str()]);
            let calls = runner.calls();

            // R14.1: the repository check is always the first git invocation.
            prop_assert_eq!(&calls[0], &vec!["rev-parse".to_string(), "--is-inside-work-tree".to_string()]);

            if !is_repo {
                // R14.2: no further subcommand runs; typed not-a-repository.
                prop_assert_eq!(calls.len(), 1);
                prop_assert_eq!(result, Err(GitError::NotARepository { root: "/repo".to_string() }));
            } else {
                // The subcommand runs exactly once, after the check.
                prop_assert_eq!(calls.len(), 2);
                prop_assert_eq!(&calls[1], &vec![subcommand.clone()]);
                if sub_fails {
                    // R14.4: typed error carrying the subcommand and its output.
                    prop_assert_eq!(
                        result,
                        Err(GitError::CommandFailed { subcommand: subcommand.clone(), output: stderr.clone() })
                    );
                } else {
                    prop_assert_eq!(result, Ok("ok-stdout".to_string()));
                }
            }
        }
    }
}
