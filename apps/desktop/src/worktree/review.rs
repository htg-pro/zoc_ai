//! Feature: ui-rebuild UR9.3 — immutable selective application from a managed run to main.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::io::Read;
use zoc_studio_hotpath::checkpoint::{CheckpointError, CheckpointStore, PlannedChange};
use zoc_studio_hotpath::patch::apply_unified_fuzzy;
use zoc_studio_hotpath::transaction::{Transaction, TransactionError};

const MAX_FILE: u64 = 2_000_000;
static APPLY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Serialize, Clone)]
pub struct ReviewHunk {
    pub id: String,
    pub patch: String,
}
#[derive(Debug, Serialize, Clone)]
pub struct ReviewFile {
    pub path: String,
    pub action: String,
    pub base_digest: String,
    pub main_digest: String,
    pub worktree_digest: String,
    pub unavailable_reason: Option<String>,
    pub hunks: Vec<ReviewHunk>,
    #[serde(skip)]
    base: Option<Vec<u8>>,
    #[serde(skip)]
    output: Option<Vec<u8>>,
}
#[derive(Debug, Serialize)]
pub struct ReviewPreview {
    pub workspace_root: String,
    pub run_id: String,
    pub proposal_id: String,
    pub files: Vec<ReviewFile>,
}
#[derive(Debug, Deserialize)]
pub struct ReviewApply {
    pub workspace_root: String,
    pub run_id: String,
    pub proposal_id: String,
    pub hunk_ids: Vec<String>,
}
#[derive(Debug, Serialize)]
pub struct ReviewReceipt {
    pub proposal_id: String,
    pub checkpoint_id: String,
    pub applied_paths: Vec<String>,
}

fn hash(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}
fn failure(message: impl Into<String>) -> GitError {
    GitError::CommandFailed {
        subcommand: "worktree-review".into(),
        output: message.into(),
    }
}
fn reason(error: GitError) -> String {
    match error {
        GitError::CommandFailed { output, .. } => output,
        _ => "The file could not be read for review.".into(),
    }
}
fn same_file(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    let stable = left.len() == right.len() && left.modified().ok() == right.modified().ok();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        stable
            && left.dev() == right.dev()
            && left.ino() == right.ino()
            && left.ctime() == right.ctime()
            && left.ctime_nsec() == right.ctime_nsec()
            && left.mode() == right.mode()
    }
    #[cfg(not(unix))]
    {
        stable
    }
}
pub(super) fn snapshot(root: &Path, path: &str) -> Result<Option<Vec<u8>>, GitError> {
    snapshot_with_open_hook(root, path, || {})
}

fn snapshot_with_open_hook(
    root: &Path,
    path: &str,
    before_open: impl FnOnce(),
) -> Result<Option<Vec<u8>>, GitError> {
    if !Path::new(path)
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Err(failure("The review contains an unsafe path."));
    }
    let mut lexical = root.to_path_buf();
    for part in Path::new(path).components() {
        lexical.push(part);
        if fs::symlink_metadata(&lexical)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(failure(
                "Symlink changes are unavailable for selective application.",
            ));
        }
    }
    let target = ensure_within_root(root, Path::new(path)).map_err(failure)?;
    match fs::symlink_metadata(&target) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(failure(error.to_string())),
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => Err(failure(
            "Only regular text files can be applied from a worktree.",
        )),
        Ok(meta) if meta.len() > MAX_FILE => Err(failure(
            "This file exceeds the 2 MB selective review limit.",
        )),
        Ok(meta) => {
            before_open();
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            let file = options
                .open(&target)
                .map_err(|error| failure(error.to_string()))?;
            let opened = file
                .metadata()
                .map_err(|error| failure(error.to_string()))?;
            if !same_file(&meta, &opened) {
                return Err(failure("A review file changed while it was being read."));
            }
            let mut bytes = Vec::new();
            (&file)
                .take(MAX_FILE + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| failure(error.to_string()))?;
            if bytes.len() as u64 > MAX_FILE {
                return Err(failure(
                    "This file exceeds the 2 MB selective review limit.",
                ));
            }
            let after = file
                .metadata()
                .map_err(|error| failure(error.to_string()))?;
            let current =
                fs::symlink_metadata(&target).map_err(|error| failure(error.to_string()))?;
            let resolved = ensure_within_root(root, Path::new(path)).map_err(failure)?;
            if !same_file(&opened, &after)
                || !same_file(&after, &current)
                || current.file_type().is_symlink()
                || target != resolved
                || bytes.len() as u64 != after.len()
            {
                return Err(failure("A review file changed while it was being read."));
            }
            Ok(Some(bytes))
        }
    }
}
fn digest(bytes: &Option<Vec<u8>>) -> String {
    bytes
        .as_ref()
        .map(|value| hash(value))
        .unwrap_or_else(|| "absent:0".into())
}
fn diff(before: &[u8], after: &[u8]) -> Result<String, GitError> {
    let folder = tempfile::tempdir().map_err(|error| failure(error.to_string()))?;
    let left = folder.path().join("before");
    let right = folder.path().join("after");
    fs::write(&left, before).map_err(|error| failure(error.to_string()))?;
    fs::write(&right, after).map_err(|error| failure(error.to_string()))?;
    let bytes = WorktreeGit.bytes(
        folder.path(),
        &[
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--unified=3",
            "--",
            "before",
            "after",
        ],
        &[0, 1],
        8 * MAX_FILE as usize,
    )?;
    let raw = String::from_utf8(bytes)
        .map_err(|_| failure("Binary changes are unavailable for selective application."))?;
    Ok(raw
        .find("@@ ")
        .map(|start| format!("--- before\n+++ after\n{}", &raw[start..]))
        .unwrap_or_default())
}
fn hunks(path: &str, patch: &str, entire: bool) -> Vec<ReviewHunk> {
    let mut prefix = String::new();
    let mut blocks: Vec<String> = Vec::new();
    for line in patch.split_inclusive('\n') {
        if line.starts_with("@@ ") {
            blocks.push(String::new());
        }
        if let Some(block) = blocks.last_mut() {
            block.push_str(line);
        } else {
            prefix.push_str(line);
        }
    }
    if entire || blocks.is_empty() {
        blocks = vec![patch.to_string()];
        prefix.clear();
    }
    blocks
        .into_iter()
        .map(|block| {
            let patch = format!("{prefix}{block}");
            ReviewHunk {
                id: hash(format!("{path}\0{patch}").as_bytes()),
                patch,
            }
        })
        .collect()
}

