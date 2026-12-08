//! Per-Run worktree isolation — ui-rebuild UR9. `[Rust]`
//!
//! Two independent tasks share one workspace today, so two concurrent write paths
//! collide on the same checkout (fact 13). This module gives an isolated Run its own
//! `git worktree` under `.zoc/worktrees/<runId>` and makes **that** the root its paths
//! resolve against, so "they do not write the same path" is a property of the
//! filesystem rather than a lock somebody has to remember to take.
//!
//! ## Where the isolation actually happens
//!
//! Not in the Agent_Runtime. The runtime never touches the filesystem — every
//! mutation goes through `runtime_bridge`'s `/workspace/apply-hunks`, which already
//! carries the Run's id (R10.5 needed it for the checkpoint). So the whole of UR9.1
//! is: keep a `run_id → Isolation` binding here, and have the bridge resolve paths
//! against [`RunRoots::root_for`] instead of the process-wide [`WorkspaceState`].
//! A Run with no binding resolves against the main checkout exactly as before, which
//! is what makes single-checkout the untouched default (UR9.6).
//!
//! ## Degrading rather than failing (UR9.6)
//!
//! A workspace that is not a repository, or a machine with no `git`, cannot have a
//! worktree — but it can still run an agent. [`create_with`] therefore answers with
//! an [`Isolation`] whose `isolated` is false and whose `reason` says which of the two
//! it was, and the Run proceeds against the main checkout. Returning an error here
//! would make "open a plain folder" mean "no agent", which is a worse product than no
//! isolation at all.
//!
//! ## The `--force` and the `-D` are deliberate, and bounded
//!
//! [`remove_recorded_with`] passes `--force` to `worktree remove` and `-D` to `branch`, because
//! an abandoned Run is abandoned *with* its uncommitted work and git otherwise refuses
//! to discard it. Both are confined to a path this module built and a branch under
//! `zoc/run/`, which is why [`validate_run_id`] refuses anything that is not a plain
//! name: a `run_id` of `../..` would point that `--force` at the user's own checkout.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

#[cfg(test)]
use crate::git::SystemGitRunner;
use crate::git::{ensure_repository, GitError, GitRunner};
use crate::workspace::{ensure_within_root, WorkspaceState};
mod automatic_git;
pub(crate) use automatic_git::WorktreeGit;
#[cfg(test)]
pub(crate) mod recovery_tests;
pub mod review;

/// Where a Run's worktree lives, relative to the main checkout.
const WORKTREE_DIR: &str = ".zoc/worktrees";

/// The branch namespace. Everything this module force-deletes is under it.
const BRANCH_PREFIX: &str = "zoc/run/";

/// One Run's isolation, as the renderer sees it.
///
/// The degraded case is the *same* shape rather than an error variant: a surface that
/// has to switch on two types to answer "where is this Run writing" ends up with one
/// of the two branches missing.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Isolation {
    pub run_id: String,
    /// The root this Run's paths resolve against — its worktree, or the main checkout.
    pub root: String,
    /// The Run's branch, `None` when it is not isolated.
    pub branch: Option<String>,
    /// What the worktree was branched from: a branch name, or a short sha when HEAD is
    /// detached. `None` when not isolated.
    pub base: Option<String>,
    pub isolated: bool,
    /// Why isolation is unavailable. `None` exactly when `isolated` is true — UR9.6
    /// asks for the reason, and a silent `isolated: false` is the thing it forbids.
    pub reason: Option<String>,
}

impl Isolation {
    fn degraded(run_id: &str, main_root: &Path, reason: String) -> Self {
        Self {
            run_id: run_id.to_string(),
            root: main_root.display().to_string(),
            branch: None,
            base: None,
            isolated: false,
            reason: Some(reason),
        }
    }
}

/// What a merge back did, or refused to do.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
#[cfg(test)]
pub enum MergeOutcome {
    /// The Run wrote nothing, so there is nothing to merge.
    Nothing,
    /// Merged into the main checkout and left **staged, not committed**: the commit
    /// message is the user's, and a review that ends in an automatic commit is not a
    /// review (UR9.3).
    Staged { paths: Vec<String> },
    /// UR9.7 — the merge conflicts. The paths are named and the main checkout is left
    /// exactly as it was; nothing is resolved on the user's behalf.
    Conflicts { paths: Vec<String> },
}

/// The live `run_id → Isolation` bindings.
///
/// In memory only, and deliberately: a binding that outlived the process would point a
/// later Run at a worktree whose branch may since have been merged or deleted. The
/// worktrees themselves survive on disk and are recoverable through `git worktree list`.
#[derive(Default)]
pub struct RunRoots {
    state: Mutex<RunRootState>,
}

#[derive(Default)]
struct RunRootState {
    bound: HashMap<String, Isolation>,
    owners: HashMap<String, String>,
    read_only: HashSet<String>,
    retired: HashSet<String>,
    effects: HashMap<String, usize>,
    workspaces: HashMap<String, WorkspaceRef>,
}

/// Decimal strings retain Unix file identity without JavaScript integer rounding.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceRef {
    pub owner_run_id: String,
    pub root: String,
    pub branch: String,
    pub base: Option<String>,
    pub device: String,
    pub inode: String,
    pub common_git_dir: String,
    pub head_commit: String,
}

#[derive(Serialize)]
pub struct RestoredIsolation {
    #[serde(flatten)]
    pub isolation: Isolation,
    pub workspace: WorkspaceRef,
}

pub struct RunEffectLease<'a> {
    roots: &'a RunRoots,
    run_id: String,
}

impl Drop for RunEffectLease<'_> {
    fn drop(&mut self) {
        let mut state = self.roots.state.lock();
        if let Some(count) = state.effects.get_mut(&self.run_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                state.effects.remove(&self.run_id);
            }
        }
    }
}

impl RunRoots {
    /// Record an isolation. A degraded one is deliberately **not** stored — there is
    /// nothing to resolve against but the main root, and storing it would mean
    /// `root_for` had to know the difference.
    #[cfg(test)]
    pub fn bind(&self, isolation: &Isolation) {
        if !isolation.isolated {
            return;
        }
        let mut state = self.state.lock();
        state
            .bound
            .insert(isolation.run_id.clone(), isolation.clone());
        state
            .owners
            .insert(isolation.run_id.clone(), isolation.run_id.clone());
        state.read_only.remove(&isolation.run_id);
        state.retired.remove(&isolation.run_id);
    }

    #[cfg(test)]
    pub fn unbind(&self, run_id: &str) -> Option<Isolation> {
        let mut state = self.state.lock();
        let isolation = state.bound.remove(run_id);
        if isolation.is_some() {
            state.retired.insert(run_id.to_string());
            state.read_only.insert(run_id.to_string());
        }
        isolation
    }

    /// The root this Run's paths resolve against, or `None` when it is not isolated.
    pub fn root_for(&self, run_id: &str) -> Option<PathBuf> {
        if self.validate_identity(run_id).is_err() {
            return None;
        }
        self.state
            .lock()
            .bound
            .get(run_id)
            .map(|i| PathBuf::from(&i.root))
    }

