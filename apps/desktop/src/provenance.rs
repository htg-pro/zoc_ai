//! Local, append-only code provenance — ui-rebuild UR7.
//!
//! Records live inside the active workspace at `.zoc/provenance.jsonl`. The
//! module has no HTTP client and exposes only filesystem-backed Tauri commands;
//! provenance is therefore inspectable by the renderer without becoming a
//! telemetry channel.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::workspace::WorkspaceState;

pub(crate) const LEDGER_RELATIVE_PATH: &str = ".zoc/provenance.jsonl";
const ABSENT_DIGEST: &str = "absent:0";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProvenanceFile {
    pub path: String,
    pub start_line: u64,
    pub end_line: u64,
    pub post_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProvenanceRecord {
    pub checkpoint_id: String,
    pub run_id: String,
    pub model_id: String,
    pub conversation_mode: String,
    pub prompt_hash: String,
    pub timestamp: String,
    pub transcript_uri: String,
    pub files: Vec<ProvenanceFile>,
    /// Computed again on every query. Stored as `false` so the append-only bytes
    /// remain an account of the apply rather than mutable current state.
    #[serde(default)]
    pub superseded: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProvenanceQuery {
    pub path: String,
    #[serde(default)]
    pub start_line: Option<u64>,
    #[serde(default)]
    pub end_line: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct ProvenanceExportArgs {
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ProvenanceReport {
    pub path: String,
    pub records: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CommitTrailer {
    pub trailer: String,
}

fn ledger_path(root: &Path) -> PathBuf {
    root.join(LEDGER_RELATIVE_PATH)
}

fn safe_relative(path: &str) -> bool {
    let candidate = Path::new(path);
    !path.is_empty()
        && candidate.is_relative()
        && candidate
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
}

fn digest_of(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("sha256:{:x}", hasher.finalize())
}

fn line_count(bytes: &[u8]) -> u64 {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|byte| **byte == b'\n').count() as u64;
    newlines + u64::from(bytes.last() != Some(&b'\n'))
}

fn parse_range_token(token: &str) -> Option<(u64, u64)> {
    let raw = token
        .strip_prefix('+')
        .or_else(|| token.strip_prefix('-'))?;
    let (start, count): (u64, u64) = match raw.split_once(',') {
        Some((start, count)) => (start.parse().ok()?, count.parse().ok()?),
        None => (raw.parse().ok()?, 1),
    };
    let end = if count == 0 {
        start
    } else {
        start.saturating_add(count - 1)
    };
    Some((start, end))
}

/// Inclusive ranges changed by one unified diff. Multiple hunks remain
/// multiple entries, so provenance does not claim untouched lines between two
/// distant edits.
pub fn changed_ranges(action: &str, unified_diff: &str, post_content: &[u8]) -> Vec<(u64, u64)> {
    let mut ranges = Vec::new();
    for line in unified_diff.lines().filter(|line| line.starts_with("@@")) {
        let Some(end) = line[2..].find("@@") else {
            continue;
        };
        let header = &line[2..2 + end];
        let tokens: Vec<&str> = header.split_whitespace().collect();
        let selected = if action == "delete" {
            tokens.iter().find(|token| token.starts_with('-'))
        } else {
            tokens.iter().find(|token| token.starts_with('+'))
        };
        if let Some(range) = selected.and_then(|token| parse_range_token(token)) {
            ranges.push(range);
        }
    }
    if ranges.is_empty() {
        let count = line_count(post_content);
        ranges.push(if count == 0 { (0, 0) } else { (1, count) });
    }
    ranges
}

fn parse_ledger(raw: &[u8]) -> Result<Vec<ProvenanceRecord>, String> {
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    if raw.last() != Some(&b'\n') {
        return Err("the provenance ledger ends with an incomplete record".into());
    }
    raw.split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .enumerate()
        .map(|(index, line)| {
            serde_json::from_slice(line)
                .map_err(|error| format!("provenance record {} is corrupt: {error}", index + 1))
        })
        .collect()
}

pub fn load(root: &Path) -> Result<Vec<ProvenanceRecord>, String> {
    match fs::read(ledger_path(root)) {
        Ok(raw) => parse_ledger(&raw),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("could not read the provenance ledger: {error}")),
    }
}

/// Return the exact ledger bytes after appending `record`.
///
/// `runtime_bridge` stages these bytes in the same filesystem transaction as
/// the code edits. A failed append therefore cannot follow a successful apply,
/// and a failed apply cannot leave a provenance claim behind.
pub fn bytes_with_appended(root: &Path, record: &ProvenanceRecord) -> Result<Vec<u8>, String> {
    for file in &record.files {
        if !safe_relative(&file.path) {
            return Err(format!("refusing unsafe provenance path {}", file.path));
        }
    }
    let mut raw = match fs::read(ledger_path(root)) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(format!("could not read the provenance ledger: {error}")),
    };
    // Refuse to append onto corrupt history rather than silently making the
    // last record impossible to distinguish from the new one.
    parse_ledger(&raw)?;
    serde_json::to_writer(&mut raw, record)
        .map_err(|error| format!("could not encode provenance: {error}"))?;
    raw.push(b'\n');
    Ok(raw)
}

fn ranges_overlap(file: &ProvenanceFile, query: &ProvenanceQuery) -> bool {
    let start = query.start_line.unwrap_or(0);
    let end = query.end_line.unwrap_or(u64::MAX);
    file.end_line >= start && file.start_line <= end
}

fn file_is_superseded(root: &Path, file: &ProvenanceFile) -> bool {
    let current = match fs::read(root.join(&file.path)) {
        Ok(bytes) => digest_of(&bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ABSENT_DIGEST.to_string(),
        Err(_) => return true,
    };
    current != file.post_digest
}

pub fn query(root: &Path, query: &ProvenanceQuery) -> Result<Vec<ProvenanceRecord>, String> {
    if !safe_relative(&query.path) {
        return Err("provenance queries require a workspace-relative path".into());
    }
    if matches!((query.start_line, query.end_line), (Some(start), Some(end)) if start > end) {
        return Err("the provenance line range is reversed".into());
    }
    let mut matches = Vec::new();
    for mut record in load(root)? {
        let files: Vec<ProvenanceFile> = record
            .files
            .iter()
            .filter(|file| file.path == query.path && ranges_overlap(file, query))
            .cloned()
            .collect();
        if files.is_empty() {
            continue;
        }
        record.superseded = files.iter().any(|file| file_is_superseded(root, file));
        record.files = files;
        matches.push(record);
    }
    matches.reverse();
    Ok(matches)
}

fn current_records(root: &Path, path: Option<&str>) -> Result<Vec<ProvenanceRecord>, String> {
    if let Some(path) = path {
        return query(
            root,
            &ProvenanceQuery {
                path: path.to_string(),
                start_line: None,
                end_line: None,
            },
        );
    }
    let mut records = load(root)?;
    for record in &mut records {
        record.superseded = record
            .files
            .iter()
            .any(|file| file_is_superseded(root, file));
    }
    records.reverse();
    Ok(records)
}

fn markdown_report(records: &[ProvenanceRecord], scope: Option<&str>) -> String {
    let mut report = String::from("# Zoc AI provenance report\n\n");
    report.push_str(&format!(
        "Scope: `{}`  \nRecords: {}\n\n",
        scope.unwrap_or("workspace"),
        records.len()
    ));
    for record in records {
        report.push_str(&format!(
            "## Run `{}`\n\n- Model: `{}`\n- Mode: `{}`\n- Applied: `{}`\n- Checkpoint: `{}`\n- Prompt hash: `{}`\n- Transcript: `{}`\n- Status: **{}**\n\n",
            record.run_id,
            record.model_id,
            record.conversation_mode,
            record.timestamp,
            record.checkpoint_id,
            record.prompt_hash,
            record.transcript_uri,
            if record.superseded { "superseded" } else { "current" }
        ));
        for file in &record.files {
            report.push_str(&format!(
                "- `{}` lines {}–{} (`{}`)\n",
                file.path, file.start_line, file.end_line, file.post_digest
            ));
        }
        report.push('\n');
    }
    report
}

#[tauri::command]
pub fn provenance_query(
    state: tauri::State<'_, Arc<WorkspaceState>>,
    query: ProvenanceQuery,
) -> Result<Vec<ProvenanceRecord>, String> {
    let root = state
        .get()
        .ok_or_else(|| "no workspace root is open".to_string())?;
    self::query(&root, &query)
}

#[tauri::command]
pub fn provenance_export(
    state: tauri::State<'_, Arc<WorkspaceState>>,
    args: ProvenanceExportArgs,
) -> Result<ProvenanceReport, String> {
    let root = state
        .get()
        .ok_or_else(|| "no workspace root is open".to_string())?;
    let records = current_records(&root, args.path.as_deref())?;
    let directory = root.join(".zoc");
    fs::create_dir_all(&directory)
        .map_err(|error| format!("could not create the report directory: {error}"))?;
    let timestamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
    let path = directory.join(format!("provenance-report-{timestamp}.md"));
    fs::write(&path, markdown_report(&records, args.path.as_deref()))
        .map_err(|error| format!("could not write the provenance report: {error}"))?;
    Ok(ProvenanceReport {
        path: path.to_string_lossy().into_owned(),
        records: records.len(),
    })
}

#[tauri::command]
pub fn provenance_commit_trailer(run_id: String) -> Result<CommitTrailer, String> {
    if run_id.is_empty()
        || run_id.len() > 128
        || !run_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.'))
    {
        return Err("the Run id is not valid for a commit trailer".into());
    }
    Ok(CommitTrailer {
        trailer: format!("Zoc-Run: {run_id}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn record(path: &str, digest: String) -> ProvenanceRecord {
        ProvenanceRecord {
            checkpoint_id: "ckpt_1".into(),
            run_id: "run_1".into(),
            model_id: "qwen-coder".into(),
            conversation_mode: "agent".into(),
            prompt_hash: "sha256:abc".into(),
            timestamp: "2026-08-13T10:00:00Z".into(),
            transcript_uri: "zoc://runs/run_1".into(),
            files: vec![ProvenanceFile {
                path: path.into(),
                start_line: 2,
                end_line: 4,
                post_digest: digest,
            }],
            superseded: false,
        }
    }

    #[test]
    fn hunk_ranges_remain_disjoint() {
        assert_eq!(
            changed_ranges(
                "modify",
                "@@ -2,2 +2,3 @@\n x\n@@ -20 +21,2 @@\n y\n",
                b"body\n",
            ),
            vec![(2, 4), (21, 22)]
        );
    }

    #[test]
    fn append_survives_reload_and_query_marks_external_edits_superseded() {
        let guard = tempdir().unwrap();
        let root = guard.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/lib.rs"), b"one\ntwo\nthree\n").unwrap();
        let digest = digest_of(&fs::read(root.join("src/lib.rs")).unwrap());
        let first = record("src/lib.rs", digest);
        let raw = bytes_with_appended(root, &first).unwrap();
        fs::create_dir_all(root.join(".zoc")).unwrap();
        fs::write(ledger_path(root), raw).unwrap();

        let found = query(
            root,
            &ProvenanceQuery {
                path: "src/lib.rs".into(),
                start_line: Some(3),
                end_line: Some(3),
            },
        )
        .unwrap();
        assert_eq!(found.len(), 1);
        assert!(!found[0].superseded);

        fs::write(root.join("src/lib.rs"), b"changed\n").unwrap();
        assert!(
            query(
                root,
                &ProvenanceQuery {
                    path: "src/lib.rs".into(),
                    start_line: None,
                    end_line: None,
                },
            )
            .unwrap()[0]
                .superseded
        );
    }

    #[test]
    fn records_contain_hashes_but_never_prompt_text() {
        let guard = tempdir().unwrap();
        let raw =
            bytes_with_appended(guard.path(), &record("src/lib.rs", "sha256:def".into())).unwrap();
        let text = String::from_utf8(raw).unwrap();
        assert!(text.contains("sha256:abc"));
        assert!(!text.contains("explain my proprietary code"));
        // This module has no network dependency or destination field: the only
        // locator is the app-local transcript URI.
        assert!(!text.contains("http://"));
        assert!(!text.contains("https://"));
    }

    #[test]
    fn trailer_is_offered_as_a_value_and_not_written() {
        assert_eq!(
            provenance_commit_trailer("run_42".into()).unwrap().trailer,
            "Zoc-Run: run_42"
        );
        assert!(provenance_commit_trailer("../run".into()).is_err());
    }

    /// The ledger module cannot send a record anywhere — ui-rebuild UR7.8, task 9.7.
    ///
    /// `records_contain_hashes_but_never_prompt_text` above asserts that the *bytes* name no
    /// destination. This asserts the complementary half: the code has no transport to a
    /// destination it did not have to write down. Between them the renderer-side guard in
    /// `features/chat/__tests__/provenance-egress.test.tsx` covers the third path — a record
    /// handed to the upload channel by a caller outside this module.
    ///
    /// Scanning the source is the only way to make this claim here. A record leaving Rust
    /// leaves through a socket this module opened, and no unit test can observe the absence
    /// of a socket that a future edit has not yet opened.
    #[test]
    fn the_ledger_module_cannot_send_anything() {
        let source = include_str!("provenance.rs");
        // Split, because each needle would otherwise match this very list and the guard
        // would fail against itself the moment it was written.
        let forbidden = [
            concat!("req", "west"),
            concat!("Tcp", "Stream"),
            concat!("Udp", "Socket"),
            concat!("hyper", "::"),
            concat!("telemetry", "_log"),
            concat!("telemetry", "_event"),
        ];
        for needle in forbidden {
            assert!(
                !source.contains(needle),
                "provenance.rs must not reach {needle}: a record has no destination outside \
                 the workspace"
            );
        }
        // The haystack is the file it claims to be. Without this the assertions above pass
        // just as well against an empty string or a renamed module.
        assert!(source.contains("LEDGER_RELATIVE_PATH"));
        assert!(source.contains(concat!("std", "::fs")));
    }
}
