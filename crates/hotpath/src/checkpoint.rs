//! Git "pre-run checkpoint" helper (Part 7.2) and the apply checkpoint store
//! (zoc-agent-chat-rebuild R10.5, R10.6, R10.7, R10.15, task 18.7).
//!
//! Two mechanisms with different jobs, deliberately kept in one module because a
//! reader looking for "how do I undo an apply" should find both in one place.
//!
//! [`git_checkpoint`] shells out to the `git` CLI to snapshot a dirty workspace
//! around a Run. It is a best-effort safety net: it does nothing in a workspace
//! that is not a repository, and nothing when the tree is already clean.
//!
//! [`CheckpointStore`] is the contract R10.15 asks for, and it exists because the
//! git helper cannot satisfy it. Three gaps, each fatal on its own: a non-repository
//! workspace gets no checkpoint at all; a clean tree returns `None`, so the surface
//! is handed no id and offers no rollback for an apply that certainly can be undone;
//! and a commit sha identifies neither the Run, nor the applied files, nor the
//! timestamp, which is what R10.5 says a checkpoint must identify.
//!
//! ## The store records path *states*, not per-action undo operations
//!
//! The design's table describes rollback per action — delete a created file, restore
//! a deleted one, move a renamed one back. Implementing it that way means four undo
//! branches whose correctness depends on replay order, which is why the design also
//! requires reverse-order replay: renaming `a → b` and then creating a new `a` is a
//! legal plan, and undoing it forwards collides.
//!
//! This store records, for every path an apply *touches*, that path's pre-apply state
//! — its bytes and mode, or the fact that it did not exist — deduplicated so the
//! first (earliest, therefore true) state for a path wins. Rollback then restores
//! every recorded path to its recorded state, and:
//!
//!   - the four actions need no branches at all, because "delete the created file" and
//!     "restore the deleted file" are both just "put this path back as it was";
//!   - order stops mattering, because each path has exactly one target state, which is
//!     strictly stronger than replaying in reverse and cannot collide;
//!   - a rename is two touched paths and one file, which is why the report carries both
//!     counts and R10.7's user-facing figure is the file one.
//!
//! ## Failure is refused rather than absorbed
//!
//! A capture that fails leaves no checkpoint, and the caller is expected to refuse the
//! apply rather than proceed. Writing files the user cannot undo, having shown them a
//! review that promised they could, is the one outcome R10 exists to prevent.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::transaction::Transaction;

const MAX_CHECKPOINT_FILE_BYTES: u64 = 20_000_000;
const MAX_CHECKPOINT_TOTAL_BYTES: usize = 256 * 1024 * 1024;

fn read_checkpoint_bytes(path: &Path) -> std::io::Result<Vec<u8>> {
    read_checkpoint_file(path).map(|(bytes, _)| bytes)
}

fn read_checkpoint_file(path: &Path) -> std::io::Result<(Vec<u8>, Option<u32>)> {
    #[cfg(target_os = "linux")]
    let file = crate::transaction::open_for_snapshot(path)?;
    #[cfg(not(target_os = "linux"))]
    let file = {
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        options.open(path)?
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_CHECKPOINT_FILE_BYTES {
        return Err(std::io::Error::other(
            "checkpoint files must be regular files within the 20 MB restore limit",
        ));
    }
    let mut bytes = Vec::new();
    (&file)
        .take(MAX_CHECKPOINT_FILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_CHECKPOINT_FILE_BYTES {
        return Err(std::io::Error::other(
            "checkpoint file grew beyond the 20 MB restore limit",
        ));
    }
    let after = file.metadata()?;
    let current = fs::symlink_metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            std::io::Error::other("checkpoint file disappeared while reading")
        } else {
            error
        }
    })?;
    if bytes.len() as u64 != metadata.len()
        || !same_checkpoint_file(&metadata, &after)
        || !same_checkpoint_file(&after, &current)
    {
        return Err(std::io::Error::other(
            "checkpoint file changed while reading",
        ));
    }
    Ok((bytes, mode_of(&metadata)))
}

fn same_checkpoint_file(before: &fs::Metadata, after: &fs::Metadata) -> bool {
    let stable = after.is_file()
        && before.len() == after.len()
        && matches!((before.modified(), after.modified()), (Ok(a), Ok(b)) if a == b);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        stable
            && before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.ctime() == after.ctime()
            && before.ctime_nsec() == after.ctime_nsec()
            && before.mode() == after.mode()
    }
    #[cfg(not(unix))]
    {
        stable
    }
}

struct CaptureDirectory(PathBuf);
impl Drop for CaptureDirectory {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

/// Why a checkpoint could not be created.
#[derive(Debug)]
pub enum CheckpointError {
    /// The `git` binary could not be launched.
    GitUnavailable(String),
    /// A git subcommand exited non-zero; carries the trimmed stderr.
    GitFailed(String),
    /// The checkpoint store could not be read or written.
    Io(String),
    /// No checkpoint with that id, or an id that is not one this store would mint.
    NotFound(String),
    /// A manifest that is present but unusable.
    Corrupt(String),
    /// Capture disagreed with the reviewed preimage, so no checkpoint was published.
    PreimageChanged(String),
}

impl std::fmt::Display for CheckpointError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CheckpointError::GitUnavailable(e) => write!(f, "git unavailable: {e}"),
            CheckpointError::GitFailed(e) => write!(f, "git failed: {e}"),
            CheckpointError::Io(e) => write!(f, "checkpoint store io: {e}"),
            CheckpointError::NotFound(e) => write!(f, "no such checkpoint: {e}"),
            CheckpointError::Corrupt(e) => write!(f, "checkpoint unusable: {e}"),
            CheckpointError::PreimageChanged(path) => {
                write!(
                    f,
                    "{path} changed while its recovery checkpoint was saved. Review again."
                )
            }
        }
    }
}

impl std::error::Error for CheckpointError {}

/// Run `git` in `root`, returning stdout on success or the trimmed stderr.
fn git(root: &Path, args: &[&str]) -> Result<String, CheckpointError> {
    let out = Command::new("git")
        .current_dir(root)
        .args(args)
        .output()
        .map_err(|e| CheckpointError::GitUnavailable(e.to_string()))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(CheckpointError::GitFailed(
            String::from_utf8_lossy(&out.stderr).trim().to_string(),
        ))
    }
}

