//! Ripgrep-style text search. Honours `.gitignore`/`.ignore` via the
//! `ignore` crate; matches lines with a regex; emits structured JSON.

use anyhow::Result;
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

#[derive(Serialize, Debug)]
pub struct Match {
    pub file: String,
    pub line: usize,
    pub text: String,
}

pub fn search<P: AsRef<Path>>(
    root: P,
    pattern: &str,
    case_insensitive: bool,
    max_results: Option<usize>,
) -> Result<Vec<Match>> {
    let re = RegexBuilder::new(pattern)
        .case_insensitive(case_insensitive)
        .build()?;
    let mut matches = Vec::new();
    'outer: for entry in WalkBuilder::new(root).hidden(false).build().flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        // Skip files that are obviously binary or too large to be useful.
        if let Ok(meta) = entry.metadata() {
            if meta.len() > 2 * 1024 * 1024 {
                continue;
            }
        }
        let Ok(text) = fs::read_to_string(path) else {
            continue;
        };
        for (idx, line) in text.lines().enumerate() {
            if re.is_match(line) {
                matches.push(Match {
                    file: path.display().to_string(),
                    line: idx + 1,
                    text: line.to_string(),
                });
                if let Some(m) = max_results {
                    if matches.len() >= m {
                        break 'outer;
                    }
                }
            }
        }
    }
    Ok(matches)
}

// ── Rich workspace search & replace (develop.md Phase 3) ──────────────────
//
// Adds regex/case/whole-word toggles, include/exclude globs, a `.gitignore`
// toggle, per-line/column match spans grouped by file, and a preview→apply
// replace flow. Used by the desktop `fs_search` / `fs_replace_*` commands.

const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 1000;
// Always skip these heavy dirs even when .gitignore is disabled, so a search
// never crawls into dependency/build output.
const ALWAYS_EXCLUDE: &[&str] = &[
    "!**/node_modules/**",
    "!**/.git/**",
    "!**/target/**",
    "!**/dist/**",
    "!**/.venv/**",
    "!**/__pycache__/**",
    "!**/.next/**",
    "!**/.*.zoc_tmp_*",
];

fn open_search_file(path: &Path, limit: u64) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err(std::io::Error::other(
            "search file exceeds regular-file limits",
        ));
    }
    Ok(file)
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SearchOptions {
    pub query: String,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub includes: Vec<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default = "default_true")]
    pub use_gitignore: bool,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
}

fn default_true() -> bool {
    true
}
fn default_max_results() -> usize {
    5000
}

#[derive(Serialize, Debug, Clone)]
pub struct LineMatch {
    pub line: usize,
    pub column: usize,
    pub end_column: usize,
    pub start: usize,
    pub end: usize,
    pub text: String,
}

#[derive(Serialize, Debug, Clone)]
pub struct FileMatches {
    pub file: String,
    pub matches: Vec<LineMatch>,
}

