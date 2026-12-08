//! Confined workspace search and preview-bound, checkpointed selected replacements.
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use zoc_studio_hotpath::checkpoint::{CheckpointError, CheckpointStore, PlannedChange};
use zoc_studio_hotpath::search::{
    self, ReplaceOptions, SearchOptions, SearchResults, WorkspaceReplacePreview,
};
use zoc_studio_hotpath::transaction::{Transaction, TransactionError};

use crate::workspace::{ensure_within_root, WorkspaceState};

fn root(current: Option<&PathBuf>, expected: Option<&str>) -> Result<PathBuf, String> {
    let current = current.ok_or("Choose a workspace first")?;
    let root = std::fs::canonicalize(current).map_err(|error| error.to_string())?;
    if let Some(expected) = expected {
        if std::fs::canonicalize(expected).map_err(|error| error.to_string())? != root {
            return Err("The workspace changed. Search again in the active workspace.".into());
        }
    }
    Ok(root)
}

#[tauri::command]
pub async fn fs_search(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    options: SearchOptions,
    workspace_root: Option<String>,
) -> Result<SearchResults, String> {
    let workspace = Arc::clone(&workspace);
    tauri::async_runtime::spawn_blocking(move || {
        let root = {
            let guard = workspace.root.lock();
            root(guard.as_ref(), workspace_root.as_deref())?
        };
        if options.query.trim().is_empty() {
            return Ok(SearchResults {
                files: vec![],
                total: 0,
                truncated: false,
            });
        }
        let results = search::grep(&root, &options, None).map_err(|error| error.to_string())?;
        let guard = workspace.root.lock();
        if self::root(guard.as_ref(), workspace_root.as_deref())? != root {
            return Err("The workspace changed during search.".into());
        }
        Ok(results)
    })
    .await
    .map_err(|error| format!("Search worker failed: {error}"))?
}

#[derive(Serialize)]
pub struct PathSearchResults {
    workspace_root: String,
    files: Vec<String>,
    truncated: bool,
}
#[tauri::command]
pub async fn fs_search_paths(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    options: SearchOptions,
    workspace_root: String,
) -> Result<PathSearchResults, String> {
    let workspace = Arc::clone(&workspace);
    tauri::async_runtime::spawn_blocking(move || {
        let root = {
            let guard = workspace.root.lock();
            root(guard.as_ref(), Some(&workspace_root))?
        };
        let (files, truncated) =
            search::search_paths(&root, &options).map_err(|error| error.to_string())?;
        let guard = workspace.root.lock();
        if self::root(guard.as_ref(), Some(&workspace_root))? != root {
            return Err("The workspace changed during path search.".into());
        }
        Ok(PathSearchResults {
            workspace_root: root.to_string_lossy().into_owned(),
            files,
            truncated,
        })
    })
    .await
    .map_err(|error| format!("Path-search worker failed: {error}"))?
}