/// Whether `root` is inside a git work tree.
pub fn is_git_repo(root: &Path) -> bool {
    git(root, &["rev-parse", "--is-inside-work-tree"])
        .map(|s| s.trim() == "true")
        .unwrap_or(false)
}

/// Whether the work tree has any staged, unstaged, or untracked changes.
pub fn is_dirty(root: &Path) -> Result<bool, CheckpointError> {
    Ok(!git(root, &["status", "--porcelain"])?.trim().is_empty())
}

/// Commit the current dirty work tree as a checkpoint with `message`, returning
/// the new commit's full hash. Returns `Ok(None)` when there is nothing to
/// checkpoint — a clean tree, or a `root` that is not a git repository (a
/// checkpoint is a best-effort safety net, never a hard requirement).
pub fn git_checkpoint(root: &Path, message: &str) -> Result<Option<String>, CheckpointError> {
    if !is_git_repo(root) {
        return Ok(None);
    }
    if !is_dirty(root)? {
        return Ok(None);
    }
    git(root, &["add", "-A"])?;
    git(root, &["commit", "--no-verify", "-m", message])?;
    let hash = git(root, &["rev-parse", "HEAD"])?.trim().to_string();
    Ok(Some(hash))
}

// ── The apply checkpoint store ────────────────────────────────────────────

/// One file change an apply is about to make, as the caller describes it.
#[derive(Debug, Clone)]
pub struct PlannedChange {
    /// Workspace-relative target path — what will exist after the apply.
    pub path: String,
    /// `create` | `modify` | `delete` | `rename` (R10.10). Recorded for reporting only.
    pub action: String,
    /// A rename's origin, workspace-relative. `None` for the other three.
    pub source_path: Option<String>,
}

/// One touched path's pre-apply state. The unit rollback restores.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathState {
    pub path: String,
    /// False when the path did not exist — the distinction R10.15 turns on, and the
    /// reason a create rolls back to a deletion rather than to an empty file.
    pub existed: bool,
    /// Blob file holding the pre-apply bytes, relative to the checkpoint directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

impl PathState {
    /// Match the reviewed bytes (or absence) and known mode before publishing a checkpoint.
    pub fn require_preimage(&self, digest: &str, mode: Option<u32>) -> Result<(), CheckpointError> {
        let matches = if self.existed {
            self.digest.as_deref() == Some(digest) && (mode.is_none() || self.mode == mode)
        } else {
            digest == "absent:0" && mode.is_none()
        };
        if matches {
            Ok(())
        } else {
            Err(CheckpointError::PreimageChanged(self.path.clone()))
        }
    }
}

/// One file change, kept so a receipt can name the action per file (R10.15).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangeRecord {
    pub path: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
}

/// The manifest: what R10.5 says a checkpoint identifies, plus what rollback needs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Checkpoint {
    pub id: String,
    pub run_id: String,
    pub plan_id: String,
    /// Epoch milliseconds. R10.5's timestamp, in the one format that needs no dependency.
    pub created_at_ms: u128,
    pub root: String,
    /// The pre-run git commit, when there was one. Recorded, never the id: a workspace
    /// without git still gets a checkpoint, so the id cannot be a commit sha.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_commit: Option<String>,
    pub changes: Vec<ChangeRecord>,
    pub states: Vec<PathState>,
}