#[derive(Serialize, Debug, Clone)]
pub struct SearchResults {
    pub files: Vec<FileMatches>,
    pub total: usize,
    pub truncated: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ReplaceOptions {
    #[serde(flatten)]
    pub search: SearchOptions,
    pub replacement: String,
    /// Optional subset of files (absolute paths) to limit the replace to.
    #[serde(default)]
    pub paths: Option<Vec<String>>,
}

#[derive(Serialize, Debug, Clone)]
pub struct LinePreview {
    pub line: usize,
    pub before: String,
    pub after: String,
}

#[derive(Serialize, Debug, Clone)]
pub struct FileReplace {
    pub file: String,
    pub replacements: usize,
    pub previews: Vec<LinePreview>,
}

#[derive(Serialize, Debug, Clone)]
pub struct ReplacedFile {
    pub file: String,
    pub replacements: usize,
    /// Pre-replace content, so the caller can offer an undo.
    pub original: String,
}

#[derive(Serialize, Debug, Clone)]
pub struct ReplaceSummary {
    pub files: Vec<ReplacedFile>,
    pub total_replacements: usize,
}

fn build_regex(opts: &SearchOptions) -> Result<Regex> {
    anyhow::ensure!(
        opts.query.len() <= 4096,
        "Search queries are limited to 4096 bytes"
    );
    let mut pat = if opts.is_regex {
        opts.query.clone()
    } else {
        regex::escape(&opts.query)
    };
    if opts.whole_word {
        pat = format!(r"\b(?:{pat})\b");
    }
    Ok(RegexBuilder::new(&pat)
        .case_insensitive(!opts.case_sensitive)
        .build()?)
}

fn build_walk(root: &Path, opts: &SearchOptions) -> Result<ignore::Walk> {
    anyhow::ensure!(
        opts.includes.len() + opts.excludes.len() <= 64
            && opts
                .includes
                .iter()
                .chain(&opts.excludes)
                .all(|glob| glob.len() <= 1024),
        "Use at most 64 path constraints, each limited to 1024 bytes"
    );
    let mut ob = OverrideBuilder::new(root);
    for inc in opts.includes.iter().filter(|g| !g.trim().is_empty()) {
        ob.add(inc)?;
    }
    for exc in opts.excludes.iter().filter(|g| !g.trim().is_empty()) {
        ob.add(&format!("!{exc}"))?;
    }
    for g in ALWAYS_EXCLUDE {
        ob.add(g)?;
    }
    let overrides = ob.build()?;
    let mut wb = WalkBuilder::new(root);
    wb.hidden(false)
        .overrides(overrides)
        .git_ignore(opts.use_gitignore)
        .git_global(opts.use_gitignore)
        .git_exclude(opts.use_gitignore)
        .ignore(opts.use_gitignore)
        .parents(opts.use_gitignore);
    Ok(wb.build())
}

fn clip(line: &str) -> String {
    if line.chars().count() > MAX_LINE_CHARS {
        line.chars().take(MAX_LINE_CHARS).collect()
    } else {
        line.to_string()
    }
}

/// Search every text file under `root`, grouped by file. `paths`, when set,
/// limits results to that subset (used so replace previews/applies operate on
/// the same files the user selected).
pub fn grep(root: &Path, opts: &SearchOptions, paths: Option<&[String]>) -> Result<SearchResults> {
    use std::io::Read;
    let re = build_regex(opts)?;
    let mut files: Vec<FileMatches> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;

    'outer: for entry in build_walk(root, opts)?.flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let path_s = path.display().to_string();
        if let Some(allow) = paths {
            if !allow.iter().any(|p| p == &path_s) {
                continue;
            }
        }
        let Ok(file) = open_search_file(path, MAX_FILE_BYTES) else {
            continue;
        };
        let mut text = String::new();
        if file
            .take(MAX_FILE_BYTES + 1)
            .read_to_string(&mut text)
            .is_err()
            || text.len() as u64 > MAX_FILE_BYTES
        {
            continue;
        }
        let mut file_matches: Vec<LineMatch> = Vec::new();
        for (idx, line) in text.lines().enumerate() {
            for m in re.find_iter(line) {
                let column = line[..m.start()].encode_utf16().count();
                file_matches.push(LineMatch {
                    line: idx + 1,
                    column: column + 1,
                    end_column: line[..m.end()].encode_utf16().count() + 1,
                    start: m.start(),
                    end: m.end(),
                    text: clip(line),
                });
                total += 1;
                if total >= opts.max_results.clamp(1, 5000) {
                    truncated = true;
                    if !file_matches.is_empty() {
                        files.push(FileMatches {
                            file: path_s.clone(),
                            matches: file_matches,
                        });
                    }
                    break 'outer;
                }
            }
        }
        if !file_matches.is_empty() {
            files.push(FileMatches {
                file: path_s,
                matches: file_matches,
            });
        }
    }
    Ok(SearchResults {
        files,
        total,
        truncated,
    })
}