    pub fn get(&self, run_id: &str) -> Option<Isolation> {
        self.state.lock().bound.get(run_id).cloned()
    }

    pub fn owner_for(&self, run_id: &str) -> Option<String> {
        self.state.lock().owners.get(run_id).cloned()
    }

    pub fn is_read_only(&self, run_id: &str) -> bool {
        self.state.lock().read_only.contains(run_id)
    }

    pub fn is_retired(&self, run_id: &str) -> bool {
        self.state.lock().retired.contains(run_id)
    }

    pub fn has_isolation(&self, run_id: &str) -> bool {
        let state = self.state.lock();
        state.bound.contains_key(run_id) || state.retired.contains(run_id)
    }

    pub(crate) fn validate_main(&self, main: &Path, run_id: &str) -> Result<(), GitError> {
        let state = self.state.lock();
        if let Some(binding) = state.bound.get(run_id) {
            let owner = state
                .owners
                .get(run_id)
                .ok_or_else(|| recovery_error("Missing worktree owner."))?;
            if Path::new(&binding.root) != worktree_path(main, owner) {
                return Err(recovery_error(
                    "The run belongs to another selected workspace.",
                ));
            }
        }
        Ok(())
    }

    pub fn validate_identity(&self, run_id: &str) -> Result<(), String> {
        let recorded = self.state.lock().workspaces.get(run_id).cloned();
        if let Some(recorded) = recorded {
            let path = Path::new(&recorded.root);
            let metadata = std::fs::symlink_metadata(path).map_err(|error| error.to_string())?;
            let (device, inode) =
                directory_identity(&metadata).map_err(|error| format!("{error:?}"))?;
            if !metadata.is_dir()
                || metadata.file_type().is_symlink()
                || device != recorded.device
                || inode != recorded.inode
                || path.canonicalize().map_err(|error| error.to_string())? != path
            {
                return Err("The isolated workspace directory changed after admission.".into());
            }
        }
        Ok(())
    }

    /// A handoff cannot overlap a command or staged file mutation.
    pub fn begin_effect(&self, run_id: &str) -> Result<RunEffectLease<'_>, String> {
        let mut state = self.state.lock();
        if state.read_only.contains(run_id) || state.retired.contains(run_id) {
            return Err(
                "This recovered run is read-only; start an explicitly authorized continuation."
                    .into(),
            );
        }
        *state.effects.entry(run_id.to_string()).or_default() += 1;
        Ok(RunEffectLease {
            roots: self,
            run_id: run_id.to_string(),
        })
    }

    fn restore(
        &self,
        isolation: &Isolation,
        request: &RestoreWorktree<'_>,
        captured: &WorkspaceRef,
    ) -> Result<(), GitError> {
        let historical = [request.owner, request.previous, request.checkpoint_run];
        let mut state = self.state.lock();
        if historical.iter().any(|&id| {
            state.retired.contains(id)
                || state
                    .owners
                    .get(id)
                    .is_some_and(|owner| owner != request.owner)
                || state
                    .bound
                    .get(id)
                    .is_some_and(|binding| binding.root != isolation.root)
        }) {
            return Err(recovery_error(
                "The checkpoint refers to a retired or different worktree.",
            ));
        }
        if let Some(existing) = state.bound.get(&isolation.run_id) {
            if existing == isolation
                && state
                    .owners
                    .get(&isolation.run_id)
                    .is_some_and(|value| value == request.owner)
                && state.read_only.contains(&isolation.run_id) == request.read_only
                && state.workspaces.get(&isolation.run_id) == Some(captured)
            {
                return Ok(());
            }
            return Err(recovery_error(
                "The new run identity already owns another workspace or access mode.",
            ));
        }
        if state.retired.contains(&isolation.run_id) {
            return Err(recovery_error(
                "A retired run identity cannot be reused for continuation.",
            ));
        }
        let aliases: Vec<String> = state
            .bound
            .iter()
            .filter(|(_, value)| value.root == isolation.root)
            .map(|(id, _)| id.clone())
            .collect();
        if aliases
            .iter()
            .map(String::as_str)
            .chain(historical)
            .chain([request.run_id])
            .any(|id| state.effects.get(id).copied().unwrap_or(0) > 0)
        {
            return Err(recovery_error(
                "A previous command or file mutation is still draining. Wait before continuing.",
            ));
        }
        if aliases
            .iter()
            .any(|alias| !state.read_only.contains(alias) && !historical.contains(&alias.as_str()))
        {
            return Err(recovery_error(
                "Another writing attempt still owns this worktree.",
            ));
        }
        for alias in aliases {
            state.read_only.insert(alias);
        }
        // Cold recovery has no in-memory bindings. Historical IDs must resolve to
        // the retained tree on reads and refuse effects even after a native restart.
        for id in historical {
            state.read_only.insert(id.to_string());
            state
                .bound
                .entry(id.to_string())
                .or_insert_with(|| Isolation {
                    run_id: id.to_string(),
                    ..isolation.clone()
                });
            state
                .owners
                .insert(id.to_string(), request.owner.to_string());
            state.workspaces.insert(id.to_string(), captured.clone());
        }
        state
            .bound
            .insert(isolation.run_id.clone(), isolation.clone());
        state
            .owners
            .insert(isolation.run_id.clone(), request.owner.to_string());
        state
            .workspaces
            .insert(isolation.run_id.clone(), captured.clone());
        if request.read_only {
            state.read_only.insert(isolation.run_id.clone());
        }
        Ok(())
    }

    fn bind_initial(&self, isolation: &Isolation, captured: &WorkspaceRef) -> Result<(), GitError> {
        let mut state = self.state.lock();
        if state.bound.contains_key(&isolation.run_id) || state.retired.contains(&isolation.run_id)
        {
            return Err(recovery_error(
                "The run identity already has an isolated workspace.",
            ));
        }
        state
            .bound
            .insert(isolation.run_id.clone(), isolation.clone());
        state
            .owners
            .insert(isolation.run_id.clone(), isolation.run_id.clone());
        state
            .workspaces
            .insert(isolation.run_id.clone(), captured.clone());
        Ok(())
    }
}

/// The root one Run's paths resolve against (UR9.1).
///
/// The single place the two cases meet: an isolated Run gets its worktree, everything
/// else gets the main checkout. Callers pass the Run's id and never choose.
pub fn root_for_run(workspace: &WorkspaceState, roots: &RunRoots, run_id: &str) -> Option<PathBuf> {
    let main = workspace.get()?;
    if roots.is_retired(run_id) {
        return None;
    }
    roots.validate_main(&main, run_id).ok()?;
    match roots.root_for(run_id) {
        Some(root) => Some(root),
        None if roots.has_isolation(run_id) => None,
        None => Some(main),
    }
}