fn patch_body(hunk: &ReviewHunk) -> &str {
    hunk.patch
        .find("@@ ")
        .map_or("", |start| &hunk.patch[start..])
}

/// A second review may use main as its base only when exact, whole offered
/// hunks reconstruct every byte already present. Unrelated user edits conflict.
fn contains_only_offered_hunks(
    path: &str,
    base: &[u8],
    main: &[u8],
    offered: &str,
) -> Result<bool, GitError> {
    let applied = hunks(path, &diff(base, main)?, false);
    let offered = hunks(path, offered, false);
    // New-side line numbers can move when an earlier hunk was skipped. Keep
    // the original range and the complete payload, including newline markers.
    fn signature(hunk: &ReviewHunk) -> Option<(&str, &str)> {
        let (header, body) = patch_body(hunk).split_once('\n')?;
        let old_range = header.strip_prefix("@@ ")?.split_once(' ')?.0;
        Some((old_range, body))
    }
    let matches: BTreeSet<_> = applied.iter().filter_map(signature).collect();
    if matches.is_empty() || matches.len() != applied.len() {
        return Ok(false);
    }
    let matching: Vec<_> = offered
        .iter()
        .filter(|hunk| signature(hunk).is_some_and(|key| matches.contains(&key)))
        .collect();
    if matching.len() != applied.len() {
        return Ok(false);
    }
    let patch: String = matching.iter().map(|hunk| patch_body(hunk)).collect();
    let original = std::str::from_utf8(base).map_err(|_| failure("The base file is not text."))?;
    let result = apply_unified_fuzzy(original, &patch, 0);
    Ok(result.success
        && result.applied_hunks == matching.len()
        && result
            .new_content
            .as_deref()
            .is_some_and(|text| text.as_bytes() == main))
}

