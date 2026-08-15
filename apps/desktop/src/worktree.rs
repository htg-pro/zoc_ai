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
//! [`remove_with`] passes `--force` to `worktree remove` and `-D` to `branch`, because
//! an abandoned Run is abandoned *with* its uncommitted work and git otherwise refuses
//! to discard it. Both are confined to a path this module built and a branch under
//! `zoc/run/`, which is why [`validate_run_id`] refuses anything that is not a plain
//! name: a `run_id` of `../..` would point that `--force` at the user's own checkout.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;

use crate::git::{ensure_repository, GitError, GitRunner, SystemGitRunner};
use crate::workspace::{ensure_within_root, WorkspaceState};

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
    bound: Mutex<HashMap<String, Isolation>>,
}

impl RunRoots {
    /// Record an isolation. A degraded one is deliberately **not** stored — there is
    /// nothing to resolve against but the main root, and storing it would mean
    /// `root_for` had to know the difference.
    pub fn bind(&self, isolation: &Isolation) {
        if !isolation.isolated {
            return;
        }
        self.bound
            .lock()
            .insert(isolation.run_id.clone(), isolation.clone());
    }

    pub fn unbind(&self, run_id: &str) -> Option<Isolation> {
        self.bound.lock().remove(run_id)
    }

    /// The root this Run's paths resolve against, or `None` when it is not isolated.
    pub fn root_for(&self, run_id: &str) -> Option<PathBuf> {
        self.bound
            .lock()
            .get(run_id)
            .map(|i| PathBuf::from(&i.root))
    }

    pub fn get(&self, run_id: &str) -> Option<Isolation> {
        self.bound.lock().get(run_id).cloned()
    }
}

/// The root one Run's paths resolve against (UR9.1).
///
/// The single place the two cases meet: an isolated Run gets its worktree, everything
/// else gets the main checkout. Callers pass the Run's id and never choose.
pub fn root_for_run(workspace: &WorkspaceState, roots: &RunRoots, run_id: &str) -> Option<PathBuf> {
    roots.root_for(run_id).or_else(|| workspace.get())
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
    let Ok(common) = runner.run(main_root, &["rev-parse", "--git-common-dir"]) else {
        return;
    };
    let common = common.trim();
    if common.is_empty() {
        return;
    }
    let info = main_root.join(common).join("info");
    let exclude = info.join("exclude");
    let existing = std::fs::read_to_string(&exclude).unwrap_or_default();
    if existing.lines().any(|line| line.trim() == ".zoc/") {
        return;
    }
    if std::fs::create_dir_all(&info).is_err() {
        return;
    }
    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(".zoc/\n");
    let _ = std::fs::write(&exclude, next);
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

    let base = base_of(runner, main_root)?;
    let path = worktree_path(main_root, run_id);
    let branch = branch_name(run_id);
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
        return Ok(isolated);
    }

    let path_arg = path.display().to_string();
    runner.run(
        main_root,
        &["worktree", "add", "-b", &branch, &path_arg, &base],
    )?;
    Ok(isolated)
}

/// Stage everything the Run wrote, inside its own worktree.
///
/// The worktree has its own index (`.git/worktrees/<name>/index`), so this touches
/// nothing in the main checkout — and it is what makes created and deleted files show
/// up in a diff at all, which `git diff <base>` alone would miss for an untracked file.
fn stage_all<R: GitRunner>(runner: &R, worktree: &Path) -> Result<(), GitError> {
    runner.run(worktree, &["add", "-A"]).map(|_| ())
}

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
/// Idempotent: an already-removed worktree still prunes and still deletes the branch, so
/// abandoning twice is not an error the surface has to explain.
pub fn remove_with<R: GitRunner>(
    runner: &R,
    main_root: &Path,
    run_id: &str,
) -> Result<(), GitError> {
    validate_run_id(run_id)?;
    let path = worktree_path(main_root, run_id);
    let path_arg = path.display().to_string();
    if path.exists() {
        runner.run(main_root, &["worktree", "remove", "--force", &path_arg])?;
    }
    runner.run(main_root, &["worktree", "prune"]).ok();
    // Best effort: a branch that was already merged and deleted, or never created
    // because the add failed, must not turn an abandon into a failure.
    runner
        .run(main_root, &["branch", "-D", &branch_name(run_id)])
        .ok();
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
    let isolation = create_with(&SystemGitRunner, &main_root(workspace)?, run_id)?;
    roots.bind(&isolation);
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

/// The Run's diff, for the review surface UR9.3 puts in front of the merge.
///
/// The base comes from the binding, because that is what the worktree was branched
/// from. An unbound Run — a worktree that survived a restart — falls back to the
/// worktree's own `HEAD`, which is the same commit until something is committed there.
#[tauri::command]
pub fn worktree_diff(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    roots: tauri::State<'_, Arc<RunRoots>>,
    run_id: String,
) -> Result<String, GitError> {
    let base = roots
        .get(&run_id)
        .and_then(|i| i.base)
        .unwrap_or_else(|| "HEAD".to_string());
    diff_with(&SystemGitRunner, &main_root(&workspace)?, &run_id, &base)
}

/// Merge the reviewed Run back, staged — UR9.3, UR9.7.
#[tauri::command]
pub fn worktree_merge(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    run_id: String,
) -> Result<MergeOutcome, GitError> {
    merge_with(&SystemGitRunner, &main_root(&workspace)?, &run_id)
}

/// Abandon the Run: its worktree and branch go, the main checkout is untouched — UR9.4.
#[tauri::command]
pub fn worktree_remove(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    roots: tauri::State<'_, Arc<RunRoots>>,
    run_id: String,
) -> Result<(), GitError> {
    remove_with(&SystemGitRunner, &main_root(&workspace)?, &run_id)?;
    roots.unbind(&run_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A runner that records what it was asked and answers from a script.
    ///
    /// Only used where a real repository would prove less: that a bad `run_id` is refused
    /// *before* git runs, and that the two degradations are reported rather than raised.
    /// Everything else uses real git, because a fake `worktree add` proves nothing about
    /// whether two Runs can collide.
    struct FakeRunner {
        calls: Mutex<Vec<Vec<String>>>,
        answer: Box<dyn Fn(&[&str]) -> Result<String, GitError> + Send + Sync>,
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
    fn temp_repo() -> tempfile::TempDir {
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
        assert!(remove_with(&runner, Path::new("/tmp/nope"), "../..").is_err());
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

        remove_with(&SystemGitRunner, root, "run_1").expect("remove");
        assert!(!Path::new(&isolation.root).exists());
        assert!(!git(root, &["branch", "--list", "zoc/run/run_1"]).contains("zoc/run/run_1"));
        // UR9.4: the main checkout is untouched, and a second abandon is not an error.
        assert_eq!(git(root, &["status", "--porcelain"]).trim(), "");
        remove_with(&SystemGitRunner, root, "run_1").expect("removing twice is not an error");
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
