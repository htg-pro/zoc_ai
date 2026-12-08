//! Workspace filesystem commands. The frontend uses these instead of the raw
//! `tauri-plugin-fs` API because we (a) restrict every operation to the
//! active workspace root via `WorkspaceState`, (b) hand back a richer
//! `FileNode` tree shape, and (c) own the file-watcher channel that drives
//! Monaco's "disk-truth" refresh.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Runtime};
use zoc_studio_hotpath::transaction::{Transaction, TransactionError};

use crate::workspace::{ensure_within_root, ensure_within_workspace, WorkspaceState};

const MAX_DOCUMENT_BYTES: usize = 2 * 1024 * 1024;
pub(crate) static DOCUMENT_IO: Mutex<()> = Mutex::new(());

/// Content-addressed snapshot used by the human editor's optimistic save.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceDocument {
    pub path: String,
    pub content: String,
    pub hash: String,
}

#[derive(Serialize, Debug)]
pub struct DocumentError {
    pub code: &'static str,
    pub message: String,
}

impl DocumentError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    fn io(error: impl std::fmt::Display) -> Self {
        Self::new("document_io", error.to_string())
    }
}

#[derive(Serialize, Debug)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DocumentSaveResult {
    Saved { document: WorkspaceDocument },
    Conflict { document: Option<WorkspaceDocument> },
}