/// Apply `re`/`replacement` line-by-line, preserving the original line
/// structure (including `\r\n` and a trailing newline). Returns the new
/// content, the replacement count, and the changed-line previews.
fn replace_in_text(re: &Regex, replacement: &str, text: &str) -> (String, usize, Vec<LinePreview>) {
    let mut count = 0usize;
    let mut previews = Vec::new();
    let parts: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(parts.len());
    for (idx, part) in parts.iter().enumerate() {
        let n = re.find_iter(part).count();
        if n == 0 {
            out.push((*part).to_string());
            continue;
        }
        count += n;
        let after = re.replace_all(part, replacement).into_owned();
        previews.push(LinePreview {
            line: idx + 1,
            before: clip(part),
            after: clip(&after),
        });
        out.push(after);
    }
    (out.join("\n"), count, previews)
}

pub fn replace_preview(root: &Path, opts: &ReplaceOptions) -> Result<Vec<FileReplace>> {
    let re = build_regex(&opts.search)?;
    let found = grep(root, &opts.search, opts.paths.as_deref())?;
    let mut out = Vec::new();
    for fm in found.files {
        let Ok(text) = fs::read_to_string(&fm.file) else {
            continue;
        };
        let (_, count, previews) = replace_in_text(&re, &opts.replacement, &text);
        if count > 0 {
            out.push(FileReplace {
                file: fm.file,
                replacements: count,
                previews,
            });
        }
    }
    Ok(out)
}