fn recovery_error(message: impl Into<String>) -> GitError {
    GitError::CommandFailed {
        subcommand: "worktree recovery".into(),
        output: message.into(),
    }
}

fn commit_id(value: &str) -> Result<String, GitError> {
    let value = value.trim();
    if !matches!(value.len(), 40 | 64)
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        return Err(recovery_error("Git returned an invalid checkpoint commit."));
    }
    Ok(value.to_string())
}

fn safe_worktree_path(main: &Path, owner: &str, must_exist: bool) -> Result<PathBuf, GitError> {
    validate_run_id(owner)?;
    let main = main
        .canonicalize()
        .map_err(|error| recovery_error(error.to_string()))?;
    let mut path = main.clone();
    for part in [".zoc", "worktrees", owner] {
        path.push(part);
        match std::fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(recovery_error(
                    "The retained worktree path is a symlink or is not a directory.",
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && !must_exist => {}
            Err(error) => {
                return Err(recovery_error(format!(
                    "The retained worktree is unavailable: {error}"
                )))
            }
        }
    }
    if must_exist
        && path
            .canonicalize()
            .map_err(|error| recovery_error(error.to_string()))?
            != path
    {
        return Err(recovery_error("The retained worktree path changed."));
    }
    Ok(path)
}

fn absolute_git_path(root: &Path, value: &str) -> Result<PathBuf, GitError> {
    let value = value.strip_suffix('\n').unwrap_or(value);
    if value.is_empty() {
        return Err(recovery_error("Git returned an empty repository path."));
    }
    let path = PathBuf::from(value);
    let path = if path.is_absolute() {
        path
    } else {
        root.join(path)
    };
    path.canonicalize()
        .map_err(|error| recovery_error(error.to_string()))
}

fn directory_identity(metadata: &std::fs::Metadata) -> Result<(String, String), GitError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok((metadata.dev().to_string(), metadata.ino().to_string()))
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        Err(recovery_error(
            "Native directory identity is unavailable on this platform.",
        ))
    }
}

/// Inspect disk registration and native identity. No create, bind, reset or fallback.
pub fn capture_with<R: GitRunner>(
    runner: &R,
    main: &Path,
    roots: &RunRoots,
    run_id: &str,
    expected: Option<&WorkspaceRef>,
) -> Result<WorkspaceRef, GitError> {
    validate_run_id(run_id)?;
    if roots.is_retired(run_id) {
        return Err(recovery_error("This worktree was removed."));
    }
    roots.validate_main(main, run_id)?;
    roots.validate_identity(run_id).map_err(recovery_error)?;
    let owner = roots
        .owner_for(run_id)
        .unwrap_or_else(|| run_id.to_string());
    let path = safe_worktree_path(main, &owner, true)?;
    let common = absolute_git_path(main, &runner.run(main, &["rev-parse", "--git-common-dir"])?)?;
    let registration = automatic_git::registered_git_dir(&path, &common)?;
    let metadata =
        std::fs::symlink_metadata(&path).map_err(|error| recovery_error(error.to_string()))?;
    let (device, inode) = directory_identity(&metadata)?;
    let registered = runner.run(main, &["worktree", "list", "--porcelain", "-z"])?;
    let record = registered
        .split("\0\0")
        .find(|record| {
            record
                .split('\0')
                .next()
                .and_then(|field| field.strip_prefix("worktree "))
                .is_some_and(|value| Path::new(value) == path)
        })
        .ok_or_else(|| {
            recovery_error(
                "The retained directory is not a registered worktree of this repository.",
            )
        })?;
    let worktree_common = absolute_git_path(
        &path,
        &runner.run(&path, &["rev-parse", "--git-common-dir"])?,
    )?;
    if common != worktree_common {
        return Err(recovery_error(
            "The retained worktree belongs to another repository.",
        ));
    }
    let branch = runner
        .run(&path, &["symbolic-ref", "--short", "HEAD"])?
        .trim()
        .to_string();
    if branch != branch_name(&owner) {
        return Err(recovery_error(
            "The retained worktree no longer has its recorded owner branch.",
        ));
    }
    let head = commit_id(&runner.run(&path, &["rev-parse", "--verify", "HEAD"])?)?;
    let registered_branch = format!("branch refs/heads/{branch}");
    let registered_head = format!("HEAD {head}");
    if !record.split('\0').any(|field| field == registered_branch)
        || !record.split('\0').any(|field| field == registered_head)
    {
        return Err(recovery_error(
            "The branch or commit differs from the registered worktree. Refresh its checkpoint.",
        ));
    }
    let main_head = commit_id(&runner.run(main, &["rev-parse", "--verify", "HEAD"])?)?;
    let base = match expected.and_then(|value| value.base.as_deref()) {
        Some(base) if commit_id(base).is_ok() => commit_id(&runner.run(
            main,
            &["rev-parse", "--verify", &format!("{base}^{{commit}}")],
        )?)?,
        _ => commit_id(&runner.run(main, &["merge-base", &head, &main_head])?)?,
    };
    let captured = WorkspaceRef {
        owner_run_id: owner,
        root: path.display().to_string(),
        branch,
        base: Some(base),
        device,
        inode,
        common_git_dir: common.display().to_string(),
        head_commit: head,
    };
    if expected.is_some_and(|previous| {
        previous.owner_run_id != captured.owner_run_id
            || previous.root != captured.root
            || previous.branch != captured.branch
            || previous.device != captured.device
            || previous.inode != captured.inode
            || previous.common_git_dir != captured.common_git_dir
    }) {
        return Err(recovery_error(
            "The retained worktree identity differs from its saved checkpoint.",
        ));
    }
    safe_worktree_path(main, &captured.owner_run_id, true)?;
    let current = std::fs::symlink_metadata(&captured.root)
        .map_err(|error| recovery_error(error.to_string()))?;
    if directory_identity(&current)? != (captured.device.clone(), captured.inode.clone())
        || automatic_git::registered_git_dir(&path, &common)? != registration
    {
        return Err(recovery_error(
            "The retained directory changed during inspection.",
        ));
    }
    Ok(captured)
}

pub(crate) struct RestoreWorktree<'a> {
    pub run_id: &'a str,
    pub owner: &'a str,
    pub previous: &'a str,
    pub checkpoint_run: &'a str,
    pub read_only: bool,
    pub expected: Option<&'a WorkspaceRef>,
}

pub(crate) fn restore_with<R: GitRunner>(
    runner: &R,
    main: &Path,
    roots: &RunRoots,
    request: RestoreWorktree<'_>,
) -> Result<RestoredIsolation, GitError> {
    let RestoreWorktree {
        run_id,
        owner,
        previous,
        checkpoint_run,
        expected,
        ..
    } = request;
    validate_run_id(run_id)?;
    validate_run_id(owner)?;
    validate_run_id(previous)?;
    validate_run_id(checkpoint_run)?;
    if [owner, previous, checkpoint_run].contains(&run_id) {
        return Err(recovery_error(
            "Continuation requires a fresh run identity.",
        ));
    }
    if expected.is_some_and(|value| value.owner_run_id != owner) {
        return Err(recovery_error(
            "The checkpoint names another workspace owner.",
        ));
    }
    let captured = capture_with(runner, main, roots, owner, expected)?;
    let isolation = Isolation {
        run_id: run_id.into(),
        root: captured.root.clone(),
        branch: Some(captured.branch.clone()),
        base: captured.base.clone(),
        isolated: true,
        reason: None,
    };
    roots.restore(&isolation, &request, &captured)?;
    Ok(RestoredIsolation {
        isolation,
        workspace: captured,
    })
}