fn document_hash(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn read_document_at(path: &Path) -> Result<Option<WorkspaceDocument>, DocumentError> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A special file must not hold the editor and workspace locks waiting for a writer.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(DocumentError::io(error)),
    };
    let metadata = file.metadata().map_err(DocumentError::io)?;
    if !metadata.is_file() {
        return Err(DocumentError::new(
            "not_text",
            "Choose a regular UTF-8 text file.",
        ));
    }
    if metadata.len() > MAX_DOCUMENT_BYTES as u64 {
        return Err(DocumentError::new(
            "document_too_large",
            "The editor supports text files up to 2 MiB.",
        ));
    }
    let mut bytes = Vec::new();
    file.take((MAX_DOCUMENT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(DocumentError::io)?;
    if bytes.len() > MAX_DOCUMENT_BYTES {
        return Err(DocumentError::new(
            "document_too_large",
            "The editor supports text files up to 2 MiB.",
        ));
    }
    let hash = document_hash(&bytes);
    if bytes.contains(&0) {
        return Err(DocumentError::new(
            "not_text",
            "Binary files cannot be edited as text.",
        ));
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| DocumentError::new("not_text", "This file is not valid UTF-8 text."))?;
    Ok(Some(WorkspaceDocument {
        path: path.to_string_lossy().into_owned(),
        content,
        hash,
    }))
}

fn document_path(
    root: Option<&PathBuf>,
    path: &str,
    expected_root: &str,
) -> Result<PathBuf, DocumentError> {
    let root = root.ok_or_else(|| {
        DocumentError::new(
            "workspace_changed",
            "Choose a workspace before editing a file.",
        )
    })?;
    let current = std::fs::canonicalize(root).map_err(DocumentError::io)?;
    let expected = std::fs::canonicalize(expected_root).map_err(|_| {
        DocumentError::new(
            "workspace_changed",
            "The workspace changed. Reopen the file in the current workspace.",
        )
    })?;
    if current != expected {
        return Err(DocumentError::new(
            "workspace_changed",
            "The workspace changed. Reopen the file in the current workspace.",
        ));
    }
    ensure_within_root(&current, Path::new(path))
        .map_err(|error| DocumentError::new("outside_workspace", error))
}

fn read_document(
    workspace: &WorkspaceState,
    path: &str,
    expected_root: &str,
) -> Result<WorkspaceDocument, DocumentError> {
    // Keep a workspace switch from changing the authorization root midway through I/O.
    let root = workspace.root.lock();
    let _io = DOCUMENT_IO.lock();
    let resolved = document_path(root.as_ref(), path, expected_root)?;
    read_document_at(&resolved)?.ok_or_else(|| {
        DocumentError::new(
            "document_missing",
            "The file no longer exists. Refresh the workspace tree.",
        )
    })
}

fn save_document(
    workspace: &WorkspaceState,
    path: &str,
    content: &str,
    expected_hash: &str,
    expected_root: &str,
    before_replace: impl FnOnce(),
) -> Result<DocumentSaveResult, DocumentError> {
    if content.len() > MAX_DOCUMENT_BYTES {
        return Err(DocumentError::new(
            "document_too_large",
            "The editor supports text files up to 2 MiB.",
        ));
    }
    if content.as_bytes().contains(&0) {
        return Err(DocumentError::new(
            "not_text",
            "Binary content cannot be saved by the text editor.",
        ));
    }
    let root = workspace.root.lock();
    let _io = DOCUMENT_IO.lock();
    let resolved = document_path(root.as_ref(), path, expected_root)?;
    let current = read_document_at(&resolved)?;
    if current.as_ref().map(|document| document.hash.as_str()) != Some(expected_hash) {
        return Ok(DocumentSaveResult::Conflict { document: current });
    }
    let permissions = std::fs::metadata(&resolved)
        .map_err(DocumentError::io)?
        .permissions();
    if permissions.readonly() {
        return Err(DocumentError::new(
            "document_read_only",
            "The file is read-only. Change its permissions before saving.",
        ));
    }
    let mut transaction = Transaction::new();
    transaction.add_write(&resolved, content.as_bytes());
    // The Linux transaction pins the parent directory during staging and checks
    // its identity again at publication. Preserve the editor's typed conflicts.
    let mut refusal = None;
    let commit = transaction.commit_checked(|| {
        before_replace();
        let validate = || -> Result<Option<DocumentSaveResult>, DocumentError> {
            document_path(root.as_ref(), path, expected_root)?;
            let latest = read_document_at(&resolved)?;
            if latest.as_ref().map(|document| document.hash.as_str()) != Some(expected_hash) {
                return Ok(Some(DocumentSaveResult::Conflict { document: latest }));
            }
            if std::fs::metadata(&resolved).map_err(DocumentError::io)?.permissions() != permissions {
                return Err(DocumentError::new(
                    "document_permissions_changed",
                    "The file permissions changed during the save. Review them before saving again.",
                ));
            }
            Ok(None)
        };
        refusal = Some(match validate() {
            Ok(None) => return Ok(()),
            Ok(Some(conflict)) => Ok(conflict),
            Err(error) => Err(error),
        });
        Err(TransactionError {
            path: resolved.clone(),
            source: std::io::Error::other("The document changed during the save."),
        })
    });
    if let Some(result) = refusal {
        return result;
    }
    commit.map_err(DocumentError::io)?;
    Ok(DocumentSaveResult::Saved {
        document: WorkspaceDocument {
            path: resolved.to_string_lossy().into_owned(),
            content: content.into(),
            hash: document_hash(content.as_bytes()),
        },
    })
}

#[tauri::command]
pub fn workspace_read_document(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
    expected_workspace_root: String,
) -> Result<WorkspaceDocument, DocumentError> {
    read_document(&workspace, &path, &expected_workspace_root)
}

#[tauri::command]
pub fn workspace_save_document(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
    content: String,
    expected_hash: String,
    expected_workspace_root: String,
) -> Result<DocumentSaveResult, DocumentError> {
    save_document(
        &workspace,
        &path,
        &content,
        &expected_hash,
        &expected_workspace_root,
        || {},
    )
}

#[derive(Default)]
pub struct WatcherState {
    debouncer: Mutex<Option<Debouncer<notify::RecommendedWatcher>>>,
    root: Mutex<Option<PathBuf>>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub kind: String, // "file" | "dir"
    pub children: Option<Vec<FileNode>>,
}

const IGNORED: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".venv",
    ".pythonlibs",
    "__pycache__",
    ".next",
    ".cache",
    ".local",
    ".pnpm-store",
];

fn ignored(name: &str) -> bool {
    IGNORED.contains(&name)
}

/// The same prune rule, for the Agent_Runtime's own bounded listing (`runtime_bridge::walk_bounded`).
///
/// Exported rather than duplicated: the agent and the file tree must agree about what is not worth
/// walking, or a model is told a directory is empty that the user can plainly see is not.
pub(crate) fn is_ignored_name(name: &str) -> bool {
    ignored(name)
}

fn list(root: &Path, depth: usize) -> std::io::Result<Vec<FileNode>> {
    if depth == 0 {
        return Ok(vec![]);
    }
    let mut out: Vec<FileNode> = Vec::new();
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if ignored(&name) {
            continue;
        }
        let path = entry.path();
        let path_s = path.to_string_lossy().into_owned();
        if ft.is_dir() {
            let children = list(&path, depth - 1).unwrap_or_default();
            out.push(FileNode {
                name,
                path: path_s,
                kind: "dir".into(),
                children: Some(children),
            });
        } else if ft.is_file() {
            out.push(FileNode {
                name,
                path: path_s,
                kind: "file".into(),
                children: None,
            });
        }
    }
    out.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
        ("dir", "file") => std::cmp::Ordering::Less,
        ("file", "dir") => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(out)
}

