//! Feature: zoc-agent-chat-rebuild R10 — local branches and inspected merge conflict recovery.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use zoc_studio_hotpath::checkpoint::{CheckpointStore, PlannedChange};
use zoc_studio_hotpath::transaction::Transaction;
const TEXT_LIMIT: usize = 2_000_000;

#[derive(Debug, Serialize)]
pub struct GitLocalBranch {
    pub name: String,
    pub current: bool,
    pub head: String,
    pub checked_out: bool,
}
#[derive(Debug, Serialize, Clone)]
pub struct GitConflictSide {
    pub present: bool,
    pub digest: String,
    pub text: Option<String>,
    pub mode: Option<String>,
    pub unavailable_reason: Option<String>,
}
#[derive(Debug, Serialize)]
pub struct GitConflictPreview {
    pub path: String,
    pub base: GitConflictSide,
    pub ours: GitConflictSide,
    pub theirs: GitConflictSide,
    pub working: GitConflictSide,
    pub unavailable_reason: Option<String>,
}
pub struct Extras {
    pub branches: Vec<GitLocalBranch>,
    pub operation: Option<String>,
    pub conflicts: Vec<GitConflictPreview>,
    pub identity: String,
}
fn fail(message: impl Into<String>) -> GitError {
    GitError::CommandFailed {
        subcommand: "workspace-git".into(),
        output: message.into(),
    }
}
fn hash(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}
fn absent() -> GitConflictSide {
    GitConflictSide {
        present: false,
        digest: "absent:0".into(),
        text: None,
        mode: None,
        unavailable_reason: None,
    }
}
fn text_side(bytes: Vec<u8>, mode: String) -> GitConflictSide {
    let digest = hash(&bytes);
    let reason = if mode != "100644" && mode != "100755" {
        Some("Symlink and submodule conflicts require an external Git client.".into())
    } else if bytes.len() > TEXT_LIMIT {
        Some("This conflict exceeds the 2 MB text review limit.".into())
    } else if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
        Some("Binary conflicts require an external Git client.".into())
    } else {
        None
    };
    GitConflictSide {
        present: true,
        digest,
        text: if reason.is_none() {
            String::from_utf8(bytes).ok()
        } else {
            None
        },
        mode: Some(mode),
        unavailable_reason: reason,
    }
}
fn blob(root: &Path, mode: &str, oid: &str) -> Result<GitConflictSide, GitError> {
    if !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) || !matches!(oid.len(), 40 | 64) {
        return Err(fail("The conflict index contains an invalid object ID."));
    }
    if !["100644", "100755"].contains(&mode) {
        return Ok(text_side(Vec::new(), mode.into()));
    }
    let size: usize = SystemGitRunner
        .run(root, &["cat-file", "-s", oid])?
        .trim()
        .parse()
        .map_err(|_| fail("The conflict blob size is unavailable."))?;
    if size > TEXT_LIMIT {
        return Ok(GitConflictSide {
            present: true,
            digest: format!("git:{oid}"),
            text: None,
            mode: Some(mode.into()),
            unavailable_reason: Some("This conflict exceeds the 2 MB text review limit.".into()),
        });
    }
    let output = SystemGitRunner.run_bytes(root, &["cat-file", "blob", oid], TEXT_LIMIT)?;
    if output.len() != size {
        return Err(fail("The immutable conflict blob could not be read."));
    }
    Ok(text_side(output, mode.into()))
}
fn working(root: &Path, path: &str) -> Result<GitConflictSide, GitError> {
    let target = crate::workspace::ensure_within_root(root, Path::new(path)).map_err(fail)?;
    let meta = match fs::symlink_metadata(&target) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(absent()),
        Err(error) => return Err(fail(error.to_string())),
        Ok(meta) => meta,
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(fail("Only regular conflict files can be resolved here."));
    }
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            "100755"
        } else {
            "100644"
        }
    };
    #[cfg(not(unix))]
    let mode = "100644";
    let file = fs::File::open(&target).map_err(|error| fail(error.to_string()))?;
    let mut bytes = Vec::new();
    (&file)
        .take(TEXT_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| fail(error.to_string()))?;
    let after = file.metadata().map_err(|error| fail(error.to_string()))?;
    let current = fs::symlink_metadata(&target).map_err(|error| fail(error.to_string()))?;
    if meta.len() != after.len()
        || meta.modified().ok() != after.modified().ok()
        || after.len() != current.len()
        || after.modified().ok() != current.modified().ok()
        || current.file_type().is_symlink()
    {
        return Err(fail("A conflict file changed during review. Refresh Git."));
    }
    Ok(text_side(bytes, mode.into()))
}
fn git_path(root: &Path, name: &str) -> Result<PathBuf, GitError> {
    let output = SystemGitRunner.run(root, &["rev-parse", "--git-path", name])?;
    let path = PathBuf::from(output.trim());
    Ok(if path.is_absolute() {
        path
    } else {
        root.join(path)
    })
}
pub fn extras(root: &Path, status: &GitStatus) -> Result<Extras, GitError> {
    let runner = SystemGitRunner;
    let raw = runner.run(
        root,
        &[
            "for-each-ref",
            "--sort=refname",
            "--format=%(refname:short)%00%(objectname)%00%(HEAD)%00%(worktreepath)",
            "refs/heads/",
        ],
    )?;
    let branches = raw
        .lines()
        .filter_map(|line| {
            let fields = line.split('\0').collect::<Vec<_>>();
            (fields.len() == 4).then(|| GitLocalBranch {
                name: fields[0].into(),
                head: fields[1].into(),
                current: fields[2] == "*",
                checked_out: !fields[3].is_empty(),
            })
        })
        .collect();
    let mut operation = None;
    let mut metadata = String::new();
    for (name, kind) in [
        ("MERGE_HEAD", "merge"),
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
        ("BISECT_LOG", "bisect"),
    ] {
        let path = git_path(root, name)?;
        if path.exists() {
            operation = Some(kind.to_string());
            metadata.push_str(name);
            if path.is_file() {
                let mut bytes = Vec::new();
                fs::File::open(path)
                    .map_err(|error| fail(error.to_string()))?
                    .take(TEXT_LIMIT as u64 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|error| fail(error.to_string()))?;
                if bytes.len() > TEXT_LIMIT {
                    return Err(fail("Git operation metadata exceeds the review limit."));
                }
                metadata.push_str(&hash(&bytes));
            }
        }
    }
    for name in ["ORIG_HEAD", "MERGE_MSG", "MERGE_MODE"] {
        let path = git_path(root, name)?;
        if path.is_file() {
            let mut bytes = Vec::new();
            fs::File::open(path)
                .map_err(|error| fail(error.to_string()))?
                .take(TEXT_LIMIT as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| fail(error.to_string()))?;
            if bytes.len() > TEXT_LIMIT {
                return Err(fail("Git operation metadata exceeds the review limit."));
            }
            metadata.push_str(name);
            metadata.push_str(&hash(&bytes));
        }
    }
    let index = runner.run(root, &["ls-files", "--unmerged", "-z"])?;
    let mut stages: BTreeMap<String, BTreeMap<u8, GitConflictSide>> = BTreeMap::new();
    for record in index.split('\0').filter(|record| !record.is_empty()) {
        let (fields, path) = record
            .split_once('\t')
            .ok_or_else(|| fail("The conflict index is malformed."))?;
        let fields = fields.split_whitespace().collect::<Vec<_>>();
        if fields.len() != 3 {
            return Err(fail("The conflict index is malformed."));
        }
        let stage = fields[2]
            .parse::<u8>()
            .map_err(|_| fail("The conflict stage is invalid."))?;
        if ![1, 2, 3].contains(&stage) {
            return Err(fail("The conflict stage is invalid."));
        }
        stages
            .entry(path.into())
            .or_default()
            .insert(stage, blob(root, fields[0], fields[1])?);
    }
    let mut conflicts = Vec::new();
    let mut text_bytes = 0;
    for entry in &status.conflicts {
        let mut sides = stages.remove(&entry.path).unwrap_or_default();
        let base = sides.remove(&1).unwrap_or_else(absent);
        let ours = sides.remove(&2).unwrap_or_else(absent);
        let theirs = sides.remove(&3).unwrap_or_else(absent);
        let working = working(root, &entry.path).unwrap_or_else(|error| GitConflictSide {
            present: true,
            digest: "unavailable:0".into(),
            text: None,
            mode: None,
            unavailable_reason: Some(match error {
                GitError::CommandFailed { output, .. } => output,
                _ => "The working conflict file is unavailable.".into(),
            }),
        });
        text_bytes += [&base, &ours, &theirs, &working]
            .iter()
            .filter_map(|side| side.text.as_ref())
            .map(String::len)
            .sum::<usize>();
        if text_bytes > 20_000_000 {
            return Err(fail("The conflicts exceed the 20 MB review limit."));
        }
        let mut unavailable_reason = [&base, &ours, &theirs, &working]
            .iter()
            .find_map(|side| side.unavailable_reason.clone());
        let modes: BTreeSet<_> = [&base, &ours, &theirs, &working]
            .iter()
            .filter_map(|side| side.mode.as_ref())
            .collect();
        if modes.len() > 1 {
            unavailable_reason = Some("File mode conflicts require an external Git client.".into());
        }
        conflicts.push(GitConflictPreview {
            path: entry.path.clone(),
            base,
            ours,
            theirs,
            working,
            unavailable_reason,
        });
    }
    let identity = serde_json::to_string(&(&branches, &operation, &conflicts, metadata, index))
        .map_err(|error| fail(error.to_string()))?;
    Ok(Extras {
        branches,
        operation,
        conflicts,
        identity,
    })
}
fn clean(snapshot: &GitWorkspaceSnapshot) -> bool {
    snapshot.status.staged.is_empty()
        && snapshot.status.unstaged.is_empty()
        && snapshot.status.untracked.is_empty()
        && snapshot.status.conflicts.is_empty()
}
fn paths_from(raw: &str) -> BTreeSet<String> {
    raw.split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect()
}
fn capture(
    root: &Path,
    store: &CheckpointStore,
    label: &str,
    paths: BTreeSet<String>,
) -> Result<String, GitError> {
    if paths.len() > 2000 {
        return Err(fail(
            "This Git action exceeds the 2000-file recovery limit.",
        ));
    }
    let mut total = 0;
    let mut changes = Vec::new();
    for path in paths {
        let target = crate::workspace::ensure_within_root(root, Path::new(&path)).map_err(fail)?;
        if let Ok(meta) = fs::symlink_metadata(target) {
            if !meta.is_file() || meta.len() > 20_000_000 {
                return Err(fail(
                    "A recovery file exceeds the 20 MB regular-file limit.",
                ));
            }
            total += meta.len();
        }
        if total > 100_000_000 {
            return Err(fail("This Git action exceeds the 100 MB recovery limit."));
        }
        changes.push(PlannedChange {
            path,
            action: "modify".into(),
            source_path: None,
        });
    }
    store
        .capture(root, "user-git", label, None, &changes)
        .map(|checkpoint| checkpoint.id)
        .map_err(|error| fail(error.to_string()))
}
fn recheck(root: &Path, expected: &str) -> Result<(), GitError> {
    if git_snapshot(root)?.token != expected {
        return Err(fail(
            "Git changed while recovery was saved. Refresh before acting.",
        ));
    }
    Ok(())
}
pub fn act(
    root: &Path,
    store: &CheckpointStore,
    snapshot: &GitWorkspaceSnapshot,
    args: &GitWorkspaceAction,
) -> Result<String, GitError> {
    let runner = SystemGitRunner;
    match args.operation.as_str() {
        "branch-create" | "branch-switch" => {
            if snapshot.operation.is_some() {
                return Err(fail(
                    "Complete or abort the current Git operation before changing branches.",
                ));
            }
            if !args.paths.is_empty() {
                return Err(fail("Branch actions do not accept file paths."));
            }
            let name = args
                .branch
                .as_deref()
                .filter(|name| {
                    !name.is_empty()
                        && !name.starts_with('-')
                        && !name.starts_with("zoc/")
                        && !name.chars().any(char::is_control)
                })
                .ok_or_else(|| {
                    fail("Enter a valid local branch name outside managed run branches.")
                })?;
            runner
                .run(root, &["check-ref-format", "--branch", name])
                .map_err(|_| fail("The local branch name is invalid."))?;
            runner
                .run(root, &["rev-parse", "--verify", "HEAD"])
                .map_err(|_| {
                    fail("Create the first commit before creating or switching branches.")
                })?;
            if args.operation == "branch-create" {
                if snapshot.branches.iter().any(|branch| branch.name == name) {
                    return Err(fail("This local branch already exists."));
                }
                runner.run(root, &["branch", "--", name, "HEAD"])?;
                return Ok(format!(
                    "Created local branch {name} at the current commit."
                ));
            }
            let branch = snapshot
                .branches
                .iter()
                .find(|branch| branch.name == name)
                .ok_or_else(|| fail("Choose a local branch from this exact snapshot."))?;
            if branch.checked_out {
                return Err(fail("This branch is already active in a worktree."));
            }
            if !clean(snapshot) {
                return Err(fail(
                    "Commit or discard all working and staged changes before switching branches.",
                ));
            }
            let changed = runner.run(
                root,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-renames",
                    "--name-only",
                    "-z",
                    "HEAD",
                    &branch.head,
                    "--",
                ],
            )?;
            let checkpoint = capture(root, store, "Switch local branch", paths_from(&changed))?;
            recheck(root, &snapshot.token)?;
            runner.run(root, &["switch", "--no-guess", "--", name])?;
            Ok(format!(
                "Switched to local branch {name}. Recovery checkpoint: {checkpoint}."
            ))
        }
        "resolve" => {
            if args.paths.len() != 1 {
                return Err(fail("Review and resolve one conflicting path at a time."));
            }
            let path = &args.paths[0];
            let file = snapshot
                .conflict_files
                .iter()
                .find(|file| &file.path == path)
                .ok_or_else(|| fail("Select a conflicting path from this exact snapshot."))?;
            if let Some(reason) = &file.unavailable_reason {
                return Err(fail(reason.clone()));
            }
            let target =
                crate::workspace::ensure_within_root(root, Path::new(path)).map_err(fail)?;
            let output = match args.resolution.as_deref() {
                Some("ours") => file.ours.text.as_ref().map(|text| text.as_bytes().to_vec()),
                Some("theirs") => file
                    .theirs
                    .text
                    .as_ref()
                    .map(|text| text.as_bytes().to_vec()),
                Some("manual") => {
                    let text = args
                        .content
                        .as_deref()
                        .ok_or_else(|| fail("Enter the reviewed resolution text."))?;
                    if text.len() > TEXT_LIMIT || text.contains('\0') {
                        return Err(fail(
                            "The edited resolution exceeds the text limit or contains binary data.",
                        ));
                    }
                    if text.lines().any(|line| {
                        ["<<<<<<<", "|||||||", "=======", ">>>>>>>"]
                            .iter()
                            .any(|marker| line.starts_with(marker))
                    }) {
                        return Err(fail(
                            "Remove every conflict marker before accepting the edited resolution.",
                        ));
                    }
                    Some(text.as_bytes().to_vec())
                }
                _ => return Err(fail("Choose ours, theirs, or an edited resolution.")),
            };
            let checkpoint = capture(
                root,
                store,
                "Resolve Git conflict",
                BTreeSet::from([path.clone()]),
            )?;
            recheck(root, &snapshot.token)?;
            let mut transaction = Transaction::new();
            if let Some(bytes) = output {
                let mode = if file.ours.mode.as_deref().or(file.theirs.mode.as_deref())
                    == Some("100755")
                {
                    0o755
                } else {
                    0o644
                };
                transaction.add_write_with_mode(
                    &target,
                    bytes,
                    if file.working.present {
                        None
                    } else {
                        Some(mode)
                    },
                );
            } else {
                transaction.add_delete(&target);
            }
            transaction
                .commit()
                .map_err(|error| fail(error.to_string()))?;
            if let Err(error) = runner.run(root, &["add", "--", path]) {
                let mut restore = Transaction::new();
                if let Some(text) = &file.working.text {
                    restore.add_write(&target, text.as_bytes());
                } else {
                    restore.add_delete(&target);
                }
                restore.commit().map_err(|error| fail(error.to_string()))?;
                return Err(error);
            }
            Ok(format!(
                "Resolved and staged {path}. Recovery checkpoint: {checkpoint}."
            ))
        }
        "abort" => {
            if snapshot.operation.as_deref() != Some("merge") {
                return Err(fail("Only an active merge can be aborted here. Use your Git client for other operations."));
            }
            if !args.paths.is_empty() {
                return Err(fail("Merge abort does not accept selected file paths."));
            }
            let original = runner.run(root, &["rev-parse", "--verify", "ORIG_HEAD"])?;
            let changed = runner.run(
                root,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-renames",
                    "--name-only",
                    "-z",
                    original.trim(),
                    "--",
                ],
            )?;
            let mut paths = paths_from(&changed);
            paths.extend(
                snapshot
                    .status
                    .staged
                    .iter()
                    .chain(snapshot.status.unstaged.iter())
                    .chain(snapshot.status.conflicts.iter())
                    .chain(snapshot.status.untracked.iter())
                    .map(|entry| entry.path.clone()),
            );
            let checkpoint = capture(root, store, "Abort Git merge", paths)?;
            recheck(root, &snapshot.token)?;
            runner.run(root, &["merge", "--abort"])?;
            Ok(format!("Aborted the merge. Reviewed file contents are saved in recovery checkpoint: {checkpoint}."))
        }
        _ => Err(fail("Unsupported Git action.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {
        repo: tempfile::TempDir,
        storage: tempfile::TempDir,
        workspace: WorkspaceState,
    }
    impl Fixture {
        fn new() -> Self {
            let repo = tempfile::tempdir().unwrap();
            let storage = tempfile::tempdir().unwrap();
            let runner = SystemGitRunner;
            runner.run(repo.path(), &["init", "-b", "main"]).unwrap();
            runner
                .run(repo.path(), &["config", "user.name", "Test"])
                .unwrap();
            runner
                .run(repo.path(), &["config", "user.email", "test@example.com"])
                .unwrap();
            runner
                .run(repo.path(), &["config", "commit.gpgsign", "false"])
                .unwrap();
            fs::write(repo.path().join("a.txt"), "base\n").unwrap();
            runner.run(repo.path(), &["add", "a.txt"]).unwrap();
            runner.run(repo.path(), &["commit", "-m", "base"]).unwrap();
            let workspace = WorkspaceState::default();
            workspace.set(Some(repo.path().to_path_buf()));
            Self {
                repo,
                storage,
                workspace,
            }
        }
        fn git(&self, args: &[&str]) -> String {
            SystemGitRunner.run(self.repo.path(), args).unwrap()
        }
        fn snapshot(&self) -> GitWorkspaceSnapshot {
            git_snapshot(self.repo.path()).unwrap()
        }
        fn action(&self, snapshot: &GitWorkspaceSnapshot, operation: &str) -> GitWorkspaceAction {
            GitWorkspaceAction {
                workspace_root: self.repo.path().to_string_lossy().into_owned(),
                expected_token: snapshot.token.clone(),
                operation: operation.into(),
                paths: vec![],
                message: Some("finish merge".into()),
                branch: None,
                resolution: None,
                content: None,
            }
        }
        fn execute(&self, args: GitWorkspaceAction) -> Result<String, GitError> {
            checked_git_action(
                &self.workspace,
                &CheckpointStore::new(self.storage.path()),
                args,
            )
        }
        fn conflict(&self) {
            self.git(&["switch", "-c", "topic"]);
            fs::write(self.repo.path().join("a.txt"), "theirs\n").unwrap();
            self.git(&["add", "a.txt"]);
            self.git(&["commit", "-m", "topic"]);
            self.git(&["switch", "main"]);
            fs::write(self.repo.path().join("a.txt"), "ours\n").unwrap();
            self.git(&["add", "a.txt"]);
            self.git(&["commit", "-m", "main"]);
            assert!(SystemGitRunner
                .run(self.repo.path(), &["merge", "topic"])
                .is_err());
        }
    }
    #[test]
    fn guarded_branches_create_switch_and_recover_without_staging() {
        let fixture = Fixture::new();
        let first = fixture.snapshot();
        let mut create = fixture.action(&first, "branch-create");
        create.branch = Some("topic".into());
        fixture.execute(create).unwrap();
        assert_eq!(fixture.git(&["branch", "--show-current"]).trim(), "main");
        fixture.git(&["switch", "topic"]);
        fs::write(fixture.repo.path().join("a.txt"), "topic contents\n").unwrap();
        fixture.git(&["add", "a.txt"]);
        fixture.git(&["commit", "-m", "topic"]);
        fixture.git(&["switch", "main"]);
        let snapshot = fixture.snapshot();
        let mut switch = fixture.action(&snapshot, "branch-switch");
        switch.branch = Some("topic".into());
        let receipt = fixture.execute(switch).unwrap();
        assert!(receipt.contains("Recovery checkpoint"));
        assert_eq!(
            fs::read_to_string(fixture.repo.path().join("a.txt")).unwrap(),
            "topic contents\n"
        );
        assert!(fixture.git(&["diff", "--cached"]).is_empty());
        let store = CheckpointStore::new(fixture.storage.path());
        let checkpoint = store.list(fixture.repo.path()).unwrap().remove(0);
        let preview = store.preview(&checkpoint.id, fixture.repo.path()).unwrap();
        store
            .rollback_checked(&checkpoint.id, fixture.repo.path(), &preview.token)
            .unwrap();
        assert_eq!(
            fs::read_to_string(fixture.repo.path().join("a.txt")).unwrap(),
            "base\n"
        );
    }
    #[test]
    fn branch_targets_reject_dirty_worktrees_stale_refs_revisions_and_injection() {
        let fixture = Fixture::new();
        fixture.git(&["branch", "topic"]);
        let snapshot = fixture.snapshot();
        for name in ["--orphan", "HEAD~1", "../outside", "zoc/run/foreign"] {
            let mut action = fixture.action(&snapshot, "branch-create");
            action.branch = Some(name.into());
            assert!(fixture.execute(action).is_err());
        }
        fixture.git(&["branch", "new-ref"]);
        let mut stale = fixture.action(&snapshot, "branch-switch");
        stale.branch = Some("topic".into());
        assert!(fixture.execute(stale).is_err());
        fs::write(fixture.repo.path().join("a.txt"), "unsaved disk change\n").unwrap();
        let mut dirty = fixture.action(&fixture.snapshot(), "branch-switch");
        dirty.branch = Some("topic".into());
        assert!(fixture.execute(dirty).is_err());
        assert_eq!(
            fs::read_to_string(fixture.repo.path().join("a.txt")).unwrap(),
            "unsaved disk change\n"
        );
    }
    #[test]
    fn exact_conflict_sides_resolve_one_file_and_complete_merge() {
        let fixture = Fixture::new();
        fixture.conflict();
        let snapshot = fixture.snapshot();
        assert_eq!(snapshot.operation.as_deref(), Some("merge"));
        let conflict = &snapshot.conflict_files[0];
        assert_eq!(conflict.base.text.as_deref(), Some("base\n"));
        assert_eq!(conflict.ours.text.as_deref(), Some("ours\n"));
        assert_eq!(conflict.theirs.text.as_deref(), Some("theirs\n"));
        assert!(conflict
            .working
            .text
            .as_deref()
            .unwrap()
            .contains("<<<<<<<"));
        let mut resolve = fixture.action(&snapshot, "resolve");
        resolve.paths = vec!["a.txt".into()];
        resolve.resolution = Some("theirs".into());
        let receipt = fixture.execute(resolve).unwrap();
        assert!(receipt.contains("Resolved and staged a.txt"));
        assert_eq!(
            fs::read_to_string(fixture.repo.path().join("a.txt")).unwrap(),
            "theirs\n"
        );
        let resolved = fixture.snapshot();
        assert!(resolved.status.conflicts.is_empty());
        fixture
            .execute(fixture.action(&resolved, "commit"))
            .unwrap();
        assert!(fixture.snapshot().operation.is_none());
        assert_eq!(
            fixture
                .git(&["rev-list", "--parents", "-n", "1", "HEAD"])
                .split_whitespace()
                .count(),
            3
        );
    }
    #[test]
    fn manual_resolution_rejects_markers_stale_content_and_foreign_paths() {
        let fixture = Fixture::new();
        fixture.conflict();
        let snapshot = fixture.snapshot();
        let original = fs::read(fixture.repo.path().join("a.txt")).unwrap();
        let mut action = fixture.action(&snapshot, "resolve");
        action.paths = vec!["../outside".into()];
        action.resolution = Some("ours".into());
        assert!(fixture.execute(action).is_err());
        let mut action = fixture.action(&snapshot, "resolve");
        action.paths = vec!["a.txt".into()];
        action.resolution = Some("manual".into());
        action.content = Some("<<<<<<< pending\n".into());
        assert!(fixture.execute(action).is_err());
        assert_eq!(
            fs::read(fixture.repo.path().join("a.txt")).unwrap(),
            original
        );
        let mut action = fixture.action(&snapshot, "resolve");
        action.paths = vec!["a.txt".into()];
        action.resolution = Some("manual".into());
        action.content = Some("reviewed merged content\n".into());
        fs::write(fixture.repo.path().join("a.txt"), "external resolution\n").unwrap();
        assert!(fixture.execute(action).is_err());
        let fresh = fixture.snapshot();
        let mut action = fixture.action(&fresh, "resolve");
        action.paths = vec!["a.txt".into()];
        action.resolution = Some("manual".into());
        action.content = Some("reviewed merged content\n".into());
        fixture.execute(action).unwrap();
        assert_eq!(
            fs::read_to_string(fixture.repo.path().join("a.txt")).unwrap(),
            "reviewed merged content\n"
        );
    }
    #[test]
    fn merge_abort_preserves_resolutions_in_file_recovery_checkpoint() {
        let fixture = Fixture::new();
        fixture.conflict();
        fs::write(fixture.repo.path().join("a.txt"), "my partial resolution\n").unwrap();
        let snapshot = fixture.snapshot();
        let receipt = fixture.execute(fixture.action(&snapshot, "abort")).unwrap();
        assert!(receipt.contains("Aborted the merge"));
        assert!(fixture.snapshot().operation.is_none());
        assert_eq!(
            fs::read_to_string(fixture.repo.path().join("a.txt")).unwrap(),
            "ours\n"
        );
        let store = CheckpointStore::new(fixture.storage.path());
        let checkpoint = store.list(fixture.repo.path()).unwrap().remove(0);
        let preview = store.preview(&checkpoint.id, fixture.repo.path()).unwrap();
        store
            .rollback_checked(&checkpoint.id, fixture.repo.path(), &preview.token)
            .unwrap();
        assert_eq!(
            fs::read_to_string(fixture.repo.path().join("a.txt")).unwrap(),
            "my partial resolution\n"
        );
        assert!(fixture.snapshot().operation.is_none());
    }
    #[test]
    fn unguarded_branch_commands_are_absent_from_native_manifest_and_acl() {
        let handlers = include_str!("../lib.rs");
        let manifest = include_str!("../../build.rs");
        let acl = include_str!("../../capabilities/default.json");
        for name in ["checkout", "create_branch"] {
            assert!(!handlers.contains(&format!("git::git_{name},")));
            assert!(!manifest.contains(&format!("\"git_{name}\"")));
            assert!(!acl.contains(&format!("\"allow-git-{}\"", name.replace('_', "-"))));
        }
    }
}