fn preview(main: &Path, run_id: &str, roots: &RunRoots) -> Result<ReviewPreview, GitError> {
    let runner = WorktreeGit;
    let workspace = capture_with(&runner, main, roots, run_id, None)?;
    let isolated = Path::new(&workspace.root);
    let base = workspace
        .base
        .as_deref()
        .ok_or_else(|| failure("The managed worktree base is unavailable."))?;
    let changed = runner.run(
        isolated,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            "-z",
            base,
            "--",
        ],
    )?;
    let untracked = runner.run(
        isolated,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )?;
    let rename_status = runner.run(
        isolated,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--name-status",
            "--find-renames",
            "-z",
            base,
            "--",
        ],
    )?;
    let mut renamed = BTreeSet::new();
    let mut records = rename_status.split('\0');
    while let Some(status) = records.next() {
        if status.is_empty() {
            continue;
        }
        if status.starts_with('R') || status.starts_with('C') {
            if let Some(path) = records.next() {
                renamed.insert(path.to_string());
            }
            if let Some(path) = records.next() {
                renamed.insert(path.to_string());
            }
        } else {
            records.next();
        }
    }
    let names: BTreeSet<String> = changed
        .split('\0')
        .chain(untracked.split('\0'))
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect();
    if names.len() > 1000 {
        return Err(failure(
            "The run exceeds the 1000-file selective review limit.",
        ));
    }
    let mut files = Vec::new();
    let mut total_bytes = 0;
    for path in names {
        let tree = runner.run(isolated, &["ls-tree", base, "--", &path])?;
        let mode = tree.split_whitespace().next().unwrap_or("");
        let before = if tree.trim().is_empty() || mode == "160000" {
            None
        } else {
            let spec = format!("{base}:{path}");
            let size = runner
                .run(isolated, &["cat-file", "-s", &spec])?
                .trim()
                .parse::<u64>()
                .map_err(|_| failure("The base file size could not be read."))?;
            if size > MAX_FILE {
                return Err(failure("A base file exceeds the 2 MB review limit."));
            }
            let bytes = runner.bytes(
                isolated,
                &["cat-file", "blob", &spec],
                &[0],
                MAX_FILE as usize,
            )?;
            Some(bytes)
        };
        let main_bytes = snapshot(main, &path);
        let output = snapshot(isolated, &path);
        let mut reason = None;
        if renamed.contains(&path) {
            reason = Some("Rename changes are unavailable for selective application.".into());
        }
        let main_bytes = match main_bytes {
            Ok(value) => value,
            Err(error) => {
                reason = Some(self::reason(error));
                None
            }
        };
        let output = match output {
            Ok(value) => value,
            Err(error) => {
                reason = Some(self::reason(error));
                None
            }
        };
        total_bytes += before.as_ref().map_or(0, Vec::len)
            + main_bytes.as_ref().map_or(0, Vec::len)
            + output.as_ref().map_or(0, Vec::len);
        if total_bytes > 20_000_000 {
            return Err(failure(
                "The selected worktree review exceeds the 20 MB text limit.",
            ));
        }
        let base_digest = digest(&before);
        let main_digest = digest(&main_bytes);
        let worktree_digest = digest(&output);
        if !mode.is_empty() && mode != "100644" && mode != "100755" {
            reason = Some(
                "Symlink and submodule changes are unavailable for selective application.".into(),
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(metadata) = fs::metadata(main.join(&path)) {
                if before.is_some()
                    && (metadata.permissions().mode() & 0o111 != 0) != (mode == "100755")
                {
                    reason =
                        Some("The main file mode changed since the isolated run's base.".into());
                }
            }
            if let Ok(metadata) = fs::metadata(isolated.join(&path)) {
                let executable = metadata.permissions().mode() & 0o111 != 0;
                if (before.is_some() && executable != (mode == "100755"))
                    || (before.is_none() && executable)
                {
                    reason =
                        Some("File mode changes are unavailable for selective application.".into());
                }
            }
        }
        if before
            .as_ref()
            .is_some_and(|bytes| std::str::from_utf8(bytes).is_err())
            || output
                .as_ref()
                .is_some_and(|bytes| std::str::from_utf8(bytes).is_err())
            || before.as_ref().is_some_and(|bytes| bytes.contains(&0))
            || output.as_ref().is_some_and(|bytes| bytes.contains(&0))
            || main_bytes
                .as_ref()
                .is_some_and(|bytes| bytes.contains(&0) || std::str::from_utf8(bytes).is_err())
        {
            reason = Some("Binary changes are unavailable for selective application.".into());
        }
        let action = if before.is_none() {
            "create"
        } else if output.is_none() {
            "delete"
        } else {
            "modify"
        };
        let already_applied = main_bytes == output && main_bytes != before;
        let patch = if reason.is_none() && !already_applied {
            let offered = diff(
                before.as_deref().unwrap_or_default(),
                output.as_deref().unwrap_or_default(),
            )?;
            if main_bytes == before {
                offered
            } else if let (Some(base), Some(current), Some(desired)) =
                (&before, &main_bytes, &output)
            {
                if contains_only_offered_hunks(&path, base, current, &offered)? {
                    diff(current, desired)?
                } else {
                    reason = Some("The main file contains edits outside this run's proposed hunks. Resolve those edits before applying this file.".into());
                    String::new()
                }
            } else {
                reason = Some("The main file changed since the isolated run's base. Resolve those edits before applying this file.".into());
                String::new()
            }
        } else {
            String::new()
        };
        if reason.is_none() && action == "modify" && before == output {
            reason = Some("Mode-only changes are unavailable for selective application.".into());
        }
        let entire = before
            .as_ref()
            .is_some_and(|bytes| !bytes.is_empty() && !bytes.ends_with(b"\n"))
            || output
                .as_ref()
                .is_some_and(|bytes| !bytes.is_empty() && !bytes.ends_with(b"\n"));
        let selected_hunks = if reason.is_none() && !already_applied {
            hunks(&path, &patch, entire)
        } else {
            Vec::new()
        };
        files.push(ReviewFile {
            path,
            action: action.into(),
            base_digest,
            main_digest,
            worktree_digest,
            unavailable_reason: reason,
            hunks: selected_hunks,
            base: if action == "modify" {
                main_bytes
            } else {
                before
            },
            output,
        });
    }
    let moved_paths: BTreeSet<String> = files
        .iter()
        .filter(|file| file.action == "delete")
        .flat_map(|deleted| {
            files
                .iter()
                .filter(move |created| {
                    created.action == "create"
                        && deleted.base.is_some()
                        && deleted.base == created.output
                })
                .flat_map(move |created| [deleted.path.clone(), created.path.clone()])
        })
        .collect();
    for file in &mut files {
        if moved_paths.contains(&file.path) {
            file.unavailable_reason =
                Some("Rename changes are unavailable for selective application.".into());
            file.hunks.clear();
        }
    }
    // Keep already-present paths until both sides of any rename were examined.
    files.retain(|file| {
        file.unavailable_reason.is_some() || file.main_digest != file.worktree_digest
    });
    let identity = serde_json::to_vec(&(main.to_string_lossy(), run_id, workspace, &files))
        .map_err(|error| failure(error.to_string()))?;
    Ok(ReviewPreview {
        workspace_root: main.to_string_lossy().into_owned(),
        run_id: run_id.into(),
        proposal_id: hash(&identity),
        files,
    })
}
fn root(workspace: &WorkspaceState, expected: &str) -> Result<PathBuf, GitError> {
    let main = main_root(workspace)?;
    if fs::canonicalize(expected).map_err(|error| failure(error.to_string()))? != main {
        return Err(failure(
            "The active workspace changed. Review again before applying.",
        ));
    }
    Ok(main)
}