#[cfg(test)]
pub fn replace_apply(root: &Path, opts: &ReplaceOptions) -> Result<ReplaceSummary> {
    let re = build_regex(&opts.search)?;
    let found = grep(root, &opts.search, opts.paths.as_deref())?;
    let mut files = Vec::new();
    let mut total = 0usize;
    for fm in found.files {
        let Ok(original) = fs::read_to_string(&fm.file) else {
            continue;
        };
        let (new_content, count, _) = replace_in_text(&re, &opts.replacement, &original);
        if count == 0 || new_content == original {
            continue;
        }
        fs::write(&fm.file, &new_content)?;
        total += count;
        files.push(ReplacedFile {
            file: fm.file,
            replacements: count,
            original,
        });
    }
    Ok(ReplaceSummary {
        files,
        total_replacements: total,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn finds_matches() {
        let td = tempdir().unwrap();
        fs::write(td.path().join("a.txt"), "hello\nworld\n").unwrap();
        let m = search(td.path(), "world", false, None).unwrap();
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].line, 2);
    }

    #[test]
    fn respects_case_insensitive() {
        let td = tempdir().unwrap();
        fs::write(td.path().join("a.txt"), "Hello\n").unwrap();
        let m = search(td.path(), "hello", true, None).unwrap();
        assert_eq!(m.len(), 1);
    }

    fn opts(query: &str) -> SearchOptions {
        SearchOptions {
            query: query.into(),
            is_regex: false,
            case_sensitive: false,
            whole_word: false,
            includes: vec![],
            excludes: vec![],
            use_gitignore: false,
            max_results: 5000,
        }
    }

    #[test]
    fn grep_groups_by_file_with_columns() {
        let td = tempdir().unwrap();
        fs::write(
            td.path().join("a.ts"),
            "let foo = 1;\nlet bar = foo + foo;\n",
        )
        .unwrap();
        let res = grep(td.path(), &opts("foo"), None).unwrap();
        assert_eq!(res.files.len(), 1);
        assert_eq!(res.total, 3);
        let first = &res.files[0].matches[0];
        assert_eq!(first.line, 1);
        assert_eq!(first.column, 5); // 1-based column of "foo"
    }

    #[test]
    fn whole_word_and_case_sensitivity() {
        let td = tempdir().unwrap();
        fs::write(td.path().join("a.ts"), "foo foobar Foo\n").unwrap();
        let mut o = opts("foo");
        o.whole_word = true;
        // case-insensitive whole-word → "foo" and "Foo" but not "foobar"
        assert_eq!(grep(td.path(), &o, None).unwrap().total, 2);
        o.case_sensitive = true;
        assert_eq!(grep(td.path(), &o, None).unwrap().total, 1);
    }

    #[test]
    fn include_exclude_globs() {
        let td = tempdir().unwrap();
        fs::write(td.path().join("a.ts"), "needle\n").unwrap();
        fs::write(td.path().join("b.md"), "needle\n").unwrap();
        let mut o = opts("needle");
        o.includes = vec!["*.ts".into()];
        let res = grep(td.path(), &o, None).unwrap();
        assert_eq!(res.files.len(), 1);
        assert!(res.files[0].file.ends_with("a.ts"));
    }

    #[test]
    fn regex_matches_and_truncation() {
        let td = tempdir().unwrap();
        fs::write(td.path().join("a.ts"), "a1\na2\na3\n").unwrap();
        let mut o = opts(r"a\d");
        o.is_regex = true;
        o.max_results = 2;
        let res = grep(td.path(), &o, None).unwrap();
        assert_eq!(res.total, 2);
        assert!(res.truncated);
    }

    #[test]
    fn replace_preview_and_apply_roundtrip() {
        let td = tempdir().unwrap();
        let f = td.path().join("a.ts");
        fs::write(&f, "let foo = foo;\nbar\n").unwrap();
        let ropts = ReplaceOptions {
            search: opts("foo"),
            replacement: "baz".into(),
            paths: None,
        };
        let preview = replace_preview(td.path(), &ropts).unwrap();
        assert_eq!(preview.len(), 1);
        assert_eq!(preview[0].replacements, 2);
        assert_eq!(preview[0].previews[0].after, "let baz = baz;");
        // File is untouched by preview.
        assert_eq!(fs::read_to_string(&f).unwrap(), "let foo = foo;\nbar\n");

        let summary = replace_apply(td.path(), &ropts).unwrap();
        assert_eq!(summary.total_replacements, 2);
        assert_eq!(fs::read_to_string(&f).unwrap(), "let baz = baz;\nbar\n");
        // The original is returned for undo and round-trips exactly.
        assert_eq!(summary.files[0].original, "let foo = foo;\nbar\n");
    }

    #[test]
    fn regex_capture_group_replacement() {
        let td = tempdir().unwrap();
        let f = td.path().join("a.ts");
        fs::write(&f, "color: red;\n").unwrap();
        let mut s = opts(r"color: (\w+)");
        s.is_regex = true;
        let ropts = ReplaceOptions {
            search: s,
            replacement: "colour: $1".into(),
            paths: None,
        };
        replace_apply(td.path(), &ropts).unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "colour: red;\n");
    }
}

/// Path lookup uses the same ignore-aware walker and never reads file contents.
pub fn search_paths(root: &Path, opts: &SearchOptions) -> Result<(Vec<String>, bool)> {
    anyhow::ensure!(
        opts.query.len() <= 4096,
        "Search queries are limited to 4096 bytes"
    );
    let needle = opts.query.to_lowercase();
    let mut paths = Vec::new();
    let limit = opts.max_results.clamp(1, 5000);
    let mut truncated = false;
    for entry in build_walk(root, opts)?.flatten() {
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let relative = entry.path().strip_prefix(root)?.to_string_lossy();
        if !relative.to_lowercase().contains(&needle) {
            continue;
        }
        if paths.len() == limit {
            truncated = true;
            break;
        }
        paths.push(entry.path().to_string_lossy().into_owned());
    }
    paths.sort();
    Ok((paths, truncated))
}