/// Confine one path to the root that Run resolves against — where UR9.1 and UR9.2 are
/// actually enforced.
///
/// This is the only shape the bridge calls, so an isolated Run cannot end up confined to
/// the right directory by one call site and the wrong one by another. The confinement
/// itself is [`ensure_within_root`], unchanged and shared with the non-isolated path.
pub fn confine_for_run(
    workspace: &WorkspaceState,
    roots: &RunRoots,
    run_id: &str,
    target: &Path,
) -> Result<PathBuf, String> {
    let root = root_for_run(workspace, roots, run_id)
        .ok_or_else(|| "no workspace root configured".to_string())?;
    ensure_within_root(&root, target)
}

/// A `run_id` becomes a directory name and a branch name, so it is checked before it
/// becomes either.
///
/// Allowing `/` would let `.zoc/worktrees/<runId>` land anywhere under the workspace;
/// allowing `..` would let it land outside. A leading `.` is refused too, so no id can
/// name `.git`. The ids the runtime mints are `run_<n>`-shaped, so this rejects nothing
/// real.
fn validate_run_id(run_id: &str) -> Result<(), GitError> {
    let ok = !run_id.is_empty()
        && run_id.len() <= 128
        && !run_id.starts_with('.')
        && run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
    if ok {
        return Ok(());
    }
    Err(GitError::CommandFailed {
        subcommand: "worktree".to_string(),
        output: format!(
            "refusing {run_id:?} as a worktree name: a run id may only contain letters, \
             digits, '_', '-' and '.'"
        ),
    })
}

fn worktree_path(main_root: &Path, run_id: &str) -> PathBuf {
    main_root.join(WORKTREE_DIR).join(run_id)
}

fn branch_name(run_id: &str) -> String {
    format!("{BRANCH_PREFIX}{run_id}")
}

/// What HEAD is called, for the diff to have something to be against.
///
/// A detached HEAD answers `HEAD` to `--abbrev-ref`, which is not a ref anything can be
/// diffed against later, so the sha is used instead.
fn base_of<R: GitRunner>(runner: &R, main_root: &Path) -> Result<String, GitError> {
    let named = runner
        .run(main_root, &["rev-parse", "--abbrev-ref", "HEAD"])?
        .trim()
        .to_string();
    if named != "HEAD" && !named.is_empty() {
        return Ok(named);
    }
    Ok(runner
        .run(main_root, &["rev-parse", "HEAD"])?
        .trim()
        .to_string())
}

/// Keep `.zoc/` out of the main checkout's index.
///
/// A worktree nested under the repository is an *embedded repository* as far as the main
/// checkout is concerned, and `git add -A` — which every checkpoint runs — stages it as a
/// gitlink. So isolating a Run would quietly start committing pointers to throwaway
/// worktrees into the user's own history, and removing one later would leave a stale
/// gitlink behind in `HEAD`.
///
/// `.git/info/exclude` rather than `.gitignore`: it is local-only, so isolating a Run does
/// not add a line to a tracked file the user then has to review. Best effort — the cost of
/// failing here is a noisy checkpoint, not a broken Run, so it does not fail the create.
/// `--git-common-dir` rather than `.git`, because the main root may itself be a linked
/// worktree, where `.git` is a file and `info/exclude` is somewhere else entirely.
fn exclude_worktree_dir<R: GitRunner>(runner: &R, main_root: &Path) {
    use zoc_studio_hotpath::transaction::{Transaction, TransactionError};

    let Ok(common) = runner.run(main_root, &["rev-parse", "--git-common-dir"]) else {
        return;
    };
    let Ok(common) = absolute_git_path(main_root, &common) else {
        return;
    };
    let Ok(original) = review::snapshot(&common, "info/exclude") else {
        return;
    };
    let mut next = original.clone().unwrap_or_default();
    if next
        .split(|&byte| byte == b'\n')
        .any(|line| line.strip_suffix(b"\r").unwrap_or(line) == b".zoc/")
    {
        return;
    }
    if !next.is_empty() && !next.ends_with(b"\n") {
        next.push(b'\n');
    }
    next.extend_from_slice(b".zoc/\n");
    let path = common.join("info/exclude");
    let mut transaction = Transaction::new();
    transaction.add_write(&path, next);
    let _ = transaction.commit_checked(|| {
        if review::snapshot(&common, "info/exclude").ok().as_ref() == Some(&original) {
            Ok(())
        } else {
            Err(TransactionError {
                path,
                source: std::io::Error::other("Git exclude rules changed while updating them."),
            })
        }
    });
}

/// Create (or re-adopt) the worktree for one Run — UR9.1, UR9.6.
pub fn create_with<R: GitRunner>(
    runner: &R,
    main_root: &Path,
    run_id: &str,
) -> Result<Isolation, GitError> {
    validate_run_id(run_id)?;

    // The repository check comes first and its failure is a *degradation*, not an
    // error: see the module comment.
    match ensure_repository(runner, main_root) {
        Ok(()) => {}
        Err(GitError::NotARepository { .. }) => {
            return Ok(Isolation::degraded(
                run_id,
                main_root,
                "This workspace is not a git repository, so this Run shares the single \
                 checkout with every other Run."
                    .to_string(),
            ))
        }
        Err(GitError::GitUnavailable { detail }) => {
            return Ok(Isolation::degraded(
                run_id,
                main_root,
                format!(
                    "Isolated Runs need git, and it could not be started ({detail}), so this \
                     Run shares the single checkout."
                ),
            ))
        }
        Err(other) => return Err(other),
    }

    let toplevel = runner.run(main_root, &["rev-parse", "--show-toplevel"])?;
    if absolute_git_path(main_root, &toplevel)?
        != main_root
            .canonicalize()
            .map_err(|error| recovery_error(error.to_string()))?
    {
        return Err(recovery_error("Select the Git repository root to isolate this run. A worktree would also include files outside the selected folder."));
    }
    let base = base_of(runner, main_root)?;
    let path = worktree_path(main_root, run_id);
    let branch = branch_name(run_id);
    safe_worktree_path(main_root, run_id, false)?;
    // Before the directory exists, and on the adopt path too, so a checkout that got its
    // worktrees before this existed is still repaired.
    exclude_worktree_dir(runner, main_root);
    let isolated = Isolation {
        run_id: run_id.to_string(),
        root: path.display().to_string(),
        branch: Some(branch.clone()),
        base: Some(base.clone()),
        isolated: true,
        reason: None,
    };

    // Already there: a Run being resumed, or a second `create` for the same id. Adopted
    // rather than re-added, because `git worktree add` fails on an existing path and a
    // resume is not an error. A *stale branch with no directory* is left to fail below —
    // that is a crash leftover, and guessing which of the two it is would be worse than
    // saying so.
    if path.exists() {
        capture_with(runner, main_root, &RunRoots::default(), run_id, None)?;
        return Ok(isolated);
    }

    let path_arg = path.display().to_string();
    runner.add_worktree(main_root, &branch, &path_arg, &base)?;
    Ok(isolated)
}