#[tauri::command]
pub fn fs_list_dir(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    root: String,
    depth: Option<usize>,
) -> Result<Vec<FileNode>, String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&root))?;
    list(&resolved, depth.unwrap_or(5)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn fs_read_text(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<String, String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&path))?;
    std::fs::read_to_string(&resolved).map_err(|e| format!("read {}: {e}", resolved.display()))
}

#[tauri::command]
pub fn fs_write_text(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
    content: String,
) -> Result<(), String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&path))?;
    if let Some(parent) = resolved.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&resolved, content).map_err(|e| format!("write {}: {e}", resolved.display()))
}

#[tauri::command]
pub fn fs_watch_start<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, Arc<WatcherState>>,
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    root: String,
) -> Result<(), String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&root))?;

    state.debouncer.lock().take();

    let app_clone = app.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(250),
        move |res: DebounceEventResult| {
            if let Ok(events) = res {
                let paths: Vec<String> = events
                    .into_iter()
                    .map(|e| e.path.to_string_lossy().into_owned())
                    .collect();
                if !paths.is_empty() {
                    let _ = app_clone.emit("fs://changed", paths);
                }
            }
        },
    )
    .map_err(|e| e.to_string())?;

    debouncer
        .watcher()
        .watch(&resolved, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    *state.debouncer.lock() = Some(debouncer);
    *state.root.lock() = Some(resolved);
    Ok(())
}

#[tauri::command]
pub fn fs_watch_stop(state: tauri::State<'_, Arc<WatcherState>>) -> Result<(), String> {
    state.debouncer.lock().take();
    state.root.lock().take();
    Ok(())
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FileStat {
    pub exists: bool,
    pub is_dir: bool,
    pub is_file: bool,
    pub size: u64,
    /// Last-modified time in milliseconds since the Unix epoch, when known.
    pub modified_ms: Option<u64>,
}

#[tauri::command]
pub fn fs_stat(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<FileStat, String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&path))?;
    match std::fs::metadata(&resolved) {
        Ok(meta) => {
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);
            Ok(FileStat {
                exists: true,
                is_dir: meta.is_dir(),
                is_file: meta.is_file(),
                size: meta.len(),
                modified_ms,
            })
        }
        Err(_) => Ok(FileStat {
            exists: false,
            is_dir: false,
            is_file: false,
            size: 0,
            modified_ms: None,
        }),
    }
}

#[tauri::command]
pub fn fs_create_file(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<String, String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&path))?;
    if resolved.exists() {
        return Err(format!("{} already exists", resolved.display()));
    }
    if let Some(parent) = resolved.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&resolved, "").map_err(|e| format!("create {}: {e}", resolved.display()))?;
    Ok(resolved.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn fs_create_dir(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<String, String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&path))?;
    if resolved.exists() {
        return Err(format!("{} already exists", resolved.display()));
    }
    std::fs::create_dir_all(&resolved).map_err(|e| format!("mkdir {}: {e}", resolved.display()))?;
    Ok(resolved.to_string_lossy().into_owned())
}