fn validate_paths(root: &Path, options: &ReplaceOptions) -> Result<(), String> {
    if let Some(paths) = &options.paths {
        for path in paths {
            ensure_within_root(root, Path::new(path))?;
        }
    }
    Ok(())
}
#[tauri::command]
pub async fn workspace_replace_preview(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    workspace_root: String,
    options: ReplaceOptions,
) -> Result<WorkspaceReplacePreview, String> {
    let workspace = Arc::clone(&workspace);
    tauri::async_runtime::spawn_blocking(move || {
        let guard = workspace.root.lock();
        let root = root(guard.as_ref(), Some(&workspace_root))?;
        let _documents = crate::fs_commands::DOCUMENT_IO.lock();
        validate_paths(&root, &options)?;
        search::workspace_replace_preview(&root, &options).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Replacement preview worker failed: {error}"))?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplaceApply {
    workspace_root: String,
    proposal_id: String,
    options: ReplaceOptions,
    match_ids: Vec<String>,
}
#[derive(Serialize, Debug)]
pub struct WorkspaceReplaceReceipt {
    proposal_id: String,
    checkpoint_id: String,
    applied_paths: Vec<String>,
    replacements: usize,
}

fn apply(
    workspace: &WorkspaceState,
    checkpoints: &CheckpointStore,
    args: ReplaceApply,
) -> Result<WorkspaceReplaceReceipt, String> {
    apply_with_staging_hook(workspace, checkpoints, args, || {})
}

fn apply_with_staging_hook(
    workspace: &WorkspaceState,
    checkpoints: &CheckpointStore,
    args: ReplaceApply,
    before_validation: impl FnOnce(),
) -> Result<WorkspaceReplaceReceipt, String> {
    let guard = workspace.root.lock();
    let root = root(guard.as_ref(), Some(&args.workspace_root))?;
    let _documents = crate::fs_commands::DOCUMENT_IO.lock();
    validate_paths(&root, &args.options)?;
    let preview = search::workspace_replace_preview(&root, &args.options)
        .map_err(|error| error.to_string())?;
    if preview.proposal_id != args.proposal_id {
        return Err(
            "Search results or file content changed after preview. Preview again before replacing."
                .into(),
        );
    }
    let outputs = search::selected_replacements(&preview, &args.match_ids)
        .map_err(|error| error.to_string())?;
    let mut changes = Vec::with_capacity(outputs.len());
    let mut base_digests = std::collections::BTreeMap::new();
    let mut transaction = Transaction::new();
    let mut replacements = 0;
    let mut applied_paths = Vec::new();
    for (file, output, count) in outputs {
        let expected = preview
            .files
            .iter()
            .find(|item| item.file == file)
            .ok_or("Missing replacement file")?;
        let relative = Path::new(&file)
            .strip_prefix(&root)
            .map_err(|error| error.to_string())?
            .to_string_lossy()
            .into_owned();
        base_digests.insert(relative.clone(), expected.base_hash.as_str());
        changes.push(PlannedChange {
            path: relative,
            action: "modify".into(),
            source_path: None,
        });
        transaction.add_write(&file, output.into_bytes());
        applied_paths.push(file);
        replacements += count;
    }
    let checkpoint = checkpoints
        .capture_checked(
            &root,
            "workspace-replace",
            "Replace selected search matches",
            None,
            &changes,
            |state| {
                let digest = base_digests
                    .get(&state.path)
                    .ok_or_else(|| CheckpointError::PreimageChanged(state.path.clone()))?;
                state.require_preimage(digest, None)
            },
        )
        .map_err(|error| error.to_string())?;
    transaction
        .commit_checked(|| {
            before_validation();
            let error = |message: String| TransactionError {
                path: root.clone(),
                source: std::io::Error::other(message),
            };
            let current = search::workspace_replace_preview(&root, &args.options)
                .map_err(|cause| error(cause.to_string()))?;
            if current.proposal_id != preview.proposal_id {
                return Err(error(
                    "Search results changed while staging. Preview again.".into(),
                ));
            }
            Ok(())
        })
        .map_err(|error| error.to_string())?;
    Ok(WorkspaceReplaceReceipt {
        proposal_id: args.proposal_id,
        checkpoint_id: checkpoint.id,
        applied_paths,
        replacements,
    })
}
#[tauri::command]
pub async fn workspace_replace_apply(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    checkpoints: tauri::State<'_, Arc<CheckpointStore>>,
    args: ReplaceApply,
) -> Result<WorkspaceReplaceReceipt, String> {
    let workspace = Arc::clone(&workspace);
    let checkpoints = Arc::clone(&checkpoints);
    tauri::async_runtime::spawn_blocking(move || apply(&workspace, &checkpoints, args))
        .await
        .map_err(|error| format!("Replacement worker failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn options() -> ReplaceOptions {
        serde_json::from_value(
            serde_json::json!({"query":"old","replacement":"new","use_gitignore":false}),
        )
        .unwrap()
    }
    #[test]
    fn replacement_refuses_a_changed_result_set_after_staging() {
        let folder = tempfile::tempdir().unwrap();
        let state = tempfile::tempdir().unwrap();
        let selected = folder.path().join("a.ts");
        let added = folder.path().join("b.ts");
        std::fs::write(&selected, "old old\n").unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(folder.path().to_path_buf()));
        let checkpoints = CheckpointStore::new(state.path().join("checkpoints"));
        let preview = search::workspace_replace_preview(folder.path(), &options()).unwrap();
        let args = ReplaceApply {
            workspace_root: folder.path().to_string_lossy().into_owned(),
            proposal_id: preview.proposal_id,
            options: options(),
            match_ids: vec![preview.files[0].matches[0].id.clone()],
        };
        let refusal = apply_with_staging_hook(&workspace, &checkpoints, args, || {
            std::fs::write(&added, "a new old match\n").unwrap();
        })
        .unwrap_err();
        assert!(refusal.contains("Search results changed while staging"));
        assert_eq!(std::fs::read_to_string(&selected).unwrap(), "old old\n");
        assert_eq!(
            std::fs::read_to_string(&added).unwrap(),
            "a new old match\n"
        );
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 2);
    }

    #[test]
    fn replacement_is_selected_checkpointed_and_refuses_stale_files_or_workspace() {
        let folder = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let file = folder.path().join("a.ts");
        std::fs::write(&file, "old old\r\n").unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(folder.path().to_path_buf()));
        let checkpoints = CheckpointStore::new(other.path().join("checkpoints"));
        let preview = search::workspace_replace_preview(folder.path(), &options()).unwrap();
        let args = || ReplaceApply {
            workspace_root: folder.path().to_string_lossy().into_owned(),
            proposal_id: preview.proposal_id.clone(),
            options: options(),
            match_ids: vec![preview.files[0].matches[1].id.clone()],
        };
        std::fs::write(&file, "edited old\r\n").unwrap();
        assert!(apply(&workspace, &checkpoints, args())
            .unwrap_err()
            .contains("changed"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "edited old\r\n");
        workspace.set(Some(other.path().to_path_buf()));
        assert!(apply(&workspace, &checkpoints, args())
            .unwrap_err()
            .contains("workspace changed"));
        workspace.set(Some(folder.path().to_path_buf()));
        std::fs::write(&file, "old old\r\n").unwrap();
        let receipt = apply(&workspace, &checkpoints, args()).unwrap();
        assert_eq!(receipt.replacements, 1);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "old new\r\n");
        assert!(!receipt.checkpoint_id.is_empty());
        assert!(apply(&workspace, &checkpoints, args()).is_err());
        checkpoints.rollback(&receipt.checkpoint_id).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"old old\r\n");
    }
}