#[derive(Debug, Clone, Serialize)]
pub struct ReplacementMatch {
    pub id: String,
    pub line: usize,
    pub column: usize,
    pub start: usize,
    pub end: usize,
    pub before: String,
    pub after: String,
}
#[derive(Debug, Clone, Serialize)]
pub struct ReplacementFile {
    pub file: String,
    pub base_hash: String,
    pub matches: Vec<ReplacementMatch>,
    #[serde(skip)]
    original: String,
}
#[derive(Debug, Serialize)]
pub struct WorkspaceReplacePreview {
    pub workspace_root: String,
    pub proposal_id: String,
    pub files: Vec<ReplacementFile>,
    pub total: usize,
}

pub fn content_hash(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("sha256:{:x}", Sha256::digest(bytes))
}

/// Refuse symlinked ancestors, large files and changes during read. Writes use these same snapshots.
pub fn replacement_snapshot(root: &Path, file: &Path) -> Result<String> {
    use anyhow::ensure;
    use std::io::Read;
    let relative = file.strip_prefix(root)?;
    ensure!(
        !relative.as_os_str().is_empty(),
        "Expected a workspace file"
    );
    let mut path = root.to_path_buf();
    for component in relative.components() {
        ensure!(
            matches!(component, std::path::Component::Normal(_)),
            "Unsafe search path"
        );
        path.push(component);
        ensure!(
            !fs::symlink_metadata(&path)?.file_type().is_symlink(),
            "Symlink replacement is unavailable"
        );
    }
    let before = fs::symlink_metadata(&path)?;
    ensure!(
        before.is_file() && before.len() <= MAX_FILE_BYTES,
        "Replacement supports regular UTF-8 files up to 4 MB"
    );
    #[cfg(target_os = "linux")]
    let opened = crate::transaction::open_for_snapshot(&path)?;
    #[cfg(not(target_os = "linux"))]
    let opened = open_search_file(&path, MAX_FILE_BYTES)?;
    let metadata = opened.metadata()?;
    ensure!(
        metadata.is_file() && metadata.len() <= MAX_FILE_BYTES,
        "Replacement supports regular UTF-8 files up to 4 MB"
    );
    let mut bytes = Vec::new();
    (&opened).take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?;
    let after = opened.metadata()?;
    let current = fs::symlink_metadata(&path)?;
    fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
        let stable = a.len() == b.len() && a.modified().ok() == b.modified().ok();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            stable
                && a.dev() == b.dev()
                && a.ino() == b.ino()
                && a.ctime() == b.ctime()
                && a.ctime_nsec() == b.ctime_nsec()
                && a.mode() == b.mode()
        }
        #[cfg(not(unix))]
        {
            stable
        }
    }
    ensure!(
        bytes.len() as u64 <= MAX_FILE_BYTES
            && same(&before, &metadata)
            && same(&metadata, &after)
            && same(&after, &current)
            && !current.file_type().is_symlink(),
        "A replacement file changed while reading. Preview again."
    );
    ensure!(
        fs::canonicalize(&path)? == path,
        "A replacement path changed. Preview again."
    );
    Ok(String::from_utf8(bytes)?)
}