#[tauri::command]
pub fn worktree_review_preview(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    roots: tauri::State<'_, Arc<RunRoots>>,
    workspace_root: String,
    run_id: String,
) -> Result<ReviewPreview, GitError> {
    let _lock = APPLY_LOCK
        .lock()
        .map_err(|_| failure("Review lock failed."))?;
    preview(&root(&workspace, &workspace_root)?, &run_id, &roots)
}
fn apply(
    workspace: &WorkspaceState,
    roots: &RunRoots,
    checkpoints: &CheckpointStore,
    args: ReviewApply,
) -> Result<ReviewReceipt, GitError> {
    apply_with_staging_hook(workspace, roots, checkpoints, args, || {})
}

fn apply_with_staging_hook(
    workspace: &WorkspaceState,
    roots: &RunRoots,
    checkpoints: &CheckpointStore,
    args: ReviewApply,
    before_validation: impl FnOnce(),
) -> Result<ReviewReceipt, GitError> {
    let main = root(workspace, &args.workspace_root)?;
    let root_guard = workspace.root.lock();
    if root_guard.as_ref() != Some(&main) {
        return Err(failure("The workspace changed before application."));
    }
    let _documents = crate::fs_commands::DOCUMENT_IO.lock();
    let binding = roots.get(&args.run_id);
    let reviewed = preview(&main, &args.run_id, roots)?;
    if reviewed.proposal_id != args.proposal_id {
        return Err(failure(
            "The main workspace or isolated files changed after preview. Review again.",
        ));
    }
    let ids: BTreeSet<_> = args.hunk_ids.iter().cloned().collect();
    if ids.is_empty()
        || ids.len() != args.hunk_ids.len()
        || ids.iter().any(|id| {
            !reviewed
                .files
                .iter()
                .any(|file| file.hunks.iter().any(|hunk| &hunk.id == id))
        })
    {
        return Err(failure("Select valid hunks from this exact preview."));
    }
    let mut transaction = Transaction::new();
    let mut changes = Vec::new();
    let mut base_digests = std::collections::BTreeMap::new();
    for file in &reviewed.files {
        let accepted: Vec<_> = file
            .hunks
            .iter()
            .filter(|hunk| ids.contains(&hunk.id))
            .collect();
        if accepted.is_empty() {
            continue;
        }
        if file.unavailable_reason.is_some() {
            return Err(failure("A selected file is unavailable for application."));
        }
        let target = ensure_within_root(&main, Path::new(&file.path)).map_err(failure)?;
        if digest(&snapshot(&main, &file.path)?) != file.main_digest {
            return Err(failure("A main file changed before application."));
        }
        let bytes = if accepted.len() == file.hunks.len() {
            file.output.clone()
        } else {
            let patch: String = accepted.iter().map(|hunk| patch_body(hunk)).collect();
            let original = std::str::from_utf8(file.base.as_deref().unwrap_or_default())
                .map_err(|_| failure("The base file is not text."))?;
            let result = apply_unified_fuzzy(original, &patch, 0);
            if !result.success || result.applied_hunks != accepted.len() {
                return Err(failure("The selected hunks could not be applied exactly."));
            }
            Some(
                result
                    .new_content
                    .ok_or_else(|| failure("The selected patch produced no content."))?
                    .into_bytes(),
            )
        };
        if let Some(bytes) = bytes {
            transaction.add_write(target, bytes);
        } else {
            transaction.add_delete(target);
        }
        changes.push(PlannedChange {
            path: file.path.clone(),
            action: file.action.clone(),
            source_path: None,
        });
        base_digests.insert(file.path.as_str(), file.main_digest.as_str());
    }
    let checkpoint = checkpoints
        .capture_checked(
            &main,
            &args.run_id,
            "Apply isolated run to main",
            None,
            &changes,
            |state| {
                let digest = base_digests
                    .get(state.path.as_str())
                    .ok_or_else(|| CheckpointError::PreimageChanged(state.path.clone()))?;
                state.require_preimage(digest, None)
            },
        )
        .map_err(|error| failure(error.to_string()))?;
    // Recompute the approved proposal after temporary files are staged. Main,
    // isolated output, changed paths and the run binding must all still agree;
    // DOCUMENT_IO does not serialize external editors or worktree removal.
    transaction
        .commit_checked(|| {
            before_validation();
            let validate = || -> Result<(), GitError> {
                if roots.get(&args.run_id) != binding {
                    return Err(failure("The run workspace changed during application. Review again."));
                }
                if fs::canonicalize(&main).map_err(|error| failure(error.to_string()))? != main {
                    return Err(failure("The main workspace changed during application. Review again."));
                }
                let current = preview(&main, &args.run_id, roots)?;
                if current.proposal_id != reviewed.proposal_id {
                    return Err(failure("The main workspace or isolated files changed during application. Review again."));
                }
                if roots.get(&args.run_id) != binding {
                    return Err(failure("The run workspace changed during application. Review again."));
                }
                Ok(())
            };
            validate().map_err(|error| TransactionError {
                path: main.clone(),
                source: std::io::Error::other(reason(error)),
            })
        })
        .map_err(|error| failure(error.to_string()))?;
    Ok(ReviewReceipt {
        proposal_id: args.proposal_id,
        checkpoint_id: checkpoint.id,
        applied_paths: changes.into_iter().map(|change| change.path).collect(),
    })
}
#[tauri::command]
pub fn worktree_review_apply(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    roots: tauri::State<'_, Arc<RunRoots>>,
    checkpoints: tauri::State<'_, Arc<CheckpointStore>>,
    args: ReviewApply,
) -> Result<ReviewReceipt, GitError> {
    let _lock = APPLY_LOCK
        .lock()
        .map_err(|_| failure("Review lock failed."))?;
    apply(&workspace, &roots, &checkpoints, args)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(root: &Path, args: &[&str]) -> String {
        SystemGitRunner.run(root, args).unwrap()
    }
    fn repo() -> tempfile::TempDir {
        let folder = tempfile::tempdir().unwrap();
        git(folder.path(), &["init", "-q", "."]);
        git(folder.path(), &["config", "user.email", "test@example.com"]);
        git(folder.path(), &["config", "user.name", "Test"]);
        git(folder.path(), &["config", "commit.gpgsign", "false"]);
        let contents = (1..=30)
            .map(|line| format!("line {line}\n"))
            .collect::<String>();
        fs::write(folder.path().join("a.txt"), contents).unwrap();
        fs::write(folder.path().join("remove.txt"), "remove me\n").unwrap();
        git(folder.path(), &["add", "a.txt", "remove.txt"]);
        git(folder.path(), &["commit", "-q", "-m", "base"]);
        folder
    }
    fn isolated(root: &Path) -> PathBuf {
        PathBuf::from(create_with(&SystemGitRunner, root, "run_1").unwrap().root)
    }
    fn execute(
        root: &Path,
        checkpoints: &CheckpointStore,
        review: &ReviewPreview,
        ids: Vec<String>,
    ) -> Result<ReviewReceipt, GitError> {
        let workspace = WorkspaceState::default();
        workspace.set(Some(root.to_path_buf()));
        apply(
            &workspace,
            &RunRoots::default(),
            checkpoints,
            ReviewApply {
                workspace_root: root.to_string_lossy().into_owned(),
                run_id: "run_1".into(),
                proposal_id: review.proposal_id.clone(),
                hunk_ids: ids,
            },
        )
    }

    fn index_bytes(root: &Path) -> Vec<u8> {
        let index = git(
            root,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        );
        fs::read(index.trim()).unwrap()
    }

    #[test]
    fn staging_revalidates_main_isolated_and_exact_binding_before_any_apply() {
        for mutation in [
            "main",
            "isolated",
            "binding-added",
            "binding-removed",
            "binding-replaced",
        ] {
            let repo = repo();
            let root = repo.path();
            let isolation = create_with(&SystemGitRunner, root, "run_1").unwrap();
            let isolated = PathBuf::from(&isolation.root);
            let original = fs::read(root.join("a.txt")).unwrap();
            fs::write(isolated.join("a.txt"), "approved edit\n").unwrap();
            fs::create_dir_all(isolated.join("nested")).unwrap();
            fs::write(isolated.join("nested/new.txt"), "approved create\n").unwrap();
            fs::remove_file(isolated.join("remove.txt")).unwrap();
            let roots = RunRoots::default();
            if mutation != "binding-added" {
                roots.bind(&isolation);
            }
            let review = preview(root, "run_1", &roots).unwrap();
            let ids = review
                .files
                .iter()
                .flat_map(|file| file.hunks.iter().map(|hunk| hunk.id.clone()))
                .collect();
            let main_index = index_bytes(root);
            let isolated_index = index_bytes(&isolated);
            let state = tempfile::tempdir().unwrap();
            let checkpoints = CheckpointStore::new(state.path());
            let workspace = WorkspaceState::default();
            workspace.set(Some(root.to_path_buf()));
            let error = apply_with_staging_hook(
                &workspace,
                &roots,
                &checkpoints,
                ReviewApply {
                    workspace_root: root.to_string_lossy().into_owned(),
                    run_id: "run_1".into(),
                    proposal_id: review.proposal_id,
                    hunk_ids: ids,
                },
                || {
                    // Creating this approved destination's absent parent proves the
                    // hook executes after temporary staging, before replacement.
                    assert!(root.join("nested").is_dir());
                    match mutation {
                        "main" => fs::write(root.join("a.txt"), "external main edit\n").unwrap(),
                        "isolated" => {
                            fs::write(isolated.join("a.txt"), "external isolated edit\n").unwrap()
                        }
                        "binding-added" => roots.bind(&isolation),
                        "binding-removed" => {
                            roots.unbind("run_1");
                        }
                        _ => {
                            let mut rebound = isolation.clone();
                            rebound.base = Some("changed binding identity".into());
                            roots.bind(&rebound);
                        }
                    }
                },
            )
            .unwrap_err();
            assert!(
                reason(error).contains("changed during application"),
                "{mutation}"
            );
            assert_eq!(
                fs::read(root.join("a.txt")).unwrap(),
                if mutation == "main" {
                    b"external main edit\n".to_vec()
                } else {
                    original
                }
            );
            assert_eq!(fs::read(root.join("remove.txt")).unwrap(), b"remove me\n");
            assert!(
                !root.join("nested").exists(),
                "unused staging parent must be cleaned"
            );
            assert_eq!(
                fs::read(isolated.join("a.txt")).unwrap(),
                if mutation == "isolated" {
                    b"external isolated edit\n".as_slice()
                } else {
                    b"approved edit\n".as_slice()
                }
            );
            assert_eq!(
                fs::read(isolated.join("nested/new.txt")).unwrap(),
                b"approved create\n"
            );
            assert!(!isolated.join("remove.txt").exists());
            assert_eq!(
                index_bytes(root),
                main_index,
                "main index changed for {mutation}"
            );
            assert_eq!(
                index_bytes(&isolated),
                isolated_index,
                "isolated index changed for {mutation}"
            );
            assert_eq!(
                checkpoints.list(root).unwrap().len(),
                1,
                "late refusal retains its unused recovery checkpoint"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_refuses_fifo_swapped_before_open_without_blocking() {
        use std::os::unix::ffi::OsStrExt;
        let repo = repo();
        let target = repo.path().join("a.txt");
        let result = snapshot_with_open_hook(repo.path(), "a.txt", || {
            fs::remove_file(&target).unwrap();
            let name = std::ffi::CString::new(target.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        });
        assert!(reason(result.unwrap_err()).contains("changed while it was being read"));
    }

    #[test]
    fn stable_preview_applies_only_selected_hunk_and_preserves_index() {
        let repo = repo();
        let root = repo.path();
        let isolated = isolated(root);
        let original = fs::read_to_string(root.join("a.txt")).unwrap();
        let edited = original
            .replace("line 2\n", "first edit\nextra line\n")
            .replace("line 14\n", "middle edit\n")
            .replace("line 25\n", "last edit\n");
        fs::write(isolated.join("a.txt"), &edited).unwrap();
        let first = preview(root, "run_1", &RunRoots::default()).unwrap();
        let second = preview(root, "run_1", &RunRoots::default()).unwrap();
        assert_eq!(first.proposal_id, second.proposal_id);
        let file = first
            .files
            .iter()
            .find(|file| file.path == "a.txt")
            .unwrap();
        assert_eq!(file.hunks.len(), 3);
        assert_eq!(file.hunks[0].id, second.files[0].hunks[0].id);
        let state = tempfile::tempdir().unwrap();
        let checkpoints = CheckpointStore::new(state.path());
        let receipt = execute(
            root,
            &checkpoints,
            &first,
            vec![file.hunks[1].id.clone(), file.hunks[2].id.clone()],
        )
        .unwrap();
        assert_eq!(receipt.applied_paths, ["a.txt"]);
        assert!(!receipt.checkpoint_id.is_empty());
        assert_eq!(
            fs::read_to_string(root.join("a.txt")).unwrap(),
            original
                .replace("line 14\n", "middle edit\n")
                .replace("line 25\n", "last edit\n")
        );
        assert!(git(root, &["diff", "--cached"]).is_empty());
        assert!(fs::read_to_string(isolated.join("a.txt"))
            .unwrap()
            .contains("last edit"));
        assert!(execute(root, &checkpoints, &first, vec![file.hunks[0].id.clone()]).is_err());
        let remaining = preview(root, "run_1", &RunRoots::default()).unwrap();
        assert_ne!(first.proposal_id, remaining.proposal_id);
        assert_eq!(remaining.files[0].hunks.len(), 1);
        let partial = fs::read_to_string(root.join("a.txt")).unwrap();
        fs::write(
            root.join("a.txt"),
            partial.replace("line 20\n", "user edit\n"),
        )
        .unwrap();
        let conflict = preview(root, "run_1", &RunRoots::default()).unwrap();
        assert!(conflict.files[0].unavailable_reason.is_some());
        assert!(conflict.files[0].hunks.is_empty());
        fs::write(root.join("a.txt"), partial).unwrap();
        execute(
            root,
            &checkpoints,
            &remaining,
            vec![remaining.files[0].hunks[0].id.clone()],
        )
        .unwrap();
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), edited);
        assert!(preview(root, "run_1", &RunRoots::default())
            .unwrap()
            .files
            .is_empty());
        assert!(git(root, &["diff", "--cached"]).is_empty());
    }

    #[test]
    fn stale_main_or_isolated_preview_never_mutates_other_files() {
        let repo = repo();
        let root = repo.path();
        let isolated = isolated(root);
        fs::write(isolated.join("a.txt"), "isolated edit\n").unwrap();
        let review = preview(root, "run_1", &RunRoots::default()).unwrap();
        let state = tempfile::tempdir().unwrap();
        let checkpoints = CheckpointStore::new(state.path());
        let ids = vec![review.files[0].hunks[0].id.clone()];
        fs::write(root.join("a.txt"), "main draft\n").unwrap();
        assert!(
            reason(execute(root, &checkpoints, &review, ids.clone()).unwrap_err())
                .contains("changed after preview")
        );
        assert_eq!(
            fs::read_to_string(root.join("a.txt")).unwrap(),
            "main draft\n"
        );
        git(root, &["restore", "--", "a.txt"]);
        fs::write(isolated.join("a.txt"), "new isolated edit\n").unwrap();
        let before = fs::read(root.join("a.txt")).unwrap();
        assert!(execute(root, &checkpoints, &review, ids).is_err());
        assert_eq!(fs::read(root.join("a.txt")).unwrap(), before);
        assert!(checkpoints.list(root).unwrap().is_empty());
    }

    #[test]
    fn repeated_selective_apply_preserves_crlf_and_a_literal_tracked_path() {
        let repo = repo();
        let root = repo.path();
        let name = ":notes.txt";
        let original = (1..=30)
            .map(|line| format!("line {line}\r\n"))
            .collect::<String>();
        fs::write(root.join(name), &original).unwrap();
        git(root, &["add", "--", "./:notes.txt"]);
        git(root, &["commit", "-q", "-m", "literal path with CRLF"]);

        let isolated = isolated(root);
        let partial = original.replace("line 5\r\n", "first\r\nextra\r\n");
        let edited = partial.replace("line 25\r\n", "second\r\n");
        fs::write(isolated.join(name), &edited).unwrap();
        let review = preview(root, "run_1", &RunRoots::default()).unwrap();
        let file = &review.files[0];
        assert_eq!(file.path, name);
        assert_eq!(file.action, "modify");
        assert_eq!(file.hunks.len(), 2);
        let state = tempfile::tempdir().unwrap();
        let checkpoints = CheckpointStore::new(state.path());
        execute(root, &checkpoints, &review, vec![file.hunks[0].id.clone()]).unwrap();
        assert_eq!(fs::read(root.join(name)).unwrap(), partial.as_bytes());

        let remaining = preview(root, "run_1", &RunRoots::default()).unwrap();
        let file = &remaining.files[0];
        assert_eq!(file.hunks.len(), 1);
        execute(
            root,
            &checkpoints,
            &remaining,
            vec![file.hunks[0].id.clone()],
        )
        .unwrap();
        assert_eq!(fs::read(root.join(name)).unwrap(), edited.as_bytes());
    }

    #[test]
    fn create_and_delete_are_one_recoverable_transaction() {
        let repo = repo();
        let root = repo.path();
        let isolated = isolated(root);
        fs::write(isolated.join("new.txt"), "new file\n").unwrap();
        fs::remove_file(isolated.join("remove.txt")).unwrap();
        let review = preview(root, "run_1", &RunRoots::default()).unwrap();
        let ids = review
            .files
            .iter()
            .flat_map(|file| file.hunks.iter().map(|hunk| hunk.id.clone()))
            .collect();
        let state = tempfile::tempdir().unwrap();
        let checkpoints = CheckpointStore::new(state.path());
        let receipt = execute(root, &checkpoints, &review, ids).unwrap();
        assert_eq!(receipt.applied_paths.len(), 2);
        assert_eq!(
            fs::read_to_string(root.join("new.txt")).unwrap(),
            "new file\n"
        );
        assert!(!root.join("remove.txt").exists());
        let restore = checkpoints.preview(&receipt.checkpoint_id, root).unwrap();
        checkpoints
            .rollback_checked(&receipt.checkpoint_id, root, &restore.token)
            .unwrap();
        assert!(!root.join("new.txt").exists());
        assert_eq!(
            fs::read_to_string(root.join("remove.txt")).unwrap(),
            "remove me\n"
        );
    }

    #[test]
    fn unsupported_binary_rename_modes_and_changed_main_have_no_hunks() {
        let repo = repo();
        let root = repo.path();
        let isolated = isolated(root);
        fs::write(isolated.join("binary.dat"), [0, 255, 1]).unwrap();
        fs::rename(isolated.join("remove.txt"), isolated.join("renamed.txt")).unwrap();
        fs::write(isolated.join("a.txt"), "isolated\n").unwrap();
        fs::write(root.join("a.txt"), "changed main\n").unwrap();
        let review = preview(root, "run_1", &RunRoots::default()).unwrap();
        for file in &review.files {
            assert!(
                file.unavailable_reason.is_some(),
                "{} must be unavailable",
                file.path
            );
            assert!(file.hunks.is_empty());
        }
        assert!(review.files.iter().any(|file| file.path == "binary.dat"
            && file
                .unavailable_reason
                .as_deref()
                .unwrap()
                .contains("Binary")));
        assert!(review.files.iter().any(|file| file.path == "renamed.txt"
            && file
                .unavailable_reason
                .as_deref()
                .unwrap()
                .contains("Rename")));
        fs::copy(isolated.join("renamed.txt"), root.join("renamed.txt")).unwrap();
        let review = preview(root, "run_1", &RunRoots::default()).unwrap();
        let old_path = review
            .files
            .iter()
            .find(|file| file.path == "remove.txt")
            .unwrap();
        assert!(old_path.hunks.is_empty());
        assert!(old_path
            .unavailable_reason
            .as_deref()
            .unwrap()
            .contains("Rename"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            git(root, &["restore", "--", "a.txt"]);
            fs::set_permissions(isolated.join("a.txt"), fs::Permissions::from_mode(0o755)).unwrap();
            let review = preview(root, "run_1", &RunRoots::default()).unwrap();
            let file = review
                .files
                .iter()
                .find(|file| file.path == "a.txt")
                .unwrap();
            assert!(file.unavailable_reason.as_deref().unwrap().contains("mode"));
        }
    }

    #[test]
    fn no_final_newline_remains_exact_and_invalid_hunks_are_rejected() {
        let repo = repo();
        let root = repo.path();
        let isolated = isolated(root);
        fs::write(isolated.join("a.txt"), "exact without newline").unwrap();
        let review = preview(root, "run_1", &RunRoots::default()).unwrap();
        let state = tempfile::tempdir().unwrap();
        let checkpoints = CheckpointStore::new(state.path());
        assert!(execute(root, &checkpoints, &review, vec!["unknown".into()]).is_err());
        let ids = vec![review.files[0].hunks[0].id.clone()];
        assert!(execute(
            root,
            &checkpoints,
            &review,
            vec![ids[0].clone(), ids[0].clone()]
        )
        .is_err());
        execute(root, &checkpoints, &review, ids).unwrap();
        assert_eq!(
            fs::read(root.join("a.txt")).unwrap(),
            b"exact without newline"
        );
    }

    #[test]
    fn committed_invalid_utf8_and_oversized_files_are_unavailable() {
        let repo = repo();
        let root = repo.path();
        fs::write(root.join("legacy.bin"), [255, 254, 1]).unwrap();
        git(root, &["add", "legacy.bin"]);
        git(root, &["commit", "-q", "-m", "binary base"]);
        let isolated = isolated(root);
        fs::write(isolated.join("legacy.bin"), [255, 254, 2]).unwrap();
        fs::write(
            isolated.join("too-large.txt"),
            vec![b'x'; MAX_FILE as usize + 1],
        )
        .unwrap();
        let review = preview(root, "run_1", &RunRoots::default()).unwrap();
        let binary = review
            .files
            .iter()
            .find(|file| file.path == "legacy.bin")
            .unwrap();
        assert_eq!(binary.base_digest, hash(&[255, 254, 1]));
        assert!(binary
            .unavailable_reason
            .as_deref()
            .unwrap()
            .contains("Binary"));
        let large = review
            .files
            .iter()
            .find(|file| file.path == "too-large.txt")
            .unwrap();
        assert!(large
            .unavailable_reason
            .as_deref()
            .unwrap()
            .contains("2 MB"));
        assert!(review.files.iter().all(|file| file.hunks.is_empty()));
    }
}