/// Stage everything the Run wrote, inside its own worktree.
///
/// The worktree has its own index (`.git/worktrees/<name>/index`), so this touches
/// nothing in the main checkout — and it is what makes created and deleted files show
/// up in a diff at all, which `git diff <base>` alone would miss for an untracked file.
#[cfg(test)]
fn stage_all<R: GitRunner>(runner: &R, worktree: &Path) -> Result<(), GitError> {
    runner.run(worktree, &["add", "-A"]).map(|_| ())
}

#[cfg(test)]
fn ensure_worktree(path: &Path, run_id: &str) -> Result<(), GitError> {
    if path.exists() {
        return Ok(());
    }
    Err(GitError::CommandFailed {
        subcommand: "worktree".to_string(),
        output: format!("no isolated worktree exists for run {run_id}"),
    })
}

/// The Run's diff against the base — UR9.3's "before anything merges back".
#[cfg(test)]
pub fn diff_with<R: GitRunner>(
    runner: &R,
    main_root: &Path,
    run_id: &str,
    base: &str,
) -> Result<String, GitError> {
    validate_run_id(run_id)?;
    let path = worktree_path(main_root, run_id);
    ensure_worktree(&path, run_id)?;
    stage_all(runner, &path)?;
    runner.run(&path, &["diff", "--cached", base, "--"])
}