/// What a rollback did (R10.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreReport {
    pub checkpoint_id: String,
    /// Files restored — the figure a user reads. A rename is one file.
    pub restored_files: usize,
    /// Paths restored. A rename is two, which is why this is reported separately.
    pub restored_paths: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CheckpointPreview {
    pub checkpoint: Checkpoint,
    /// Hash of the manifest and current path content. Restore requires this exact preview.
    pub token: String,
    pub paths: Vec<CheckpointPreviewPath>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CheckpointPreviewPath {
    pub path: String,
    pub current_digest: String,
    pub restored_digest: String,
    pub current_text: Option<String>,
    pub restored_text: Option<String>,
}

/// Where checkpoints live. One directory per checkpoint, one blob per touched path.
pub struct CheckpointStore {
    dir: PathBuf,
    mutation: std::sync::Mutex<()>,
}

/// A checkpoint id is minted here and later arrives over a loopback socket, so it is
/// validated on the way back in: it names a directory, and a caller must not be able to
/// reach one this store did not create.
fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.starts_with("ckpt_")
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// A recorded path must stay inside the workspace, even if the manifest was edited.
fn is_safe_relative(path: &str) -> bool {
    let candidate = Path::new(path);
    !path.is_empty()
        && candidate.is_relative()
        && candidate
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
}

fn digest_of(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("sha256:{:x}", hasher.finalize())
}

#[cfg(unix)]
fn mode_of(metadata: &fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(metadata.permissions().mode())
}

#[cfg(not(unix))]
fn mode_of(_metadata: &fs::Metadata) -> Option<u32> {
    None
}

fn io(error: impl std::fmt::Display) -> CheckpointError {
    CheckpointError::Io(error.to_string())
}

fn workspace_directory_identity(root: &Path) -> Result<[u64; 2], CheckpointError> {
    let metadata = fs::symlink_metadata(root).map_err(io)?;
    if !metadata.is_dir() {
        return Err(io("checkpoint workspace root is not a directory"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok([metadata.dev(), metadata.ino()])
    }
    #[cfg(not(unix))]
    {
        Ok([0, 0])
    }
}

/// Resolve a recorded path without following links introduced since capture.
/// Missing components are valid when rollback recreates a deleted file.
fn confined_path(root: &Path, relative: &str) -> Result<PathBuf, CheckpointError> {
    if !is_safe_relative(relative) {
        return Err(CheckpointError::Corrupt(format!(
            "{relative} is not a workspace-relative path"
        )));
    }
    let mut target = root.to_path_buf();
    for component in Path::new(relative).components() {
        if let std::path::Component::Normal(name) = component {
            target.push(name);
            match fs::symlink_metadata(&target) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err(CheckpointError::Corrupt(format!(
                        "{relative} traverses a symlink; refusing checkpoint access"
                    )));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(io(error)),
            }
        }
    }
    Ok(target)
}

impl CheckpointStore {
    /// Enumerate only manifests bound to this canonical workspace, newest first.
    pub fn list(&self, root: &Path) -> Result<Vec<Checkpoint>, CheckpointError> {
        let root = fs::canonicalize(root).map_err(io)?;
        if !self.dir.exists() {
            return Ok(Vec::new());
        }
        let mut checkpoints = Vec::new();
        for entry in fs::read_dir(&self.dir).map_err(io)?.take(10000) {
            let entry = entry.map_err(io)?;
            let Some(id) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if !is_valid_id(&id) {
                continue;
            }
            let checkpoint = match self.load(&id) {
                Ok(checkpoint) => checkpoint,
                // Older interrupted captures may have a directory but no published manifest.
                Err(CheckpointError::NotFound(_)) => continue,
                Err(error) => return Err(error),
            };
            if Path::new(&checkpoint.root) == root {
                checkpoints.push(checkpoint);
            }
        }
        checkpoints.sort_by_key(|checkpoint| std::cmp::Reverse(checkpoint.created_at_ms));
        checkpoints.truncate(100);
        Ok(checkpoints)
    }

    pub fn preview(
        &self,
        id: &str,
        expected_root: &Path,
    ) -> Result<CheckpointPreview, CheckpointError> {
        let checkpoint = self.load(id)?;
        let root = fs::canonicalize(expected_root).map_err(io)?;
        if Path::new(&checkpoint.root) != root {
            return Err(CheckpointError::Corrupt(
                "checkpoint belongs to another workspace".into(),
            ));
        }
        let mut paths = Vec::new();
        let mut token = serde_json::to_vec(&checkpoint)
            .map_err(|error| CheckpointError::Corrupt(error.to_string()))?;
        for field in workspace_directory_identity(&root)? {
            token.extend_from_slice(&field.to_le_bytes());
        }
        for state in &checkpoint.states {
            let path = confined_path(&root, &state.path)?;
            if fs::metadata(&path)
                .map(|meta| meta.len() > 20_000_000)
                .unwrap_or(false)
            {
                return Err(CheckpointError::Corrupt(
                    "a current file exceeds the 20 MB restore preview limit".into(),
                ));
            }
            let (current_digest, current_text, current_mode) = match read_checkpoint_file(&path) {
                Ok((bytes, mode)) => (
                    digest_of(&bytes),
                    std::str::from_utf8(&bytes)
                        .ok()
                        .map(|text| text.chars().take(4000).collect()),
                    mode,
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    ("absent:0".to_string(), None, None)
                }
                Err(error) => return Err(io(error)),
            };
            let (restored_digest, restored_text) = if state.existed {
                let name = state.blob.as_deref().ok_or_else(|| {
                    CheckpointError::Corrupt("existing checkpoint path has no blob".into())
                })?;
                let blob = self.stored_path(id, "blobs")?;
                let blob = confined_path(&blob, name)?;
                if fs::metadata(&blob).map_err(io)?.len() > 20_000_000 {
                    return Err(CheckpointError::Corrupt(
                        "a saved file exceeds the 20 MB restore preview limit".into(),
                    ));
                }
                let bytes = read_checkpoint_bytes(&blob).map_err(io)?;
                let hash = digest_of(&bytes);
                if state
                    .digest
                    .as_ref()
                    .is_some_and(|expected| expected != &hash)
                {
                    return Err(CheckpointError::Corrupt(
                        "checkpoint blob hash changed".into(),
                    ));
                }
                (
                    hash,
                    std::str::from_utf8(&bytes)
                        .ok()
                        .map(|text| text.chars().take(4000).collect()),
                )
            } else {
                ("absent:0".to_string(), None)
            };
            token.extend_from_slice(state.path.as_bytes());
            token.extend_from_slice(current_digest.as_bytes());
            token.extend_from_slice(restored_digest.as_bytes());
            token.extend_from_slice(format!("{current_mode:?}").as_bytes());
            paths.push(CheckpointPreviewPath {
                path: state.path.clone(),
                current_digest,
                restored_digest,
                current_text,
                restored_text,
            });
        }
        Ok(CheckpointPreview {
            checkpoint,
            token: digest_of(&token),
            paths,
        })
    }

    pub fn rollback_checked(
        &self,
        id: &str,
        expected_root: &Path,
        token: &str,
    ) -> Result<RestoreReport, CheckpointError> {
        let _lock = self
            .mutation
            .lock()
            .map_err(|_| io("checkpoint lock failed"))?;
        let preview = self.preview(id, expected_root)?;
        if preview.token != token {
            return Err(CheckpointError::Corrupt(
                "files changed after the restore preview; review a new preview".into(),
            ));
        }
        self.rollback_locked(id, Some(token))
    }
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            mutation: std::sync::Mutex::new(()),
        }
    }

    /// The directory holding one checkpoint's manifest and blobs.
    #[cfg(test)]
    fn path_of(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    /// Store roots may be configured through a link, but stored checkpoint components may not.
    fn stored_path(&self, id: &str, relative: &str) -> Result<PathBuf, CheckpointError> {
        let store = fs::canonicalize(&self.dir).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                CheckpointError::NotFound(id.to_string())
            } else {
                io(error)
            }
        })?;
        confined_path(&store, &format!("{id}/{relative}"))
    }

    /// Record every touched path's pre-apply state. Call this *before* the apply commits.
    ///
    /// The touched set is each change's target path, plus a rename's source. Deduplicated with
    /// the first state winning: a plan that renames `a → b` and then creates a new `a` touches
    /// `a` twice, and the state that has to be restored is the one from before the whole apply.
    pub fn capture(
        &self,
        root: &Path,
        run_id: &str,
        plan_id: &str,
        git_commit: Option<String>,
        changes: &[PlannedChange],
    ) -> Result<Checkpoint, CheckpointError> {
        self.capture_checked(root, run_id, plan_id, git_commit, changes, |_| Ok(()))
    }

    /// Publish only when every captured state agrees with the caller's reviewed base.
    pub fn capture_checked(
        &self,
        root: &Path,
        run_id: &str,
        plan_id: &str,
        git_commit: Option<String>,
        changes: &[PlannedChange],
        verify: impl Fn(&PathState) -> Result<(), CheckpointError>,
    ) -> Result<Checkpoint, CheckpointError> {
        let _lock = self
            .mutation
            .lock()
            .map_err(|_| io("checkpoint lock failed"))?;
        let root = fs::canonicalize(root).map_err(io)?;
        let workspace_identity = workspace_directory_identity(&root)?;
        let created_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|since| since.as_millis())
            .unwrap_or(0);
        let id = format!("ckpt_{created_at_ms}_{:04x}", next_sequence());
        create_checkpoint_store(&self.dir)?;
        let store_root = fs::canonicalize(&self.dir).map_err(io)?;
        let published_dir = store_root.join(&id);
        let checkpoint_dir = store_root.join(format!(".{id}.partial"));
        let blobs = checkpoint_dir.join("blobs");
        // A freshly minted checkpoint must own new directories; do not reuse an existing path
        // whose blobs could have been replaced by a link.
        fs::create_dir(&checkpoint_dir).map_err(io)?;
        let mut cleanup = CaptureDirectory(checkpoint_dir.clone());
        fs::create_dir(&blobs).map_err(io)?;

        let mut touched: Vec<String> = Vec::with_capacity(changes.len() + 1);
        for change in changes {
            for candidate in [Some(&change.path), change.source_path.as_ref()]
                .into_iter()
                .flatten()
            {
                if !is_safe_relative(candidate) {
                    return Err(CheckpointError::Io(format!(
                        "refusing to checkpoint {candidate}: not a workspace-relative path"
                    )));
                }
                if !touched.iter().any(|seen| seen == candidate) {
                    touched.push(candidate.clone());
                }
            }
        }

        if touched.len() > 1000 {
            return Err(io("checkpoint exceeds the 1000-file restore limit"));
        }
        let mut states = Vec::with_capacity(touched.len());
        let mut total_bytes = 0usize;
        for (index, relative) in touched.iter().enumerate() {
            let absolute = confined_path(&root, relative)?;
            let state = match read_checkpoint_file(&absolute) {
                Ok((bytes, mode)) => {
                    total_bytes = total_bytes.saturating_add(bytes.len());
                    if total_bytes > MAX_CHECKPOINT_TOTAL_BYTES {
                        return Err(io("checkpoint exceeds the 256 MiB byte limit"));
                    }
                    let name = format!("{index:04}");
                    write_checkpoint_file(&blobs.join(&name), &bytes)?;
                    PathState {
                        path: relative.clone(),
                        existed: true,
                        blob: Some(name),
                        mode,
                        digest: Some(digest_of(&bytes)),
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => PathState {
                    path: relative.clone(),
                    existed: false,
                    blob: None,
                    mode: None,
                    digest: None,
                },
                // An unreadable path is not an absent one. Recording it as absent would make
                // rollback *delete* a file it could not read, which is data loss dressed as a
                // restore — so the capture fails and the caller refuses the apply.
                Err(error) => return Err(io(error)),
            };
            verify(&state)?;
            states.push(state);
        }

        if workspace_directory_identity(&root)? != workspace_identity {
            return Err(io(
                "checkpoint workspace directory changed while it was captured",
            ));
        }
        let checkpoint = Checkpoint {
            id: id.clone(),
            run_id: run_id.to_string(),
            plan_id: plan_id.to_string(),
            created_at_ms,
            root: root.to_string_lossy().into_owned(),
            git_commit,
            changes: changes
                .iter()
                .map(|change| ChangeRecord {
                    path: change.path.clone(),
                    action: change.action.clone(),
                    source_path: change.source_path.clone(),
                })
                .collect(),
            states,
        };

        let body = serde_json::to_vec_pretty(&checkpoint).map_err(io)?;
        // Temp-then-rename, so a manifest is either complete or absent. A half-written manifest
        // would be a checkpoint that looks present and cannot restore.
        let manifest = checkpoint_dir.join("manifest.json");
        let staging = checkpoint_dir.join("manifest.json.partial");
        sync_checkpoint_directory(&blobs)?;
        write_checkpoint_file(&staging, &body)?;
        fs::rename(&staging, &manifest).map_err(io)?;
        sync_checkpoint_directory(&checkpoint_dir)?;
        fs::rename(&checkpoint_dir, &published_dir).map_err(io)?;
        cleanup.0 = published_dir;
        sync_checkpoint_directory(&store_root)?;
        cleanup.0 = PathBuf::new();

        Ok(checkpoint)
    }

    /// Read one checkpoint's manifest.
    pub fn load(&self, id: &str) -> Result<Checkpoint, CheckpointError> {
        if !is_valid_id(id) {
            return Err(CheckpointError::NotFound(id.to_string()));
        }
        let manifest = self.stored_path(id, "manifest.json")?;
        let raw = match read_checkpoint_bytes(&manifest) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(CheckpointError::NotFound(id.to_string()))
            }
            Err(error) => return Err(io(error)),
        };
        let checkpoint: Checkpoint = serde_json::from_slice(&raw)
            .map_err(|error| CheckpointError::Corrupt(error.to_string()))?;
        if checkpoint.id != id {
            return Err(CheckpointError::Corrupt(
                "checkpoint id does not match its directory".into(),
            ));
        }
        Ok(checkpoint)
    }

    /// Restore every path the checkpoint recorded, atomically (R10.6, R10.7).
    ///
    /// Atomic on the same terms as apply: one transaction, so a failure part-way leaves the
    /// workspace as it was rather than half rolled back — a state neither the agent nor the
    /// checkpoint describes.
    pub fn rollback(&self, id: &str) -> Result<RestoreReport, CheckpointError> {
        let _lock = self
            .mutation
            .lock()
            .map_err(|_| io("checkpoint lock failed"))?;
        self.rollback_locked(id, None)
    }

    fn rollback_locked(
        &self,
        id: &str,
        approved_token: Option<&str>,
    ) -> Result<RestoreReport, CheckpointError> {
        let checkpoint = self.load(id)?;
        let root = PathBuf::from(&checkpoint.root);
        if !root.is_absolute() || fs::canonicalize(&root).map_err(io)? != root || !root.is_dir() {
            return Err(CheckpointError::Corrupt(
                "checkpoint workspace root changed or is not a directory".into(),
            ));
        }
        let initial = self.preview(id, &root)?;
        let expected_token = approved_token.unwrap_or(&initial.token);
        if initial.token != expected_token {
            return Err(CheckpointError::Corrupt(
                "files changed after the restore preview; review a new preview".into(),
            ));
        }
        // Stage the exact manifest represented by the preview, rather than the separately loaded
        // manifest used to find its root. This also binds legacy records with no saved digest.
        let checkpoint = &initial.checkpoint;
        let blobs = self.stored_path(&checkpoint.id, "blobs")?;

        // Validate the entire target set before staging anything. One unsafe later path must not
        // permit an earlier file to be restored or a created file to be deleted.
        let targets = checkpoint
            .states
            .iter()
            .map(|state| confined_path(&root, &state.path))
            .collect::<Result<Vec<_>, _>>()?;

        let mut transaction = Transaction::new();
        for ((state, absolute), approved) in
            checkpoint.states.iter().zip(targets).zip(&initial.paths)
        {
            if !state.existed {
                transaction.add_delete(absolute);
                continue;
            }
            let Some(name) = state.blob.as_deref() else {
                return Err(CheckpointError::Corrupt(format!(
                    "{} was recorded as existing with no blob",
                    state.path
                )));
            };
            let blob_path = confined_path(&blobs, name)?;
            let bytes = read_checkpoint_bytes(&blob_path).map_err(|error| {
                CheckpointError::Corrupt(format!("blob for {} is unreadable: {error}", state.path))
            })?;
            let expected = &approved.restored_digest;
            {
                // The blob is the authority for the content; the digest is what makes a corrupted
                // blob a refusal rather than a restore of the wrong bytes.
                let actual = digest_of(&bytes);
                if &actual != expected {
                    return Err(CheckpointError::Corrupt(format!(
                        "blob for {} does not match its recorded digest",
                        state.path
                    )));
                }
            }
            transaction.add_write_with_mode(absolute, bytes, state.mode);
        }

        transaction
            .commit_checked(|| {
                // Blob reads and temporary-file writes can take time. Compare the full approval
                // identity again, including confinement, original bytes, mode and checkpoint data.
                let current = self.preview(id, &root).map_err(|error| {
                    crate::transaction::TransactionError {
                        path: root.clone(),
                        source: std::io::Error::other(error.to_string()),
                    }
                })?;
                if current.token != expected_token {
                    return Err(crate::transaction::TransactionError {
                        path: root.clone(),
                        source: std::io::Error::other(
                            "files changed while staging the restore; review a new preview",
                        ),
                    });
                }
                Ok(())
            })
            .map_err(|error| CheckpointError::Io(error.to_string()))?;

        Ok(RestoreReport {
            checkpoint_id: checkpoint.id.clone(),
            restored_files: checkpoint.changes.len(),
            restored_paths: checkpoint.states.len(),
        })
    }
}