/// Rename/move `from` → `to`. Both endpoints are validated against the
/// workspace so neither side can escape it. `to` must not already exist.
fn move_within(workspace: &WorkspaceState, from: &str, to: &str) -> Result<String, String> {
    let src = ensure_within_workspace(workspace, Path::new(from))?;
    if !src.exists() {
        return Err(format!("{} does not exist", src.display()));
    }
    let dst = ensure_within_workspace(workspace, Path::new(to))?;
    if dst.exists() {
        return Err(format!("{} already exists", dst.display()));
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&src, &dst)
        .map_err(|e| format!("move {} -> {}: {e}", src.display(), dst.display()))?;
    Ok(dst.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn fs_rename(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    from: String,
    to: String,
) -> Result<String, String> {
    move_within(&workspace, &from, &to)
}

#[tauri::command]
pub fn fs_move(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    from: String,
    to: String,
) -> Result<String, String> {
    move_within(&workspace, &from, &to)
}

#[tauri::command]
pub fn fs_delete(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<(), String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&path))?;
    if !resolved.exists() {
        return Err(format!("{} does not exist", resolved.display()));
    }
    // Guard: never delete the workspace root itself.
    if let Some(root) = workspace.get() {
        if let Ok(root_canon) = std::fs::canonicalize(&root) {
            if resolved == root_canon {
                return Err("refusing to delete the workspace root".into());
            }
        }
    }
    let meta = std::fs::symlink_metadata(&resolved).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        std::fs::remove_dir_all(&resolved)
            .map_err(|e| format!("delete dir {}: {e}", resolved.display()))
    } else {
        std::fs::remove_file(&resolved).map_err(|e| format!("delete {}: {e}", resolved.display()))
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else if ft.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Compute a non-colliding "… copy" sibling path for `src`.
fn unique_copy_path(src: &Path) -> PathBuf {
    let parent = src.parent().unwrap_or_else(|| Path::new("."));
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = src.extension().map(|e| e.to_string_lossy().into_owned());
    let make = |suffix: String| -> PathBuf {
        let name = match &ext {
            Some(e) => format!("{stem}{suffix}.{e}"),
            None => format!("{stem}{suffix}"),
        };
        parent.join(name)
    };
    let first = make(" copy".into());
    if !first.exists() {
        return first;
    }
    let mut n = 2;
    loop {
        let candidate = make(format!(" copy {n}"));
        if !candidate.exists() {
            return candidate;
        }
        n += 1;
    }
}

#[tauri::command]
pub fn fs_duplicate(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<String, String> {
    let src = ensure_within_workspace(&workspace, Path::new(&path))?;
    if !src.exists() {
        return Err(format!("{} does not exist", src.display()));
    }
    let dst = unique_copy_path(&src);
    // Validate the computed destination stays in the workspace too.
    let dst = ensure_within_workspace(&workspace, &dst)?;
    let meta = std::fs::symlink_metadata(&src).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        copy_dir_recursive(&src, &dst).map_err(|e| format!("duplicate dir: {e}"))?;
    } else {
        std::fs::copy(&src, &dst).map_err(|e| format!("duplicate: {e}"))?;
    }
    Ok(dst.to_string_lossy().into_owned())
}

/// Reveal a path in the OS file manager. Best-effort: errors from the spawned
/// helper are surfaced so the UI can fall back to copy-path.
#[tauri::command]
pub fn fs_reveal(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    path: String,
) -> Result<(), String> {
    let resolved = ensure_within_workspace(&workspace, Path::new(&path))?;
    let p = resolved.to_string_lossy().into_owned();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg("-R").arg(&p).spawn();
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer")
        .arg(format!("/select,{p}"))
        .spawn();
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let result = {
        // Linux/BSD: xdg-open has no "select" semantics, so open the parent
        // directory containing the entry.
        let dir = resolved
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or(p.clone());
        std::process::Command::new("xdg-open").arg(dir).spawn()
    };
    result.map(|_| ()).map_err(|e| format!("reveal {p}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::WorkspaceState;
    use std::fs;

    fn temp_ws() -> (PathBuf, WorkspaceState) {
        let base = std::env::temp_dir().join(format!(
            "zoc-fs-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&base).unwrap();
        let ws = WorkspaceState::default();
        ws.set(Some(base.clone()));
        (base, ws)
    }

    fn document_fixture() -> (tempfile::TempDir, WorkspaceState, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let ws = WorkspaceState::default();
        ws.set(Some(dir.path().to_path_buf()));
        let path = dir.path().join("main.ts");
        fs::write(&path, "const value = 1;\r\n").unwrap();
        (dir, ws, path)
    }

    #[test]
    fn document_read_returns_exact_utf8_and_content_hash() {
        let (dir, ws, path) = document_fixture();
        let original = "\u{feff}const value = '日本語';\r\n";
        fs::write(&path, original).unwrap();
        let document = read_document(&ws, "main.ts", dir.path().to_str().unwrap()).unwrap();
        assert_eq!(document.content, original);
        assert_eq!(document.hash, document_hash(original.as_bytes()));
        assert_eq!(Path::new(&document.path), path);
    }

    #[test]
    fn document_save_replaces_atomically_with_the_next_hash() {
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        let original = read_document(&ws, "main.ts", root).unwrap();
        let next = "const value = 2;\n";
        let result = save_document(&ws, "main.ts", next, &original.hash, root, || {
            assert_eq!(fs::read_to_string(&path).unwrap(), original.content);
        })
        .unwrap();
        let DocumentSaveResult::Saved { document } = result else {
            panic!("save conflicted");
        };
        assert_eq!(document.content, next);
        assert_eq!(document.hash, document_hash(next.as_bytes()));
        assert_eq!(fs::read_to_string(&path).unwrap(), next);
        assert_eq!(
            fs::read_dir(dir.path()).unwrap().count(),
            1,
            "temporary files leaked"
        );
    }

    #[test]
    fn document_save_reports_external_changes_without_overwriting_them() {
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        let original = read_document(&ws, "main.ts", root).unwrap();
        fs::write(&path, "external update").unwrap();
        let result =
            save_document(&ws, "main.ts", "my draft", &original.hash, root, || {}).unwrap();
        let DocumentSaveResult::Conflict {
            document: Some(document),
        } = result
        else {
            panic!("expected conflict");
        };
        assert_eq!(document.content, "external update");
        assert_eq!(fs::read_to_string(&path).unwrap(), "external update");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn document_save_detects_a_change_during_staging_and_cleans_the_temporary() {
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        let original = read_document(&ws, "main.ts", root).unwrap();
        let result = save_document(&ws, "main.ts", "my draft", &original.hash, root, || {
            fs::write(&path, "changed during staging").unwrap();
        })
        .unwrap();
        assert!(matches!(
            result,
            DocumentSaveResult::Conflict { document: Some(_) }
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), "changed during staging");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn document_save_never_recreates_a_deleted_file() {
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        let original = read_document(&ws, "main.ts", root).unwrap();
        fs::remove_file(&path).unwrap();
        assert!(matches!(
            save_document(&ws, "main.ts", "draft", &original.hash, root, || {}).unwrap(),
            DocumentSaveResult::Conflict { document: None }
        ));
        assert!(!path.exists());
    }

    #[test]
    fn document_access_refuses_a_stale_workspace_even_for_a_nested_file() {
        let (dir, ws, _) = document_fixture();
        let nested = dir.path().join("nested");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("main.ts"), "nested").unwrap();
        ws.set(Some(nested.clone()));
        let stale = dir.path().to_str().unwrap();
        assert_eq!(
            read_document(&ws, nested.join("main.ts").to_str().unwrap(), stale)
                .unwrap_err()
                .code,
            "workspace_changed"
        );
        assert_eq!(
            save_document(
                &ws,
                "main.ts",
                "draft",
                &document_hash(b"nested"),
                stale,
                || {}
            )
            .unwrap_err()
            .code,
            "workspace_changed"
        );
        assert_eq!(
            fs::read_to_string(nested.join("main.ts")).unwrap(),
            "nested"
        );
    }

    #[test]
    fn document_access_is_confined_to_the_current_workspace() {
        let (dir, ws, _) = document_fixture();
        let root = dir.path().to_str().unwrap();
        assert_eq!(
            read_document(&ws, "../escape.txt", root).unwrap_err().code,
            "outside_workspace"
        );
        assert_eq!(
            save_document(&ws, "../escape.txt", "draft", "", root, || {})
                .unwrap_err()
                .code,
            "outside_workspace"
        );
    }

    #[test]
    fn document_read_refuses_binary_invalid_utf8_and_oversized_files() {
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        for bytes in [b"binary\0data".as_slice(), &[0xff, 0xfe]] {
            fs::write(&path, bytes).unwrap();
            assert_eq!(
                read_document(&ws, "main.ts", root).unwrap_err().code,
                "not_text"
            );
        }
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_DOCUMENT_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(
            read_document(&ws, "main.ts", root).unwrap_err().code,
            "document_too_large"
        );
    }

    #[test]
    fn simultaneous_editor_saves_cannot_both_use_the_same_base_hash() {
        let (dir, ws, path) = document_fixture();
        let ws = Arc::new(ws);
        let root = dir.path().to_string_lossy().into_owned();
        let original = read_document(&ws, "main.ts", &root).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = ["first", "second"]
            .into_iter()
            .map(|text| {
                let ws = ws.clone();
                let root = root.clone();
                let hash = original.hash.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    save_document(&ws, "main.ts", text, &hash, &root, || {}).unwrap()
                })
            })
            .collect();
        let results: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, DocumentSaveResult::Saved { .. }))
                .count(),
            1
        );
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, DocumentSaveResult::Conflict { .. }))
                .count(),
            1
        );
        assert!(["first", "second"].contains(&fs::read_to_string(&path).unwrap().as_str()));
    }

    #[cfg(unix)]
    #[test]
    fn document_save_preserves_executable_permissions_and_respects_read_only() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        let original = read_document(&ws, "main.ts", root).unwrap();
        save_document(&ws, "main.ts", "next", &original.hash, root, || {}).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o755
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        assert_eq!(
            save_document(
                &ws,
                "main.ts",
                "draft",
                &document_hash(b"next"),
                root,
                || {}
            )
            .unwrap_err()
            .code,
            "document_read_only"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "next");
    }

    #[cfg(unix)]
    #[test]
    fn document_save_preserves_permission_changes_made_during_staging() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        let document = read_document(&ws, "main.ts", root).unwrap();
        let result = save_document(&ws, "main.ts", "draft", &document.hash, root, || {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        });
        assert_eq!(result.unwrap_err().code, "document_permissions_changed");
        assert_eq!(fs::read_to_string(&path).unwrap(), document.content);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o444
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn document_save_does_not_publish_into_a_replaced_parent_directory() {
        let (dir, ws, _) = document_fixture();
        let root = dir.path().to_str().unwrap();
        let folder = dir.path().join("src");
        let original_folder = dir.path().join("old-src");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("index.ts"), "first").unwrap();
        let result = save_document(
            &ws,
            "src/index.ts",
            "draft",
            &document_hash(b"first"),
            root,
            || {
                fs::rename(&folder, &original_folder).unwrap();
                fs::create_dir(&folder).unwrap();
                fs::write(folder.join("index.ts"), "first").unwrap();
            },
        );
        assert!(result.is_err());
        for directory in [folder, original_folder] {
            assert_eq!(
                fs::read_to_string(directory.join("index.ts")).unwrap(),
                "first"
            );
            assert_eq!(fs::read_dir(directory).unwrap().count(), 1);
        }
    }

    #[cfg(unix)]
    #[test]
    fn document_access_refuses_symlinks_and_a_link_swapped_during_staging() {
        use std::os::unix::fs::symlink;
        let (dir, ws, path) = document_fixture();
        let root = dir.path().to_str().unwrap();
        let link = dir.path().join("link.ts");
        symlink(&path, &link).unwrap();
        assert_eq!(
            read_document(&ws, "link.ts", root).unwrap_err().code,
            "outside_workspace"
        );
        let original = read_document(&ws, "main.ts", root).unwrap();
        let alternate = dir.path().join("alternate.ts");
        fs::write(&alternate, "must survive").unwrap();
        let result = save_document(&ws, "main.ts", "draft", &original.hash, root, || {
            fs::remove_file(&path).unwrap();
            symlink(&alternate, &path).unwrap();
        });
        assert_eq!(result.unwrap_err().code, "outside_workspace");
        assert_eq!(fs::read_to_string(&alternate).unwrap(), "must survive");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[test]
    fn move_within_renames_inside_workspace() {
        let (base, ws) = temp_ws();
        let src = base.join("a.txt");
        fs::write(&src, "hi").unwrap();
        let dst = base.join("b.txt");
        let out = move_within(&ws, src.to_str().unwrap(), dst.to_str().unwrap()).unwrap();
        assert!(dst.exists());
        assert!(!src.exists());
        assert!(out.ends_with("b.txt"));
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn move_within_rejects_destination_outside_workspace() {
        let (base, ws) = temp_ws();
        let src = base.join("a.txt");
        fs::write(&src, "hi").unwrap();
        // Destination parent (the system temp dir) is outside the workspace root.
        let outside = std::env::temp_dir().join("zoc-escape-target.txt");
        let res = move_within(&ws, src.to_str().unwrap(), outside.to_str().unwrap());
        assert!(
            res.is_err(),
            "moving outside the workspace must be rejected"
        );
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn unique_copy_path_avoids_collisions() {
        let (base, _ws) = temp_ws();
        let f = base.join("note.md");
        fs::write(&f, "x").unwrap();
        let c1 = unique_copy_path(&f);
        assert_eq!(c1.file_name().unwrap().to_string_lossy(), "note copy.md");
        fs::write(&c1, "x").unwrap();
        let c2 = unique_copy_path(&f);
        assert_eq!(c2.file_name().unwrap().to_string_lossy(), "note copy 2.md");
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn copy_dir_recursive_copies_tree() {
        let (base, _ws) = temp_ws();
        let src = base.join("src");
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::write(src.join("a.txt"), "a").unwrap();
        fs::write(src.join("sub").join("b.txt"), "b").unwrap();
        let dst = base.join("dst");
        copy_dir_recursive(&src, &dst).unwrap();
        assert!(dst.join("a.txt").exists());
        assert!(dst.join("sub").join("b.txt").exists());
        fs::remove_dir_all(&base).ok();
    }
}