#[cfg(test)]
fn names_from<R: GitRunner>(runner: &R, root: &Path, args: &[&str]) -> Vec<String> {
    runner
        .run(root, args)
        .map(|raw| {
            raw.split('\0')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Merge one Run's worktree back — UR9.3, UR9.7.
///
/// Conflicts are reported and **aborted**, not left in the tree. Leaving the main
/// checkout mid-merge would be a second failure mode for the user to get out of, and
/// UR9.4's "leave the main checkout untouched" is the same promise on the abandon path;
/// the honest thing is to name the files and change nothing.
#[cfg(test)]
pub fn merge_with<R: GitRunner>(
    runner: &R,
    main_root: &Path,
    run_id: &str,
) -> Result<MergeOutcome, GitError> {
    validate_run_id(run_id)?;
    let path = worktree_path(main_root, run_id);
    ensure_worktree(&path, run_id)?;
    let branch = branch_name(run_id);

    stage_all(runner, &path)?;
    // Whether the Run wrote anything is asked of the worktree's index, not of the
    // diff text: an empty diff and a failed diff read the same as a string.
    let pending = names_from(runner, &path, &["diff", "--cached", "--name-only", "-z"]);
    if pending.is_empty()
        && runner
            .run(&path, &["log", "-1", "--format=%H", &branch])?
            .trim()
            == runner.run(main_root, &["rev-parse", "HEAD"])?.trim()
    {
        return Ok(MergeOutcome::Nothing);
    }
    if !pending.is_empty() {
        runner.run(
            &path,
            &["commit", "--no-verify", "-m", &format!("zoc: run {run_id}")],
        )?;
    }

    match runner.run(main_root, &["merge", "--no-commit", "--no-ff", &branch]) {
        Ok(_) => Ok(MergeOutcome::Staged {
            paths: names_from(
                runner,
                main_root,
                &["diff", "--cached", "--name-only", "-z"],
            ),
        }),
        Err(GitError::CommandFailed { .. }) => {
            let paths = names_from(
                runner,
                main_root,
                &["diff", "--name-only", "--diff-filter=U", "-z"],
            );
            // Abort before reporting, so the surface's "resolve, keep, or abandon" is
            // offered against a checkout that is in a state the user recognises.
            runner.run(main_root, &["merge", "--abort"]).ok();
            Ok(MergeOutcome::Conflicts { paths })
        }
        Err(other) => Err(other),
    }
}

/// Remove one Run's worktree and branch — UR9.4.
///
/// A retry cleans up a remaining owner branch without pruning other registered worktrees.
fn remove_recorded_with<R: GitRunner>(
    runner: &R,
    main_root: &Path,
    run_id: &str,
    expected: Option<&WorkspaceRef>,
) -> Result<(), GitError> {
    validate_run_id(run_id)?;
    let path = safe_worktree_path(main_root, run_id, false)?;
    let path_arg = path.display().to_string();
    if path.exists() {
        capture_with(runner, main_root, &RunRoots::default(), run_id, expected)?;
        runner.run(main_root, &["worktree", "remove", "--force", &path_arg])?;
    }
    let branch = branch_name(run_id);
    if !runner
        .run(main_root, &["branch", "--list", &branch])?
        .trim()
        .is_empty()
    {
        runner.run(main_root, &["branch", "-D", &branch])?;
    }
    Ok(())
}

fn main_root(workspace: &WorkspaceState) -> Result<PathBuf, GitError> {
    workspace.get().ok_or(GitError::NoWorkspace)
}

/// Isolate one Run and bind it — UR9.1. Binding is what redirects the bridge's writes.
///
/// Both callers route through this: the Tauri command below, and the bridge's
/// `/workspace/isolate`, which Agent_Runtime calls at the moment a Run is granted a
/// Slot. One function because the binding is the whole mechanism — an isolation that
/// is created and not bound is a directory nothing will ever write to.
pub fn isolate_run(
    workspace: &WorkspaceState,
    roots: &RunRoots,
    run_id: &str,
) -> Result<Isolation, GitError> {
    let main = workspace.root.lock();
    isolate_at(main.as_deref().ok_or(GitError::NoWorkspace)?, roots, run_id)
}

pub fn isolate_at(main: &Path, roots: &RunRoots, run_id: &str) -> Result<Isolation, GitError> {
    if roots.is_retired(run_id) {
        return Err(recovery_error(
            "A retired run identity cannot create a new worktree.",
        ));
    }
    if let Some(existing) = roots.get(run_id) {
        roots.validate_main(main, run_id)?;
        roots.validate_identity(run_id).map_err(recovery_error)?;
        return Ok(existing);
    }
    let isolation = create_with(&WorktreeGit, main, run_id)?;
    if isolation.isolated {
        let captured = capture_with(&WorktreeGit, main, roots, run_id, None)?;
        roots.bind_initial(&isolation, &captured)?;
    }
    Ok(isolation)
}

/// Isolate one Run — UR9.1.
#[tauri::command]
pub fn worktree_create(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    roots: tauri::State<'_, Arc<RunRoots>>,
    run_id: String,
) -> Result<Isolation, GitError> {
    isolate_run(&workspace, &roots, &run_id)
}

/// Abandon the Run: its worktree and branch go, the main checkout is untouched — UR9.4.
#[tauri::command]
pub fn worktree_remove(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    roots: tauri::State<'_, Arc<RunRoots>>,
    run_id: String,
) -> Result<(), GitError> {
    let main = workspace.root.lock();
    abandon_at(
        main.as_deref().ok_or(GitError::NoWorkspace)?,
        &roots,
        &run_id,
    )
}

fn abandon_at(main: &Path, roots: &RunRoots, run_id: &str) -> Result<(), GitError> {
    roots.validate_main(main, run_id)?;
    let mut state = roots.state.lock();
    if state.retired.contains(run_id) {
        return Ok(());
    }
    let owner = state
        .owners
        .get(run_id)
        .map(String::as_str)
        .unwrap_or(run_id);
    if state.read_only.contains(run_id)
        && state.owners.iter().any(|(id, other_owner)| {
            other_owner == owner && !state.read_only.contains(id) && !state.retired.contains(id)
        })
    {
        return Err(recovery_error(
            "A newer writing attempt owns this worktree.",
        ));
    }
    let aliases: Vec<_> = state
        .owners
        .iter()
        .filter(|(_, value)| value.as_str() == owner)
        .map(|(id, _)| id.clone())
        .collect();
    if aliases
        .iter()
        .map(String::as_str)
        .chain([run_id])
        .any(|id| state.effects.contains_key(id))
    {
        return Err(recovery_error(
            "Wait for active commands and file changes before removing this worktree.",
        ));
    }
    remove_recorded_with(&WorktreeGit, main, owner, state.workspaces.get(run_id))?;
    for id in aliases.into_iter().chain([run_id.to_string()]) {
        state.bound.remove(&id);
        state.workspaces.remove(&id);
        state.retired.insert(id.clone());
        state.read_only.insert(id);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_recovery_restores_real_git_worktree_after_roots_restart() {
        let repo = temp_repo();
        let old = RunRoots::default();
        let isolated = isolate_at(repo.path(), &old, "run_1").expect("isolate");
        let saved =
            capture_with(&SystemGitRunner, repo.path(), &old, "run_1", None).expect("capture");
        std::fs::write(
            Path::new(&isolated.root).join("a.txt"),
            "retained edited bytes\n",
        )
        .expect("edit");
        let fresh = RunRoots::default();
        let restored = restore_with(
            &SystemGitRunner,
            repo.path(),
            &fresh,
            RestoreWorktree {
                run_id: "continued_run",
                owner: "run_1",
                previous: "run_1",
                checkpoint_run: "run_1",
                read_only: false,
                expected: Some(&saved),
            },
        )
        .expect("restore");
        assert_eq!(restored.workspace.root, isolated.root);
        assert_eq!(fresh.owner_for("continued_run").as_deref(), Some("run_1"));
        assert_eq!(
            std::fs::read(Path::new(&restored.workspace.root).join("a.txt")).unwrap(),
            b"retained edited bytes\n"
        );
        assert_ne!(
            std::fs::read(repo.path().join("a.txt")).unwrap(),
            b"retained edited bytes\n"
        );
    }

    #[test]
    fn native_recovery_abandon_respects_handoff_and_retires_all_aliases() {
        let repo = temp_repo();
        let main = repo.path();
        let roots = RunRoots::default();
        let original = isolate_at(main, &roots, "first").unwrap();
        let saved = capture_with(&WorktreeGit, main, &roots, "first", None).unwrap();
        restore_with(
            &WorktreeGit,
            main,
            &roots,
            RestoreWorktree {
                run_id: "second",
                owner: "first",
                previous: "first",
                checkpoint_run: "first",
                read_only: false,
                expected: Some(&saved),
            },
        )
        .unwrap();
        assert!(abandon_at(main, &roots, "first").is_err());
        let lease = roots.begin_effect("second").unwrap();
        assert!(abandon_at(main, &roots, "second").is_err());
        assert!(Path::new(&original.root).exists());
        drop(lease);
        abandon_at(main, &roots, "second").unwrap();
        assert!(!Path::new(&original.root).exists());
        let workspace = WorkspaceState::default();
        workspace.set(Some(main.to_path_buf()));
        for id in ["first", "second"] {
            assert!(root_for_run(&workspace, &roots, id).is_none());
            assert!(roots.begin_effect(id).is_err());
            assert!(isolate_at(main, &roots, id).is_err());
            abandon_at(main, &roots, id).unwrap();
        }
        assert!(main.join("a.txt").is_file());
    }

    #[test]
    fn native_recovery_scopes_isolation_to_the_selected_repository() {
        let first = temp_repo();
        let other = temp_repo();
        let nested = first.path().join("selected-folder");
        std::fs::create_dir(&nested).unwrap();
        let roots = RunRoots::default();
        assert!(isolate_at(&nested, &roots, "task").is_err());
        assert!(!nested.join(".zoc").exists());
        isolate_at(first.path(), &roots, "task").unwrap();
        assert!(isolate_at(other.path(), &roots, "task").is_err());
        assert!(abandon_at(other.path(), &roots, "task").is_err());
        let workspace = WorkspaceState::default();
        workspace.set(Some(other.path().to_path_buf()));
        assert!(root_for_run(&workspace, &roots, "task").is_none());
        assert!(confine_for_run(&workspace, &roots, "task", Path::new("a.txt")).is_err());
    }

    // Feature: zoc-agent-chat-rebuild R10.2 — legacy renderer APIs cannot bypass hunk review.
    #[test]
    fn renderer_cannot_call_legacy_diff_or_merge() {
        let handlers = include_str!("lib.rs");
        let manifest = include_str!("../build.rs");
        let capability = include_str!("../capabilities/default.json");
        for legacy in ["diff", "merge"] {
            assert!(!handlers.contains(&format!("worktree::worktree_{legacy},")));
            assert!(!manifest.contains(&format!("\"worktree_{legacy}\"")));
            assert!(!capability.contains(&format!("\"allow-worktree-{legacy}\"")));
        }
        for command in ["preview", "apply"] {
            assert!(handlers.contains(&format!("worktree::review::worktree_review_{command},")));
            assert!(manifest.contains(&format!("\"worktree_review_{command}\"")));
            assert!(capability.contains(&format!("\"allow-worktree-review-{command}\"")));
        }
    }

    type FakeAnswer = dyn Fn(&[&str]) -> Result<String, GitError> + Send + Sync;

    /// A runner that records what it was asked and answers from a script.
    ///
    /// Only used where a real repository would prove less: that a bad `run_id` is refused
    /// *before* git runs, and that the two degradations are reported rather than raised.
    /// Everything else uses real git, because a fake `worktree add` proves nothing about
    /// whether two Runs can collide.
    struct FakeRunner {
        calls: Mutex<Vec<Vec<String>>>,
        answer: Box<FakeAnswer>,
    }

    impl FakeRunner {
        fn new(
            answer: impl Fn(&[&str]) -> Result<String, GitError> + Send + Sync + 'static,
        ) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                answer: Box::new(answer),
            }
        }

        fn calls(&self) -> Vec<Vec<String>> {
            self.calls.lock().clone()
        }
    }

    impl GitRunner for FakeRunner {
        fn run(&self, _root: &Path, args: &[&str]) -> Result<String, GitError> {
            self.calls
                .lock()
                .push(args.iter().map(|a| a.to_string()).collect());
            (self.answer)(args)
        }
    }

    fn git(root: &Path, args: &[&str]) -> String {
        SystemGitRunner
            .run(root, args)
            .unwrap_or_else(|err| panic!("git {args:?} failed: {err:?}"))
    }

    /// A real repository with one commit, which is the minimum `worktree add` needs.
    pub(super) fn temp_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("temp");
        let root = dir.path();
        git(root, &["init", "-q", "."]);
        git(root, &["config", "user.email", "test@example.com"]);
        git(root, &["config", "user.name", "Test"]);
        git(root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(root.join("a.txt"), "one\ntwo\n").expect("write");
        git(root, &["add", "-A"]);
        git(root, &["commit", "-q", "-m", "init"]);
        dir
    }

    // ── The `run_id` is a trust boundary (UR9.1) ──────────────────────────────

    #[test]
    fn a_traversing_run_id_is_refused_before_git_runs() {
        for bad in ["../..", "a/b", ".hidden", "", "a b", "a;rm"] {
            let runner = FakeRunner::new(|_| Ok(String::new()));
            let refused = create_with(&runner, Path::new("/tmp/does-not-matter"), bad);
            assert!(
                matches!(refused, Err(GitError::CommandFailed { .. })),
                "{bad:?}"
            );
            // The point of the check is that it happens *first*: a `--force` aimed at
            // `.zoc/worktrees/../..` would be aimed at the user's own checkout.
            assert!(runner.calls().is_empty(), "{bad:?} reached git");
        }
    }

    #[test]
    fn remove_refuses_a_traversing_run_id_too() {
        let runner = FakeRunner::new(|_| Ok(String::new()));
        assert!(remove_recorded_with(&runner, Path::new("/tmp/nope"), "../..", None).is_err());
        assert!(runner.calls().is_empty());
    }

    // ── Degrading rather than failing (UR9.6) ─────────────────────────────────

    #[test]
    fn a_non_repository_degrades_to_the_single_checkout_and_says_so() {
        let runner = FakeRunner::new(|_| {
            Err(GitError::CommandFailed {
                subcommand: "rev-parse".to_string(),
                output: "not a git repository".to_string(),
            })
        });
        let isolation = create_with(&runner, Path::new("/tmp/plain-folder"), "run_1")
            .expect("degradation is not an error");
        assert!(!isolation.isolated);
        assert_eq!(isolation.root, "/tmp/plain-folder");
        assert_eq!(isolation.branch, None);
        let reason = isolation.reason.expect("UR9.6 asks for the reason");
        assert!(reason.contains("not a git repository"), "{reason}");
        // Nothing was created, so nothing needs cleaning up.
        assert_eq!(runner.calls().len(), 1);
    }

    #[test]
    fn a_missing_git_degrades_and_names_git() {
        let runner = FakeRunner::new(|_| {
            Err(GitError::GitUnavailable {
                detail: "no such file".to_string(),
            })
        });
        let isolation =
            create_with(&runner, Path::new("/tmp/no-git"), "run_1").expect("still runs");
        assert!(!isolation.isolated);
        let reason = isolation.reason.expect("UR9.6 asks for the reason");
        assert!(reason.contains("git"), "{reason}");
        assert!(reason.contains("no such file"), "{reason}");
    }

    #[test]
    fn a_degraded_isolation_is_never_bound() {
        let roots = RunRoots::default();
        let workspace = WorkspaceState::default();
        workspace.set(Some(PathBuf::from("/tmp/plain-folder")));
        roots.bind(&Isolation::degraded(
            "run_1",
            Path::new("/tmp/plain-folder"),
            "no repo".to_string(),
        ));
        assert_eq!(roots.root_for("run_1"), None);
        // …and the Run still resolves, against the main checkout.
        assert_eq!(
            root_for_run(&workspace, &roots, "run_1"),
            Some(PathBuf::from("/tmp/plain-folder"))
        );
    }

    // ── The lifecycle, against real git (UR9.1–UR9.4, UR9.7) ──────────────────

    #[test]
    fn create_makes_a_worktree_on_its_own_branch() {
        let repo = temp_repo();
        let root = repo.path();
        let isolation = create_with(&SystemGitRunner, root, "run_1").expect("create");

        assert!(isolation.isolated);
        assert_eq!(isolation.reason, None);
        assert_eq!(isolation.branch.as_deref(), Some("zoc/run/run_1"));
        assert_eq!(
            Path::new(&isolation.root),
            root.join(".zoc/worktrees/run_1")
        );
        assert!(Path::new(&isolation.root).join("a.txt").exists());
        // The base is what the diff will later be taken against.
        assert_eq!(
            isolation.base.as_deref(),
            Some(git(root, &["rev-parse", "--abbrev-ref", "HEAD"]).trim())
        );
    }

    #[test]
    fn create_is_idempotent_for_a_resumed_run() {
        let repo = temp_repo();
        let first = create_with(&SystemGitRunner, repo.path(), "run_1").expect("create");
        let second = create_with(&SystemGitRunner, repo.path(), "run_1").expect("adopt");
        assert_eq!(first, second);
    }

    /// The nested worktree must not become a gitlink in the user's own history.
    ///
    /// `add -A` is what every checkpoint runs, so without the exclude an isolated Run
    /// would start committing pointers to throwaway worktrees.
    #[test]
    fn the_worktree_dir_is_excluded_from_the_main_index() {
        let repo = temp_repo();
        let root = repo.path();
        create_with(&SystemGitRunner, root, "run_1").expect("create");

        std::fs::write(root.join("a.txt"), "one\ntwo\nthree\n").expect("write");
        git(root, &["add", "-A"]);
        let staged = git(root, &["diff", "--cached", "--name-only"]);
        assert!(staged.contains("a.txt"), "{staged}");
        assert!(!staged.contains(".zoc"), "{staged}");
    }

    #[test]
    fn a_diff_shows_what_the_run_wrote_and_the_main_checkout_does_not_have_it() {
        let repo = temp_repo();
        let root = repo.path();
        let isolation = create_with(&SystemGitRunner, root, "run_1").expect("create");
        let worktree = PathBuf::from(&isolation.root);
        std::fs::write(worktree.join("new.txt"), "written by the run\n").expect("write");

        let diff = diff_with(
            &SystemGitRunner,
            root,
            "run_1",
            isolation.base.as_deref().expect("base"),
        )
        .expect("diff");
        assert!(diff.contains("new.txt"), "{diff}");
        assert!(diff.contains("written by the run"), "{diff}");
        // UR9.2: the main checkout does not have it, and nothing there is dirty.
        assert!(!root.join("new.txt").exists());
        assert_eq!(git(root, &["status", "--porcelain"]).trim(), "");
    }

    #[test]
    fn a_run_that_wrote_nothing_merges_to_nothing() {
        let repo = temp_repo();
        create_with(&SystemGitRunner, repo.path(), "run_1").expect("create");
        assert_eq!(
            merge_with(&SystemGitRunner, repo.path(), "run_1").expect("merge"),
            MergeOutcome::Nothing
        );
    }

    /// UR9.3 — merged, and left **staged**. A review that ends in an automatic commit is
    /// not a review, so the assertion is on `HEAD` being unmoved as much as on the stage.
    #[test]
    fn a_merge_stages_the_change_without_committing_it() {
        let repo = temp_repo();
        let root = repo.path();
        let head_before = git(root, &["rev-parse", "HEAD"]).trim().to_string();
        let isolation = create_with(&SystemGitRunner, root, "run_1").expect("create");
        std::fs::write(
            PathBuf::from(&isolation.root).join("new.txt"),
            "from the run\n",
        )
        .expect("write");

        let outcome = merge_with(&SystemGitRunner, root, "run_1").expect("merge");
        let MergeOutcome::Staged { paths } = outcome else {
            panic!("expected a staged merge, got {outcome:?}");
        };
        assert!(paths.iter().any(|p| p == "new.txt"), "{paths:?}");
        assert_eq!(git(root, &["rev-parse", "HEAD"]).trim(), head_before);
        assert_eq!(
            std::fs::read_to_string(root.join("new.txt")).expect("read"),
            "from the run\n"
        );
    }

    /// UR9.7 — the conflict is named, and the main checkout is left exactly as it was:
    /// not mid-merge, and with the user's own content still in the file.
    #[test]
    fn a_conflicting_merge_is_reported_and_the_main_checkout_is_left_alone() {
        let repo = temp_repo();
        let root = repo.path();
        let isolation = create_with(&SystemGitRunner, root, "run_1").expect("create");
        std::fs::write(PathBuf::from(&isolation.root).join("a.txt"), "run's line\n")
            .expect("write");
        std::fs::write(root.join("a.txt"), "the user's line\n").expect("write");
        git(root, &["add", "-A"]);
        git(root, &["commit", "-q", "-m", "the user's edit"]);
        let head_before = git(root, &["rev-parse", "HEAD"]).trim().to_string();

        let outcome = merge_with(&SystemGitRunner, root, "run_1").expect("merge");
        let MergeOutcome::Conflicts { paths } = outcome else {
            panic!("expected conflicts, got {outcome:?}");
        };
        assert_eq!(paths, vec!["a.txt".to_string()]);
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).expect("read"),
            "the user's line\n",
            "nothing is resolved on the user's behalf"
        );
        assert_eq!(git(root, &["rev-parse", "HEAD"]).trim(), head_before);
        assert_eq!(git(root, &["status", "--porcelain"]).trim(), "");
    }

    #[test]
    fn remove_takes_the_worktree_and_branch_and_is_idempotent() {
        let repo = temp_repo();
        let root = repo.path();
        let isolation = create_with(&SystemGitRunner, root, "run_1").expect("create");
        // Uncommitted work in the worktree: an abandon discards it deliberately, which is
        // why `remove` passes `--force`.
        std::fs::write(PathBuf::from(&isolation.root).join("scratch.txt"), "wip\n").expect("write");

        remove_recorded_with(&SystemGitRunner, root, "run_1", None).expect("remove");
        assert!(!Path::new(&isolation.root).exists());
        assert!(!git(root, &["branch", "--list", "zoc/run/run_1"]).contains("zoc/run/run_1"));
        // UR9.4: the main checkout is untouched, and a second abandon is not an error.
        assert_eq!(git(root, &["status", "--porcelain"]).trim(), "");
        remove_recorded_with(&SystemGitRunner, root, "run_1", None)
            .expect("removing twice is not an error");
    }

    // ── [Guard] task 11.2 / UR9.2 ─────────────────────────────────────────────

    /// Two concurrent isolated Runs never write the same path in one checkout.
    ///
    /// Written against [`confine_for_run`] because that is the function the loopback bridge
    /// calls for every read, every write and every command's `cwd` — a guard against the
    /// lifecycle alone would pass while the bridge still resolved both Runs to the main
    /// checkout. Real threads and real writes: the claim is about the filesystem.
    #[test]
    fn two_concurrent_isolated_runs_cannot_write_the_same_path() {
        let repo = temp_repo();
        let root = repo.path();
        let workspace = WorkspaceState::default();
        workspace.set(Some(root.to_path_buf()));
        let roots = RunRoots::default();

        for run in ["run_a", "run_b"] {
            let isolation = create_with(&SystemGitRunner, root, run).expect("create");
            assert!(isolation.isolated);
            roots.bind(&isolation);
        }

        // The same relative path from both Runs, at the same time.
        std::thread::scope(|scope| {
            for (run, content) in [("run_a", "a wrote this\n"), ("run_b", "b wrote this\n")] {
                let workspace = &workspace;
                let roots = &roots;
                scope.spawn(move || {
                    let target =
                        confine_for_run(workspace, roots, run, Path::new("src/shared.txt"))
                            .expect("confined");
                    std::fs::create_dir_all(target.parent().expect("parent")).expect("mkdir");
                    std::fs::write(&target, content).expect("write");
                });
            }
        });

        let a = root.join(".zoc/worktrees/run_a/src/shared.txt");
        let b = root.join(".zoc/worktrees/run_b/src/shared.txt");
        assert_ne!(a, b);
        assert_eq!(std::fs::read_to_string(&a).expect("a"), "a wrote this\n");
        assert_eq!(std::fs::read_to_string(&b).expect("b"), "b wrote this\n");
        // Neither of them touched the one checkout they would have shared.
        assert!(!root.join("src/shared.txt").exists());
        assert_eq!(git(root, &["status", "--porcelain"]).trim(), "");
    }

    /// The confinement is not weakened by resolving against a worktree: a Run cannot
    /// escape its own root either.
    #[test]
    fn an_isolated_run_cannot_escape_its_worktree() {
        let repo = temp_repo();
        let root = repo.path();
        let workspace = WorkspaceState::default();
        workspace.set(Some(root.to_path_buf()));
        let roots = RunRoots::default();
        roots.bind(&create_with(&SystemGitRunner, root, "run_1").expect("create"));

        for escape in ["../../a.txt", "../../../etc/passwd", "/etc/passwd"] {
            assert!(
                confine_for_run(&workspace, &roots, "run_1", Path::new(escape)).is_err(),
                "{escape} was not refused"
            );
        }
    }
}