fn write_checkpoint_file(path: &Path, bytes: &[u8]) -> Result<(), CheckpointError> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(io)?;
    file.write_all(bytes).map_err(io)?;
    file.sync_all().map_err(io)
}

fn create_checkpoint_store(path: &Path) -> Result<(), CheckpointError> {
    let mut missing = Vec::new();
    let mut cursor = path;
    while !cursor.exists() {
        missing.push(cursor.to_path_buf());
        let Some(parent) = cursor.parent() else {
            break;
        };
        if parent.as_os_str().is_empty() {
            break;
        }
        cursor = parent;
    }
    fs::create_dir_all(path).map_err(io)?;
    for created in missing.iter().rev() {
        sync_checkpoint_directory(created)?;
        if let Some(parent) = created
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            sync_checkpoint_directory(parent)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn sync_checkpoint_directory(path: &Path) -> Result<(), CheckpointError> {
    fs::File::open(path)
        .and_then(|directory| directory.sync_all())
        .map_err(io)
}

#[cfg(not(unix))]
fn sync_checkpoint_directory(_path: &Path) -> Result<(), CheckpointError> {
    Ok(())
}

/// A per-process counter, so two checkpoints minted in the same millisecond differ.
fn next_sequence() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_repo() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("zoc-ckpt-{nanos}-{n}"));
        fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init"]).unwrap();
        git(&dir, &["config", "user.email", "test@example.com"]).unwrap();
        git(&dir, &["config", "user.name", "Test"]).unwrap();
        git(&dir, &["config", "commit.gpgsign", "false"]).unwrap();
        dir
    }

    #[test]
    fn clean_tree_returns_none() {
        let dir = temp_repo();
        assert_eq!(
            git_checkpoint(&dir, "zoc: pre-run checkpoint").unwrap(),
            None
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn dirty_tree_creates_named_commit_and_cleans_tree() {
        let dir = temp_repo();
        fs::write(dir.join("a.txt"), "hello").unwrap();
        assert!(is_dirty(&dir).unwrap());

        let hash = git_checkpoint(&dir, "zoc: pre-run checkpoint").unwrap();
        assert!(
            hash.is_some(),
            "a dirty tree should produce a checkpoint commit"
        );

        let subject = git(&dir, &["log", "-1", "--pretty=%s"]).unwrap();
        assert_eq!(subject.trim(), "zoc: pre-run checkpoint");
        assert!(
            !is_dirty(&dir).unwrap(),
            "tree should be clean after the checkpoint"
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn non_repo_returns_none() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("zoc-nonrepo-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(git_checkpoint(&dir, "x").unwrap(), None);
        assert!(!is_git_repo(&dir));
        fs::remove_dir_all(&dir).ok();
    }

    // ── The apply checkpoint store (R10.5, R10.6, R10.7, R10.15) ──────────

    struct Fixture {
        _guard: tempfile::TempDir,
        root: std::path::PathBuf,
        store: CheckpointStore,
    }

    fn fixture() -> Fixture {
        let guard = tempfile::tempdir().unwrap();
        let root = guard.path().join("workspace");
        let store = CheckpointStore::new(guard.path().join("checkpoints"));
        fs::create_dir_all(root.join("src")).unwrap();
        Fixture {
            _guard: guard,
            root,
            store,
        }
    }

    fn change(path: &str, action: &str, source: Option<&str>) -> PlannedChange {
        PlannedChange {
            path: path.to_string(),
            action: action.to_string(),
            source_path: source.map(str::to_string),
        }
    }

    #[test]
    fn checked_capture_publishes_only_reviewed_preimages() {
        let fixture = fixture();
        let first = fixture.root.join("src/a.txt");
        let second = fixture.root.join("src/b.txt");
        fs::write(&first, "reviewed a").unwrap();
        fs::write(&second, "intervening edit").unwrap();
        let changes = [
            change("src/a.txt", "modify", None),
            change("src/b.txt", "modify", None),
        ];
        let expected = |state: &PathState| {
            let expected = if state.path == "src/a.txt" {
                "reviewed a"
            } else {
                "reviewed b"
            };
            state.require_preimage(&digest_of(expected.as_bytes()), None)
        };
        let outcome =
            fixture
                .store
                .capture_checked(&fixture.root, "run1", "plan1", None, &changes, expected);
        assert!(
            matches!(outcome, Err(CheckpointError::PreimageChanged(path)) if path == "src/b.txt")
        );
        assert_eq!(fs::read_to_string(&second).unwrap(), "intervening edit");
        assert!(
            fs::read_dir(fixture._guard.path().join("checkpoints"))
                .unwrap()
                .next()
                .is_none(),
            "a rejected batch must not publish a rollback for different bytes"
        );

        fs::write(&second, "reviewed b").unwrap();
        let checkpoint = fixture
            .store
            .capture_checked(&fixture.root, "run1", "plan1", None, &changes, expected)
            .unwrap();
        fs::write(&first, "changed a").unwrap();
        fs::write(&second, "changed b").unwrap();
        fixture.store.rollback(&checkpoint.id).unwrap();
        assert_eq!(fs::read_to_string(&first).unwrap(), "reviewed a");
        assert_eq!(fs::read_to_string(&second).unwrap(), "reviewed b");
    }

    #[cfg(unix)]
    #[test]
    fn restore_preview_is_bound_to_the_reviewed_workspace_directory() {
        let fixture = fixture();
        let file = fixture.root.join("src/a.txt");
        fs::write(&file, "original").unwrap();
        let checkpoint = fixture
            .store
            .capture(
                &fixture.root,
                "run1",
                "plan1",
                None,
                &[change("src/a.txt", "modify", None)],
            )
            .unwrap();
        fs::write(&file, "applied").unwrap();
        let preview = fixture
            .store
            .preview(&checkpoint.id, &fixture.root)
            .unwrap();
        fs::rename(&fixture.root, fixture._guard.path().join("previous")).unwrap();
        fs::create_dir_all(fixture.root.join("src")).unwrap();
        fs::write(&file, "applied").unwrap();

        assert!(fixture
            .store
            .rollback_checked(&checkpoint.id, &fixture.root, &preview.token)
            .is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "applied");
    }

    #[test]
    fn listing_and_guarded_restore_preserve_workspace_and_preview_identity() {
        let fixture = fixture();
        let file = fixture.root.join("src/a.txt");
        fs::write(&file, "original").unwrap();
        let checkpoint = fixture
            .store
            .capture(
                &fixture.root,
                "run1",
                "plan1",
                None,
                &[change("src/a.txt", "modify", None)],
            )
            .unwrap();
        assert_eq!(fixture.store.list(&fixture.root).unwrap().len(), 1);
        let other = fixture._guard.path().join("other");
        fs::create_dir(&other).unwrap();
        assert!(fixture.store.list(&other).unwrap().is_empty());
        assert!(fixture.store.preview(&checkpoint.id, &other).is_err());
        fs::write(&file, "applied").unwrap();
        let preview = fixture
            .store
            .preview(&checkpoint.id, &fixture.root)
            .unwrap();
        fs::write(&file, "new user edit").unwrap();
        assert!(fixture
            .store
            .rollback_checked(&checkpoint.id, &fixture.root, &preview.token)
            .is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "new user edit");
        let next = fixture
            .store
            .preview(&checkpoint.id, &fixture.root)
            .unwrap();
        let report = fixture
            .store
            .rollback_checked(&checkpoint.id, &fixture.root, &next.token)
            .unwrap();
        assert_eq!(report.restored_paths, 1);
        assert_eq!(fs::read_to_string(&file).unwrap(), "original");
    }

    #[test]
    fn legacy_blob_changes_invalidate_the_approved_restore() {
        let fixture = fixture();
        let file = fixture.root.join("src/a.txt");
        fs::write(&file, "original").unwrap();
        let checkpoint = fixture
            .store
            .capture(
                &fixture.root,
                "run",
                "plan",
                None,
                &[change("src/a.txt", "modify", None)],
            )
            .unwrap();
        let manifest = fixture.store.path_of(&checkpoint.id).join("manifest.json");
        let mut legacy = checkpoint.clone();
        legacy.states[0].digest = None;
        fs::write(&manifest, serde_json::to_vec(&legacy).unwrap()).unwrap();
        fs::write(&file, "current edit").unwrap();
        let approved = fixture
            .store
            .preview(&checkpoint.id, &fixture.root)
            .unwrap();
        let blob = fixture
            .store
            .path_of(&checkpoint.id)
            .join("blobs")
            .join(legacy.states[0].blob.as_ref().unwrap());
        fs::write(blob, "changed recovery bytes").unwrap();
        assert!(fixture
            .store
            .rollback_checked(&checkpoint.id, &fixture.root, &approved.token,)
            .is_err());
        assert_eq!(fs::read(&file).unwrap(), b"current edit");
    }

    #[test]
    fn failed_and_oversized_captures_preserve_visible_checkpoints() {
        let fixture = fixture();
        let file = fixture.root.join("src/a.txt");
        fs::write(&file, "original").unwrap();
        let good = fixture
            .store
            .capture(
                &fixture.root,
                "run",
                "good",
                None,
                &[change("src/a.txt", "modify", None)],
            )
            .unwrap();
        assert!(fixture
            .store
            .capture(
                &fixture.root,
                "run",
                "bad",
                None,
                &[
                    change("src/a.txt", "modify", None),
                    change("../outside", "modify", None)
                ],
            )
            .is_err());
        let large = fixture.root.join("large.bin");
        fs::File::create(&large)
            .unwrap()
            .set_len(MAX_CHECKPOINT_FILE_BYTES + 1)
            .unwrap();
        assert!(fixture
            .store
            .capture(
                &fixture.root,
                "run",
                "oversized",
                None,
                &[change("large.bin", "delete", None)],
            )
            .is_err());
        assert_eq!(
            fs::metadata(&large).unwrap().len(),
            MAX_CHECKPOINT_FILE_BYTES + 1
        );
        assert_eq!(fs::read_dir(&fixture.store.dir).unwrap().count(), 1);
        // A directory left by an older interrupted capture never hides complete manifests.
        fs::create_dir(fixture.store.dir.join("ckpt_1_0000")).unwrap();
        let visible = fixture.store.list(&fixture.root).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, good.id);
    }

    #[test]
    fn all_four_actions_round_trip_through_capture_and_rollback() {
        let fixture = fixture();
        let root = &fixture.root;

        // The pre-apply workspace: three of the four actions need something to already exist.
        fs::write(root.join("src/modified.ts"), "before\n").unwrap();
        fs::write(root.join("src/deleted.ts"), "doomed\n").unwrap();
        fs::write(root.join("src/original.ts"), "moving\n").unwrap();

        let changes = [
            change("src/created.ts", "create", None),
            change("src/modified.ts", "modify", None),
            change("src/deleted.ts", "delete", None),
            change("src/renamed.ts", "rename", Some("src/original.ts")),
        ];
        let checkpoint = fixture
            .store
            .capture(root, "run_1", "plan_1", None, &changes)
            .expect("capture");

        // Now the apply itself, exactly as the bridge would perform it.
        fs::write(root.join("src/created.ts"), "new\n").unwrap();
        fs::write(root.join("src/modified.ts"), "after\n").unwrap();
        fs::remove_file(root.join("src/deleted.ts")).unwrap();
        fs::write(root.join("src/renamed.ts"), "moving\n").unwrap();
        fs::remove_file(root.join("src/original.ts")).unwrap();

        let report = fixture.store.rollback(&checkpoint.id).expect("rollback");

        // R10.7: the count is files, and a rename is one file across two paths.
        assert_eq!(report.restored_files, 4);
        assert_eq!(report.restored_paths, 5);
        assert_eq!(report.checkpoint_id, checkpoint.id);

        // R10.15, one clause at a time.
        assert!(
            !root.join("src/created.ts").exists(),
            "rolling back a create must remove the file, not empty it"
        );
        assert_eq!(
            fs::read_to_string(root.join("src/modified.ts")).unwrap(),
            "before\n"
        );
        assert_eq!(
            fs::read_to_string(root.join("src/deleted.ts")).unwrap(),
            "doomed\n"
        );
        assert_eq!(
            fs::read_to_string(root.join("src/original.ts")).unwrap(),
            "moving\n"
        );
        assert!(
            !root.join("src/renamed.ts").exists(),
            "rolling back a rename must return the file, not leave both ends"
        );
    }

    #[test]
    fn a_created_file_is_distinguished_from_one_that_existed_and_was_empty() {
        let fixture = fixture();
        let root = &fixture.root;
        fs::write(root.join("src/empty.ts"), "").unwrap();

        let checkpoint = fixture
            .store
            .capture(
                root,
                "run_1",
                "plan_1",
                None,
                &[
                    change("src/empty.ts", "modify", None),
                    change("src/fresh.ts", "create", None),
                ],
            )
            .expect("capture");

        fs::write(root.join("src/empty.ts"), "filled\n").unwrap();
        fs::write(root.join("src/fresh.ts"), "brand new\n").unwrap();
        fixture.store.rollback(&checkpoint.id).expect("rollback");

        // The whole reason `existed` is a field rather than an empty pre-image.
        assert_eq!(fs::read_to_string(root.join("src/empty.ts")).unwrap(), "");
        assert!(!root.join("src/fresh.ts").exists());
    }

    #[test]
    fn the_earliest_state_wins_when_one_path_is_touched_twice() {
        let fixture = fixture();
        let root = &fixture.root;
        fs::write(root.join("src/a.ts"), "original a\n").unwrap();

        // The collision the design's reverse-order rule exists for: `a` moves to `b`, and a new
        // `a` is created in its place. `a` is touched twice, and the state to restore is the one
        // from before the whole apply.
        let checkpoint = fixture
            .store
            .capture(
                root,
                "run_1",
                "plan_1",
                None,
                &[
                    change("src/b.ts", "rename", Some("src/a.ts")),
                    change("src/a.ts", "create", None),
                ],
            )
            .expect("capture");

        fs::write(root.join("src/b.ts"), "original a\n").unwrap();
        fs::write(root.join("src/a.ts"), "a different a\n").unwrap();
        fixture.store.rollback(&checkpoint.id).expect("rollback");

        assert_eq!(
            fs::read_to_string(root.join("src/a.ts")).unwrap(),
            "original a\n",
            "the pre-apply content of a path touched twice must be the earliest one"
        );
        assert!(!root.join("src/b.ts").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_restored_file_keeps_its_mode_bits() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = fixture();
        let root = &fixture.root;
        let script = root.join("src/run.sh");
        fs::write(&script, "#!/bin/sh\necho hi\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let checkpoint = fixture
            .store
            .capture(
                root,
                "run_1",
                "plan_1",
                None,
                &[change("src/run.sh", "delete", None)],
            )
            .expect("capture");

        fs::remove_file(&script).unwrap();
        fixture.store.rollback(&checkpoint.id).expect("rollback");

        // A restored executable that is no longer executable is a rollback that did not finish.
        let mode = fs::metadata(&script).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755);
    }

    #[test]
    fn the_manifest_identifies_the_run_the_files_and_the_time() {
        let fixture = fixture();
        let checkpoint = fixture
            .store
            .capture(
                &fixture.root,
                "run_42",
                "plan_7",
                Some("deadbeef".into()),
                &[change("src/created.ts", "create", None)],
            )
            .expect("capture");

        // R10.5's three facts, plus the git commit as a recorded extra rather than as the id.
        let reloaded = fixture.store.load(&checkpoint.id).expect("load");
        assert_eq!(reloaded.run_id, "run_42");
        assert_eq!(reloaded.plan_id, "plan_7");
        assert!(reloaded.created_at_ms > 0);
        assert_eq!(reloaded.changes.len(), 1);
        assert_eq!(reloaded.changes[0].action, "create");
        assert_eq!(reloaded.git_commit.as_deref(), Some("deadbeef"));
        assert!(reloaded.id.starts_with("ckpt_"));
    }

    #[test]
    fn an_id_that_is_not_ours_is_refused_rather_than_resolved() {
        let fixture = fixture();
        // Traversal, an empty id, and a plausible-but-absent id all have to be refusals: the id
        // arrives over a loopback socket and names a directory.
        for id in ["../../etc", "", "ckpt_../..", "nope", "ckpt_missing"] {
            let outcome = fixture.store.rollback(id);
            assert!(
                matches!(outcome, Err(CheckpointError::NotFound(_))),
                "{id} was not refused: {outcome:?}"
            );
        }
    }

    #[test]
    fn a_corrupted_blob_refuses_to_restore() {
        let fixture = fixture();
        let root = &fixture.root;
        fs::write(root.join("src/a.ts"), "good content\n").unwrap();

        let checkpoint = fixture
            .store
            .capture(
                root,
                "run_1",
                "plan_1",
                None,
                &[change("src/a.ts", "modify", None)],
            )
            .expect("capture");

        // Tamper with the stored pre-image. Restoring it would put content in the workspace that
        // the user never had, which is worse than refusing.
        let blob = fixture
            .store
            .path_of(&checkpoint.id)
            .join("blobs")
            .join("0000");
        fs::write(&blob, "tampered\n").unwrap();

        fs::write(root.join("src/a.ts"), "applied\n").unwrap();
        let outcome = fixture.store.rollback(&checkpoint.id);
        assert!(
            matches!(outcome, Err(CheckpointError::Corrupt(_))),
            "{outcome:?}"
        );
        assert_eq!(
            fs::read_to_string(root.join("src/a.ts")).unwrap(),
            "applied\n",
            "a refused rollback must change nothing"
        );
    }

    #[test]
    fn a_path_outside_the_workspace_is_refused_at_capture() {
        let fixture = fixture();
        for path in ["../escape.ts", "/etc/passwd", ""] {
            let outcome = fixture.store.capture(
                &fixture.root,
                "run_1",
                "plan_1",
                None,
                &[change(path, "modify", None)],
            );
            assert!(outcome.is_err(), "{path} was captured");
        }
    }

    #[cfg(unix)]
    #[test]
    fn rollback_refuses_a_symlinked_parent_without_changing_any_file() {
        let fixture = fixture();
        let outside = fixture._guard.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(fixture.root.join("safe.ts"), "safe before").unwrap();
        fs::write(fixture.root.join("src/a.ts"), "workspace before").unwrap();
        fs::write(outside.join("a.ts"), "unrelated outside").unwrap();
        fs::write(outside.join("created.ts"), "outside must not be deleted").unwrap();
        let checkpoint = fixture
            .store
            .capture(
                &fixture.root,
                "run",
                "plan",
                None,
                &[
                    change("safe.ts", "modify", None),
                    change("src/a.ts", "modify", None),
                    change("src/created.ts", "create", None),
                ],
            )
            .unwrap();
        fs::write(fixture.root.join("safe.ts"), "safe after").unwrap();
        fs::rename(fixture.root.join("src"), fixture.root.join("old-src")).unwrap();
        std::os::unix::fs::symlink(&outside, fixture.root.join("src")).unwrap();

        assert!(matches!(
            fixture.store.rollback(&checkpoint.id),
            Err(CheckpointError::Corrupt(_))
        ));
        assert_eq!(
            fs::read_to_string(outside.join("a.ts")).unwrap(),
            "unrelated outside"
        );
        assert_eq!(
            fs::read_to_string(outside.join("created.ts")).unwrap(),
            "outside must not be deleted"
        );
        assert_eq!(
            fs::read_to_string(fixture.root.join("safe.ts")).unwrap(),
            "safe after"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rollback_refuses_a_symlinked_file_and_a_retargeted_workspace_root() {
        let fixture = fixture();
        fs::write(fixture.root.join("src/a.ts"), "before").unwrap();
        let outside = fixture._guard.path().join("outside.ts");
        fs::write(&outside, "unrelated").unwrap();
        let checkpoint = fixture
            .store
            .capture(
                &fixture.root,
                "run",
                "plan",
                None,
                &[change("src/a.ts", "modify", None)],
            )
            .unwrap();
        fs::remove_file(fixture.root.join("src/a.ts")).unwrap();
        std::os::unix::fs::symlink(&outside, fixture.root.join("src/a.ts")).unwrap();
        assert!(fixture.store.rollback(&checkpoint.id).is_err());
        assert_eq!(fs::read_to_string(&outside).unwrap(), "unrelated");

        fs::rename(&fixture.root, fixture._guard.path().join("old-workspace")).unwrap();
        let replacement = fixture._guard.path().join("replacement");
        fs::create_dir_all(replacement.join("src")).unwrap();
        fs::write(replacement.join("src/a.ts"), "replacement").unwrap();
        std::os::unix::fs::symlink(&replacement, &fixture.root).unwrap();
        assert!(fixture.store.rollback(&checkpoint.id).is_err());
        assert_eq!(
            fs::read_to_string(replacement.join("src/a.ts")).unwrap(),
            "replacement"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rollback_refuses_linked_blob_and_checkpoint_directories() {
        let fixture = fixture();
        let target = fixture.root.join("src/a.ts");
        fs::write(&target, "before").unwrap();
        let checkpoint = fixture
            .store
            .capture(
                &fixture.root,
                "run",
                "plan",
                None,
                &[change("src/a.ts", "modify", None)],
            )
            .unwrap();
        fs::write(&target, "applied").unwrap();
        let directory = fixture.store.path_of(&checkpoint.id);
        let blobs = directory.join("blobs");
        let saved_blobs = directory.join("saved-blobs");
        fs::rename(&blobs, &saved_blobs).unwrap();
        std::os::unix::fs::symlink(&saved_blobs, &blobs).unwrap();
        assert!(matches!(
            fixture.store.rollback(&checkpoint.id),
            Err(CheckpointError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&target).unwrap(), "applied");
        fs::remove_file(&blobs).unwrap();
        fs::rename(&saved_blobs, &blobs).unwrap();

        let saved_checkpoint = fixture._guard.path().join("saved-checkpoint");
        fs::rename(&directory, &saved_checkpoint).unwrap();
        std::os::unix::fs::symlink(&saved_checkpoint, &directory).unwrap();
        assert!(matches!(
            fixture.store.rollback(&checkpoint.id),
            Err(CheckpointError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&target).unwrap(), "applied");
    }

    #[cfg(unix)]
    #[test]
    fn capture_refuses_symlinked_files_and_parents() {
        let fixture = fixture();
        let outside = fixture._guard.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("a.ts"), "outside").unwrap();
        std::os::unix::fs::symlink(&outside, fixture.root.join("link")).unwrap();
        std::os::unix::fs::symlink(outside.join("a.ts"), fixture.root.join("file.ts")).unwrap();
        for path in ["link/a.ts", "link/new.ts", "file.ts"] {
            assert!(fixture
                .store
                .capture(
                    &fixture.root,
                    "run",
                    "plan",
                    None,
                    &[change(path, "modify", None)]
                )
                .is_err());
        }
        assert_eq!(fs::read_to_string(outside.join("a.ts")).unwrap(), "outside");
    }
}