/// Identity includes the complete constrained result set, options, base bytes and exact replacements.
/// Apply recomputes it and refuses any change, including an additional matching source file.
pub fn workspace_replace_preview(
    root: &Path,
    opts: &ReplaceOptions,
) -> Result<WorkspaceReplacePreview> {
    use anyhow::ensure;
    ensure!(
        !opts.search.query.trim().is_empty(),
        "Enter a replacement query"
    );
    ensure!(
        opts.replacement.len() <= 65536,
        "Replacement text exceeds 64 KB"
    );
    let re = build_regex(&opts.search)?;
    let mut search = opts.search.clone();
    search.max_results = search.max_results.clamp(1, 5000);
    let found = grep(root, &search, opts.paths.as_deref())?;
    ensure!(
        !found.truncated,
        "Narrow the search before replacing; results are truncated"
    );
    let mut files = Vec::new();
    let mut total = 0;
    let mut preview_bytes = 0;
    for item in found.files {
        let original = replacement_snapshot(root, Path::new(&item.file))?;
        let base_hash = content_hash(original.as_bytes());
        let mut offset = 0;
        let mut matches = Vec::new();
        for (index, part) in original.split_inclusive('\n').enumerate() {
            let line = part.strip_suffix('\n').unwrap_or(part);
            let line = line.strip_suffix('\r').unwrap_or(line);
            for captures in re.captures_iter(line) {
                let matched = captures.get(0).expect("Regex always has group zero");
                let before = matched.as_str().to_string();
                let mut after = String::new();
                if opts.search.is_regex {
                    captures.expand(&opts.replacement, &mut after);
                } else {
                    after.push_str(&opts.replacement);
                }
                if before == after {
                    continue;
                }
                preview_bytes += before.len() + after.len();
                ensure!(
                    preview_bytes <= 8 * 1024 * 1024,
                    "Replacement preview exceeds 8 MB. Narrow the query."
                );
                let start = offset + matched.start();
                let end = offset + matched.end();
                let id = content_hash(&serde_json::to_vec(&(
                    &item.file, &base_hash, start, end, &before, &after,
                ))?);
                matches.push(ReplacementMatch {
                    id,
                    line: index + 1,
                    column: line[..matched.start()].chars().count() + 1,
                    start,
                    end,
                    before,
                    after,
                });
                total += 1;
                ensure!(total <= search.max_results, "The file changed during search or the replacement result is too large. Preview again.");
            }
            offset += part.len();
        }
        if !matches.is_empty() {
            files.push(ReplacementFile {
                file: item.file,
                base_hash,
                matches,
                original,
            });
        }
    }
    files.sort_by(|left, right| left.file.cmp(&right.file));
    let workspace_root = root.to_string_lossy().into_owned();
    let proposal_id = content_hash(&serde_json::to_vec(&(&workspace_root, opts, &files))?);
    Ok(WorkspaceReplacePreview {
        workspace_root,
        proposal_id,
        files,
        total,
    })
}

/// Produce only the selected edits from this immutable preview. No re-search occurs after validation.
pub fn selected_replacements(
    preview: &WorkspaceReplacePreview,
    ids: &[String],
) -> Result<Vec<(String, String, usize)>> {
    use anyhow::ensure;
    use std::collections::BTreeSet;
    let selected: BTreeSet<_> = ids.iter().collect();
    ensure!(
        !selected.is_empty() && selected.len() == ids.len(),
        "Select unique matches from the preview"
    );
    ensure!(
        selected.iter().all(|id| preview
            .files
            .iter()
            .any(|file| file.matches.iter().any(|matched| &matched.id == *id))),
        "A selected match does not belong to this proposal"
    );
    let mut outputs = Vec::new();
    for file in &preview.files {
        let accepted: Vec<_> = file
            .matches
            .iter()
            .filter(|matched| selected.contains(&matched.id))
            .collect();
        if accepted.is_empty() {
            continue;
        }
        let mut output = file.original.clone();
        for matched in accepted.iter().rev() {
            output.replace_range(matched.start..matched.end, &matched.after);
        }
        ensure!(
            output.len() as u64 <= MAX_FILE_BYTES,
            "Replacement output exceeds the 4 MB editor limit"
        );
        outputs.push((file.file.clone(), output, accepted.len()));
    }
    Ok(outputs)
}

#[cfg(test)]
mod guarded_tests {
    use super::*;
    fn options(query: &str, replacement: &str) -> ReplaceOptions {
        serde_json::from_value(
            serde_json::json!({"query":query,"replacement":replacement,"use_gitignore":false}),
        )
        .unwrap()
    }
    #[test]
    fn filename_search_finds_unrelated_and_binary_content_and_honors_constraints() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("needle.ts"), "unrelated").unwrap();
        fs::write(folder.path().join("needle.png"), [0, 255]).unwrap();
        fs::write(folder.path().join("other.ts"), "needle").unwrap();
        let mut options = options("needle", "").search;
        let (paths, _) = search_paths(folder.path(), &options).unwrap();
        assert_eq!(paths.len(), 2);
        assert!(paths.iter().all(|path| path.contains("needle.")));
        options.includes = vec!["*.ts".into()];
        assert_eq!(search_paths(folder.path(), &options).unwrap().0.len(), 1);
    }
    #[test]
    fn selected_unicode_matches_preserve_original_line_endings_and_literal_dollars() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("a.ts"), "😀 old old\r\nold\n").unwrap();
        let preview = workspace_replace_preview(folder.path(), &options("old", "$1")).unwrap();
        let matched = &preview.files[0].matches[1];
        let outputs = selected_replacements(&preview, std::slice::from_ref(&matched.id)).unwrap();
        assert_eq!(outputs[0].1, "😀 old $1\r\nold\n");
        assert_eq!(matched.column, 7);
        assert!(selected_replacements(&preview, &["invented".into()]).is_err());
        assert!(
            selected_replacements(&preview, &[matched.id.clone(), matched.id.clone()]).is_err()
        );
    }
    #[test]
    fn regex_capture_expansion_and_zero_width_edits_are_exact() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("a.txt"), "old12\r\n").unwrap();
        let mut options = options("old([0-9]+)", "new$1");
        options.search.is_regex = true;
        let preview = workspace_replace_preview(folder.path(), &options).unwrap();
        let id = preview.files[0].matches[0].id.clone();
        assert_eq!(
            selected_replacements(&preview, &[id]).unwrap()[0].1,
            "new12\r\n"
        );
        options.search.query = "^".into();
        options.replacement = "prefix:".into();
        let preview = workspace_replace_preview(folder.path(), &options).unwrap();
        let id = preview.files[0].matches[0].id.clone();
        assert_eq!(
            selected_replacements(&preview, &[id]).unwrap()[0].1,
            "prefix:old12\r\n"
        );
    }
    #[test]
    fn proposal_identity_changes_with_content_constraints_or_new_matching_files() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("a.ts"), "old").unwrap();
        let options = options("old", "new");
        let first = workspace_replace_preview(folder.path(), &options)
            .unwrap()
            .proposal_id;
        fs::write(folder.path().join("b.ts"), "old").unwrap();
        let second = workspace_replace_preview(folder.path(), &options)
            .unwrap()
            .proposal_id;
        assert_ne!(first, second);
        fs::remove_file(folder.path().join("b.ts")).unwrap();
        assert_eq!(
            first,
            workspace_replace_preview(folder.path(), &options)
                .unwrap()
                .proposal_id
        );
        fs::write(folder.path().join("a.ts"), "old!").unwrap();
        assert_ne!(
            first,
            workspace_replace_preview(folder.path(), &options)
                .unwrap()
                .proposal_id
        );
    }
    #[test]
    fn truncated_results_cannot_be_applied_and_navigation_keeps_full_utf16_columns() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("a.txt"), "old old").unwrap();
        let mut options = options("old", "new");
        options.search.max_results = 1;
        assert!(workspace_replace_preview(folder.path(), &options)
            .unwrap_err()
            .to_string()
            .contains("truncated"));
        fs::write(
            folder.path().join("a.txt"),
            format!("{}old", "😀".repeat(1100)),
        )
        .unwrap();
        let matched = &grep(folder.path(), &options.search, None).unwrap().files[0].matches[0];
        assert_eq!(matched.column, 2201);
        assert_eq!(matched.end_column, 2204);
        assert_eq!(matched.start, 4400);
    }
    #[cfg(unix)]
    #[test]
    fn symlink_and_escape_snapshots_are_refused() {
        let folder = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret"), "old").unwrap();
        std::os::unix::fs::symlink(outside.path(), folder.path().join("linked")).unwrap();
        assert!(replacement_snapshot(folder.path(), &folder.path().join("linked/secret")).is_err());
        assert!(replacement_snapshot(folder.path(), &outside.path().join("secret")).is_err());
    }
}
