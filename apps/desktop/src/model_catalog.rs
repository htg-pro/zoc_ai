//! Model_Catalog — Hugging Face GGUF search and file listing (R1, R2).
//!
//! Additive by construction (R7): nothing here touches `LlamaState`,
//! `next_state`, `ServerArgs`, or any existing command signature. A model this
//! module eventually registers is indistinguishable at load time from one the
//! user browsed to by hand, because both end up as a `LocalModel.path`.
//!
//! The commands are thin shells over pure functions — the same split
//! `hardware_fit.rs` makes, and for the same reason: the interesting logic here
//! is *mapping* (a Hub JSON payload to our wire types, a filename to a
//! quantization and a shard position), and mapping is testable without a
//! socket. Every `#[tauri::command]` below does exactly two things the pure
//! seams cannot: build a URL and await a response.
//!
//! **Why Rust owns the HTTP and not the webview** (design §2): keeping the
//! network in this process means `tauri.conf.json`'s CSP never has to open
//! `connect-src` to `huggingface.co`, and it leaves exactly one place that
//! answers "does this app talk to the internet" — which is what R8 asks for.
//! There is deliberately no proxy-any-URL command (R8.3): every request is
//! built from [`HF_API_BASE`] plus a validated repo id.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::AsyncWriteExt;
use tokio::sync::Semaphore;

use crate::hardware_fit::{best_of, classify_fit, FitInputs, FitState};
use crate::net_guard::NetGuard;

/// The only host this module ever contacts (R8.3). Requests are built by
/// joining onto this base, never from a caller-supplied URL.
const HF_API_BASE: &str = "https://huggingface.co/api/models";

/// Where file *bytes* come from, as opposed to metadata (design §6). Separate
/// const because it is a different path root on the same host, and because the
/// redirect policy in [`download_client`] pins what it may redirect to.
const HF_DOWNLOAD_BASE: &str = "https://huggingface.co/";

/// Hosts a download redirect may land on (R8.3, task 7.5).
///
/// `resolve/main` is a 302 to the LFS/Xet CDN, so following redirects is not
/// optional — but following them *anywhere* would hand a compromised or
/// misconfigured Hub response the generic-fetch capability R8.3 exists to deny.
/// Suffix-matched on a leading dot so `cdn-lfs-us-1.hf.co` passes and
/// `hf.co.evil.example` does not.
const ALLOWED_DOWNLOAD_HOSTS: &[&str] = &["huggingface.co", "hf.co", "xethub.hf.co"];

/// Sent on every request. HF's integration docs ask for it, and it is what lets
/// them tell our traffic from a scraper. `concat!` keeps it a compile-time
/// `&'static str`, mirroring `crates/hotpath`'s `VERSION` const; the value comes
/// from the root `VERSION` file via `[workspace.package]`, so it needs no
/// plumbing of its own.
const USER_AGENT: &str = concat!("zoc-ai-desktop/", env!("CARGO_PKG_VERSION"));

/// One timeout for the whole request, unlike `llama_server.rs`'s per-probe
/// budget: there is no retry loop here to keep responsive, so the timeout *is*
/// the deadline. Generous because a cold Hub search behind a slow link is not
/// an error.
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);

/// Upper bound on `limit`, so a renderer bug cannot ask the Hub for 10,000 rows.
const MAX_LIMIT: u32 = 100;

// ── Wire types ────────────────────────────────────────────────────────────
//
// These mirror `packages/shared-types/python/shared_schema/model_catalog.py`
// field for field. That file is the source of truth and its models are
// `extra="forbid"`, so a field added on one side and not the other is a
// schema-drift failure rather than a silently-dropped value.

/// One repo returned by the Hub model search (R1).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct CatalogSearchResult {
    pub repo_id: String,
    pub author: String,
    pub downloads: u64,
    pub likes: u64,
    pub last_modified: String,
    /// R1.5 — `true` for any auth-required repo. The frontend disables the
    /// download action rather than starting a fetch that 401s partway through.
    pub gated: bool,
}

/// One downloadable `.gguf` unit in a repo (R2).
///
/// "Unit", not "file": a multi-part GGUF is collapsed into a single row whose
/// `filename` is shard 1 and whose `size_bytes` is the whole set (R2.3), because
/// a user choosing a quantization is choosing a download, not a file.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct CatalogFile {
    pub repo_id: String,
    pub filename: String,
    /// Parsed suffix, e.g. `Q4_K_M`. `None` when the filename carries no
    /// recognizable quantization — a guess here would mislabel a row.
    pub quant: Option<String>,
    pub size_bytes: u64,
    /// 1-based. `Some(1)` on a collapsed shard set, `None` for a single file.
    pub shard_index: Option<u32>,
    pub shard_count: Option<u32>,
    /// R2.4 — a size-based estimate, not a real load. `None` when the machine
    /// could not be probed at all (R2.5): omitting the badge is honest, and
    /// `classify_fit`'s own "assume tight" default would not be, because it
    /// exists for a machine we measured and could not fit, not an unmeasured one.
    pub fit: Option<FitState>,
}

// ── Errors ────────────────────────────────────────────────────────────────

/// Typed catalog failure (R1.4).
///
/// Tagged the same way `GitError` is, for the same reason: the frontend has to
/// tell a retryable failure from a permanent one, and `gated` must never render
/// a "Retry" button. A bare string would force the renderer to pattern-match on
/// prose.
///
/// Note this narrows design §5, which sketched every command as
/// `Result<_, String>` before §9 called for a typed error — §9 is the one that
/// carries a requirement behind it.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CatalogError {
    /// The request never completed: DNS, TLS, timeout, connection reset.
    /// Retryable, and the only variant whose cause is usually local.
    Network { detail: String },
    /// HTTP 429. Retryable, but not immediately.
    RateLimited { retry_after_secs: Option<u64> },
    /// HTTP 404 — no such repo, or it is private to someone else.
    NotFound { repo_id: String },
    /// HTTP 401/403. Not retryable without an auth token, which v1 does not
    /// have (see Non-Goals), so the frontend must not offer a retry.
    Gated { repo_id: String },
    /// Any other non-success status, or a body that did not parse.
    Unexpected { detail: String },
    /// R8.2 / task 7.3 — `catalogEnabled` is off. The renderer hides the tab,
    /// and this is the server-side half of the same switch: a stale frontend
    /// build cannot bypass a setting it never painted. The frontend must not
    /// offer a retry for this any more than for `gated`.
    Disabled,
    /// ui-rebuild UR8: the central Desktop_Core policy refused remote egress.
    Offline,
}

// ── Network toggle (R8.2, task 7.3) ───────────────────────────────────────

/// Is the catalog allowed to reach the network right now?
///
/// Read from Desktop_Core config on **every** call rather than cached at
/// startup, because the toggle is meant to take effect when the user flips it,
/// not at the next launch. The read is a small local JSON file, and it happens
/// once per command — not once per request or once per chunk — so there is
/// nothing here worth caching and invalidating.
fn catalog_enabled() -> bool {
    crate::workspace::load_config().catalog_enabled
}

/// Refuse before any URL is built (R8.2, design §9).
///
/// Called as the **first** statement of every `model_catalog_*` command that
/// reaches the network. That placement is the requirement: R8.4 asks that a
/// disabled catalog make zero outbound requests, and the only way to be sure of
/// that is to return before a client exists. Defense in depth, on the same
/// argument as validating the `.gguf` extension at `llamacpp_load`'s boundary
/// rather than trusting the renderer to only ever send one.
fn require_catalog_enabled() -> Result<(), CatalogError> {
    require_catalog_enabled_with(catalog_enabled())
}

/// The decision itself, split from the config read so it is testable without
/// writing to the developer's `~/.zoc-studio/desktop.json`.
fn require_catalog_enabled_with(enabled: bool) -> Result<(), CatalogError> {
    if enabled {
        Ok(())
    } else {
        Err(CatalogError::Disabled)
    }
}

fn require_network(guard: &NetGuard, url: &str) -> Result<(), CatalogError> {
    guard.check_url(url).map_err(|_| CatalogError::Offline)
}

// ── Download state machine (design §4) ────────────────────────────────────
//
// Built pure-first, before any I/O exists to drive it, exactly as
// `llama_server.rs` built `LlamaState`/`next_state`. The streaming loop that
// feeds these events lands below (Phase 3); the transition table came first
// because it was decidable before the socket existed and is property-testable
// without one.

/// Lifecycle of one download (R3, R5).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    #[default]
    Queued,
    Downloading,
    /// R5.2 — a `.part` file found on disk, or a user-requested pause.
    Paused,
    /// R3.5 — the stream closed and the byte count is being checked.
    Verifying,
    Complete,
    Cancelled,
    Error,
}

/// Everything that can move a download between states.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DownloadEvent {
    Started {
        total_bytes: u64,
    },
    Chunk {
        bytes_downloaded: u64,
    },
    StreamClosed,
    /// The post-stream size check failed (R3.5).
    SizeMismatch,
    /// The size check passed. Kept as an event rather than inferred inside the
    /// transition, so the wall-clock/filesystem read stays in the caller — the
    /// same division `llama_server.rs` draws around its readiness deadline.
    SizeVerified,
    /// R5 — pause and resume. No producer until Phase 6 wires the pause control
    /// and the startup `.part` scan; the transition table already accounts for
    /// them, which is why they are declared here rather than added later beside
    /// their caller.
    #[allow(dead_code)]
    PauseRequested,
    #[allow(dead_code)]
    ResumeRequested,
    CancelRequested,
    IoError(String),
}

/// Pure transition. Same shape and same testing story as
/// `llama_server.rs::next_state`.
///
/// Two invariants the property tests pin down, because both are easy to break
/// by adding an arm later: `Complete`/`Cancelled`/`Error` are **absorbing**, and
/// no event ever produces a state outside the seven above.
pub fn next_download_state(current: DownloadState, ev: &DownloadEvent) -> DownloadState {
    use DownloadState::*;

    // Absorbing states ignore everything. Checked before the match so a new
    // event variant cannot accidentally resurrect a finished download.
    if matches!(current, Complete | Cancelled | Error) {
        return current;
    }

    match (current, ev) {
        (_, DownloadEvent::CancelRequested) => Cancelled,
        (_, DownloadEvent::IoError(_)) => Error,

        (Queued, DownloadEvent::Started { .. }) => Downloading,
        (Downloading, DownloadEvent::Chunk { .. }) => Downloading,
        (Downloading, DownloadEvent::StreamClosed) => Verifying,
        (Downloading, DownloadEvent::PauseRequested) => Paused,

        (Paused, DownloadEvent::ResumeRequested) => Downloading,
        (Paused, DownloadEvent::Started { .. }) => Downloading,

        (Verifying, DownloadEvent::SizeVerified) => Complete,
        (Verifying, DownloadEvent::SizeMismatch) => Error,

        // Anything else is a no-op rather than an error: an out-of-order event
        // from a racing task should not corrupt a live download.
        (s, _) => s,
    }
}

// ── Repo id validation ────────────────────────────────────────────────────

/// Longest repo id we will accept. Hub ids are far shorter; the cap exists so a
/// pathological input cannot be reflected back into a URL or, later, a path.
const MAX_REPO_ID_LEN: usize = 128;

/// Validate a caller-supplied `owner/repo` before it reaches a URL (R8.3).
///
/// This is a trust boundary: `repo_id` arrives from the renderer and is
/// interpolated into a request path. Without this check a value like
/// `../../..` or `foo@evil.example` would let a caller steer the request off
/// `huggingface.co` — which is precisely the generic-fetch capability R8.3
/// forbids introducing.
///
/// An allowlist, not a `..` denylist: `share.rs` does a bare `contains("..")`
/// substring check and that is the wrong model here, because legitimate Hub
/// names contain dots (`qwen2.5-coder`) and the interesting attacks are not all
/// spelled `..`. Accepting only known-good bytes is the check that stays correct
/// when someone finds a new way to spell an escape.
pub fn validate_repo_id(repo_id: &str) -> Result<(), CatalogError> {
    let bad = |detail: String| Err(CatalogError::Unexpected { detail });

    if repo_id.is_empty() || repo_id.len() > MAX_REPO_ID_LEN {
        return bad(format!(
            "repo id must be 1..={MAX_REPO_ID_LEN} characters, got {}",
            repo_id.len()
        ));
    }

    // Exactly one slash: `owner/name`. Zero would be a bare canonical model
    // (`gpt2`), which carries no GGUF, and two would mean a nested path.
    let mut parts = repo_id.split('/');
    let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return bad(format!(
            "repo id must be exactly `owner/name`, got {repo_id:?}"
        ));
    };

    for part in [owner, name] {
        if part.is_empty() {
            return bad(format!("repo id has an empty segment: {repo_id:?}"));
        }
        // A leading dot would produce a hidden directory in Phase 3, and `.`/`..`
        // are rejected outright by the same rule.
        if part.starts_with('.') {
            return bad(format!("repo id segment may not start with '.': {part:?}"));
        }
        if let Some(c) = part
            .chars()
            .find(|c| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
        {
            return bad(format!(
                "repo id may only contain ASCII letters, digits, '_', '-' and '.'; found {c:?}"
            ));
        }
    }

    Ok(())
}

// ── Quantization and shard parsing (R2.2, R2.3) ───────────────────────────

/// Quantization tokens llama.cpp emits, uppercased.
///
/// An explicit table rather than a pattern, for two reasons. `apps/desktop` has
/// no `regex` dependency and this does not justify adding one; and a table makes
/// "unrecognized" a real answer, so a filename ending in `-instruct` yields
/// `quant: None` instead of a confident nonsense label. Ordered longest-token
/// families first is unnecessary — matching is exact, not prefix.
const QUANTS: &[&str] = &[
    // k-quants
    "Q2_K", "Q2_K_S", "Q2_K_L", "Q3_K", "Q3_K_S", "Q3_K_M", "Q3_K_L", "Q4_K", "Q4_K_S", "Q4_K_M",
    "Q5_K", "Q5_K_S", "Q5_K_M", "Q6_K", "Q6_K_L", // legacy round-to-nearest
    "Q4_0", "Q4_1", "Q5_0", "Q5_1", "Q8_0", "Q8_1", "Q8_K", // i-quants
    "IQ1_S", "IQ1_M", "IQ2_XXS", "IQ2_XS", "IQ2_S", "IQ2_M", "IQ3_XXS", "IQ3_XS", "IQ3_S", "IQ3_M",
    "IQ4_XS", "IQ4_NL", // ternary
    "TQ1_0", "TQ2_0", // unquantized
    "F16", "F32", "BF16",
];

/// Split a `.gguf` filename into its quantization token and shard position.
///
/// Returns `(quant, shard_index, shard_count)`. Shard suffixes are stripped
/// *before* the quant is read, because `…-Q4_K_M-00001-of-00009.gguf` puts the
/// shard counter where the quant would otherwise sit.
///
/// Both separators are accepted: `-Q4_K_M.gguf` and `.Q4_K_M.gguf` are both in
/// the wild, sometimes in the same repo.
pub fn parse_gguf_name(filename: &str) -> (Option<String>, Option<u32>, Option<u32>) {
    let stem = filename
        .strip_suffix(".gguf")
        .or_else(|| filename.strip_suffix(".GGUF"))
        .unwrap_or(filename);

    let (stem, shard_index, shard_count) = match strip_shard_suffix(stem) {
        Some((base, i, n)) => (base, Some(i), Some(n)),
        None => (stem, None, None),
    };

    let token = stem
        .rsplit(['-', '.'])
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();

    let quant = QUANTS
        .iter()
        .find(|q| **q == token)
        .map(|q| (*q).to_string());

    (quant, shard_index, shard_count)
}

/// Strip a trailing `-NNNNN-of-NNNNN`, returning the base name and the pair.
///
/// Hub shards are always zero-padded to five digits, but the width is not
/// enforced here — a repo that pads to four should still group correctly, and
/// rejecting it would silently split one download into N rows.
fn strip_shard_suffix(stem: &str) -> Option<(&str, u32, u32)> {
    let (rest, count) = stem.rsplit_once("-of-")?;
    let (base, index) = rest.rsplit_once('-')?;

    let count: u32 = count.parse().ok()?;
    let index: u32 = index.parse().ok()?;
    if index == 0 || count == 0 || index > count {
        return None;
    }
    Some((base, index, count))
}

// ── Hub payload mapping (pure seams) ──────────────────────────────────────

/// One entry of the Hub's `/api/models` array, narrowed to the fields R1.6
/// renders. Unknown fields are ignored — the Hub adds them freely, and
/// `deny_unknown_fields` here would turn every upstream addition into an outage.
#[derive(Deserialize, Debug)]
struct HfModel {
    id: String,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    downloads: u64,
    #[serde(default)]
    likes: u64,
    #[serde(rename = "lastModified", default)]
    last_modified: Option<String>,
    #[serde(default)]
    gated: HfGated,
}

/// The Hub's `gated` field is **not a boolean**: it is `false` for open repos and
/// the string `"auto"` or `"manual"` for gated ones. Deserializing it as `bool`
/// fails on exactly the repos R1.5 exists to catch, so the untagged shape is
/// load-bearing rather than defensive.
#[derive(Deserialize, Debug, Default)]
#[serde(untagged)]
enum HfGated {
    Bool(bool),
    /// The payload is never read — only its presence matters — but it has to be
    /// a `String` for `untagged` to match the mode variant at all.
    Mode(#[allow(dead_code)] String),
    #[default]
    Absent,
}

impl HfGated {
    fn is_gated(&self) -> bool {
        match self {
            HfGated::Bool(b) => *b,
            // Any mode string means gated. Treating an unrecognized mode as open
            // would start a download that 401s halfway through a multi-GB file.
            HfGated::Mode(_) => true,
            HfGated::Absent => false,
        }
    }
}

/// Map a `/api/models` response body to search results (R1).
///
/// Pure and `&str`-in, so the fixture test drives it with a saved payload and no
/// client — the "assert the seam" style `build_server_args_*` established.
pub fn map_search_results(body: &str) -> Result<Vec<CatalogSearchResult>, CatalogError> {
    let models: Vec<HfModel> =
        serde_json::from_str(body).map_err(|e| CatalogError::Unexpected {
            detail: format!("search response did not parse: {e}"),
        })?;

    Ok(models
        .into_iter()
        .map(|m| CatalogSearchResult {
            author: m
                .author
                .or_else(|| m.id.split('/').next().map(str::to_string))
                .unwrap_or_default(),
            downloads: m.downloads,
            likes: m.likes,
            // An absent timestamp renders as "unknown" rather than an epoch lie.
            last_modified: m.last_modified.unwrap_or_default(),
            gated: m.gated.is_gated(),
            repo_id: m.id,
        })
        .collect())
}

/// One entry of the Hub's `/tree/{revision}` response.
#[derive(Deserialize, Debug)]
struct HfTreeEntry {
    #[serde(rename = "type", default)]
    kind: String,
    path: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    lfs: Option<HfLfs>,
}

#[derive(Deserialize, Debug)]
struct HfLfs {
    #[serde(default)]
    size: u64,
}

impl HfTreeEntry {
    /// Weights are LFS objects, and for those the tree entry's own `size` can be
    /// the pointer file rather than the payload. `lfs.size` is authoritative
    /// whenever present, which for a GGUF is always.
    fn byte_size(&self) -> u64 {
        match &self.lfs {
            Some(lfs) if lfs.size > 0 => lfs.size,
            _ => self.size,
        }
    }
}

/// Map a `/tree/main?recursive=true` response to downloadable units (R2).
///
/// `fit_for` is applied per file so the caller probes the machine once — R2.4's
/// "reuse, don't re-probe" — and returns `None` when the machine is unknown
/// (R2.5).
///
/// One request, not two: R2.1 names the `siblings[]` endpoint, but `siblings[]`
/// carries no sizes, so honouring it literally would mean fetching the same
/// filenames twice and joining them. The tree endpoint returns names *and*
/// sizes, which is what R2.1 and R2.2 need between them. design §6 already
/// anticipates this ("sizes need … the `/tree/main` variant").
pub fn map_repo_files(
    repo_id: &str,
    body: &str,
    fit_for: &dyn Fn(u64) -> Option<FitState>,
) -> Result<Vec<CatalogFile>, CatalogError> {
    let entries: Vec<HfTreeEntry> =
        serde_json::from_str(body).map_err(|e| CatalogError::Unexpected {
            detail: format!("file listing did not parse: {e}"),
        })?;

    // Keyed by (base name with any shard counter removed, quant), so a shard set
    // collapses to one row (R2.3). BTreeMap for a deterministic order before the
    // size sort, which keeps the output stable for equal-sized files.
    let mut units: BTreeMap<String, CatalogFile> = BTreeMap::new();

    for entry in entries {
        if entry.kind == "directory" {
            continue;
        }
        // Basename only: a repo may nest weights under a subdirectory, and the
        // grouping key must not treat two directories' shard 1 as one set.
        let filename = entry.path.rsplit('/').next().unwrap_or(&entry.path);
        if !filename.to_ascii_lowercase().ends_with(".gguf") {
            continue;
        }

        let (quant, shard_index, shard_count) = parse_gguf_name(filename);
        let key = shard_group_key(&entry.path, shard_index.is_some());

        match units.get_mut(&key) {
            Some(unit) => {
                // Sum the set (R2.3) and keep shard 1 as the registered path,
                // since llama.cpp follows the split convention from shard 1.
                unit.size_bytes = unit.size_bytes.saturating_add(entry.byte_size());
                if shard_index == Some(1) {
                    unit.filename = entry.path.clone();
                }
                unit.fit = fit_for(unit.size_bytes);
            }
            None => {
                let size_bytes = entry.byte_size();
                units.insert(
                    key,
                    CatalogFile {
                        repo_id: repo_id.to_string(),
                        filename: entry.path.clone(),
                        quant,
                        size_bytes,
                        // Always shard 1 on a collapsed set: the row *is* the set.
                        shard_index: shard_index.map(|_| 1),
                        shard_count,
                        fit: fit_for(size_bytes),
                    },
                );
            }
        }
    }

    let mut files: Vec<CatalogFile> = units.into_values().collect();
    // Ascending size (R2.2) — the cheapest thing that runs comes first.
    files.sort_by(|a, b| {
        a.size_bytes
            .cmp(&b.size_bytes)
            .then(a.filename.cmp(&b.filename))
    });
    Ok(files)
}

/// Grouping key for a shard set: the full path with the `-NNNNN-of-NNNNN`
/// counter removed, so every shard of one model lands on the same key.
fn shard_group_key(path: &str, sharded: bool) -> String {
    if !sharded {
        return path.to_string();
    }
    let stem = path.strip_suffix(".gguf").unwrap_or(path);
    match strip_shard_suffix(stem) {
        Some((base, _, count)) => format!("{base}-of-{count}.gguf"),
        None => path.to_string(),
    }
}

// ── HTTP ──────────────────────────────────────────────────────────────────

fn client() -> Result<reqwest::Client, CatalogError> {
    reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| CatalogError::Network {
            detail: format!("http client: {e}"),
        })
}

/// Map a non-success HTTP status to the typed error the frontend renders (R1.4).
///
/// Pure and lifted out of [`get_text`] so every shape the Hub returns is
/// testable without a socket (task 8.3). `get_text` is its only production
/// caller, so the tests exercise the real decision rather than a parallel copy.
///
/// `repo_id` is only for the payload — it is what lets the renderer render
/// `not-found` and `gated` against a specific row without re-deriving which
/// request failed.
fn status_to_error(status: u16, retry_after_secs: Option<u64>, repo_id: &str) -> CatalogError {
    match status {
        // 401 and 403 are one kind on purpose: from the user's side both mean
        // "this repo needs an account", and v1 has no token to offer either way.
        401 | 403 => CatalogError::Gated {
            repo_id: repo_id.to_string(),
        },
        404 => CatalogError::NotFound {
            repo_id: repo_id.to_string(),
        },
        429 => CatalogError::RateLimited { retry_after_secs },
        other => CatalogError::Unexpected {
            detail: format!("hugging face returned {other}"),
        },
    }
}

/// GET a Hub URL and return its body, mapping HTTP status to a typed error.
///
/// `repo_id` is only for the error payload — it is what makes `not-found` and
/// `gated` renderable without the frontend re-deriving which repo failed.
async fn get_text(
    guard: &NetGuard,
    url: reqwest::Url,
    repo_id: &str,
) -> Result<String, CatalogError> {
    require_network(guard, url.as_str())?;
    let resp = client()?
        .get(url)
        .send()
        .await
        .map_err(|e| CatalogError::Network {
            detail: format!("hugging face request failed: {e}"),
        })?;

    let status = resp.status();
    if status.is_success() {
        return resp.text().await.map_err(|e| CatalogError::Network {
            detail: format!("reading response body: {e}"),
        });
    }

    let retry_after = resp
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());

    Err(status_to_error(status.as_u16(), retry_after, repo_id))
}

/// Build the search URL (R1.1, R1.2).
///
/// `Url::parse_with_params` rather than `format!`, so the query is
/// percent-encoded by the URL crate instead of by hand — a search for `c++`
/// must not truncate the parameter.
///
/// The query string reconciles two documents that disagree: R1.2 writes
/// `full=false` with no sort, while design §6 and task 2.2 write
/// `sort=downloads&direction=-1`. The sorted form wins because R1.1's
/// "trending/most-downloaded default list" is unimplementable without it, and
/// `full=false` is the Hub's default anyway.
fn search_url(query: Option<&str>, limit: u32) -> Result<reqwest::Url, CatalogError> {
    let limit = limit.clamp(1, MAX_LIMIT).to_string();
    let mut params = vec![
        ("filter", "gguf"),
        ("sort", "downloads"),
        ("direction", "-1"),
        ("limit", limit.as_str()),
    ];
    // Omitted entirely when empty: `search=` would ask the Hub to match the
    // empty string rather than return the trending list R1.1 wants.
    let trimmed = query.map(str::trim).filter(|q| !q.is_empty());
    if let Some(q) = trimmed {
        params.push(("search", q));
    }

    reqwest::Url::parse_with_params(HF_API_BASE, &params).map_err(|e| CatalogError::Unexpected {
        detail: format!("could not build search url: {e}"),
    })
}

/// Build the file-listing URL for a **validated** repo id (R2.1).
///
/// `recursive=true` because a repo may nest weights in a subdirectory, and a
/// non-recursive listing would report that repo as having no GGUF at all.
fn repo_files_url(repo_id: &str) -> Result<reqwest::Url, CatalogError> {
    // Joining onto a parsed base, never formatting a whole URL string: the base
    // is a const, so the host cannot be moved by the caller (R8.3). Validation
    // has already rejected anything that could add a path segment.
    reqwest::Url::parse(&format!("{HF_API_BASE}/{repo_id}/tree/main?recursive=true")).map_err(|e| {
        CatalogError::Unexpected {
            detail: format!("could not build file-listing url: {e}"),
        }
    })
}

/// Build the repo-metadata URL for a **validated** repo id (R4.3).
fn repo_info_url(repo_id: &str) -> Result<reqwest::Url, CatalogError> {
    reqwest::Url::parse(&format!("{HF_API_BASE}/{repo_id}")).map_err(|e| CatalogError::Unexpected {
        detail: format!("could not build repo-info url: {e}"),
    })
}

/// The Hub's `/api/models/{repo}` payload, narrowed to the context length.
///
/// Only `config.max_position_embeddings` is read. Everything else the endpoint
/// returns is ignored rather than declared, so an upstream addition is not an
/// outage.
#[derive(Deserialize, Debug, Default)]
struct HfRepoInfo {
    #[serde(default)]
    config: Option<HfRepoConfig>,
}

#[derive(Deserialize, Debug, Default)]
struct HfRepoConfig {
    #[serde(default)]
    max_position_embeddings: Option<u32>,
}

/// The repo's advertised context length, if it advertises one (R4.3).
///
/// Pure and `&str`-in so the mapping is fixture-tested without a socket.
///
/// Two shapes yield `None` rather than a number, and both are common enough to
/// matter: a **GGUF-only repo** (which is most of what this catalog lists) often
/// carries no `config` block at all, because the config lives inside the GGUF's
/// own metadata; and a repo whose config omits `max_position_embeddings`. In
/// both cases R4.3 says fall back to `DEFAULT_CONTEXT_WINDOW`, which the
/// renderer does — a fabricated value here would silently misconfigure
/// `--ctx-size` on a model the user never tuned.
pub fn map_context_length(body: &str) -> Option<u32> {
    let info: HfRepoInfo = serde_json::from_str(body).ok()?;
    let n = info.config?.max_position_embeddings?;
    // A zero or absurd value is not a context window. llama.cpp allocates the KV
    // cache from this, so passing a bad one through turns a wrong number into an
    // OOM at load time rather than a visibly wrong field in Settings.
    (512..=10_000_000).contains(&n).then_some(n)
}

// ── Commands ──────────────────────────────────────────────────────────────

/// Search the Hub for GGUF repos, or list trending ones when `query` is empty
/// (R1.1, R1.2).
#[tauri::command]
pub async fn model_catalog_search(
    guard: tauri::State<'_, Arc<NetGuard>>,
    query: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<CatalogSearchResult>, CatalogError> {
    require_catalog_enabled()?;
    let url = search_url(query.as_deref(), limit.unwrap_or(25))?;
    // No repo in scope; the empty id keeps the error payload shape uniform.
    let body = get_text(&guard, url, "").await?;
    map_search_results(&body)
}

/// List one repo's downloadable GGUF units with a size-based fit estimate
/// (R2.1–R2.5).
#[tauri::command]
pub async fn model_catalog_repo_files(
    guard: tauri::State<'_, Arc<NetGuard>>,
    repo_id: String,
) -> Result<Vec<CatalogFile>, CatalogError> {
    require_catalog_enabled()?;
    validate_repo_id(&repo_id)?;

    let body = get_text(&guard, repo_files_url(&repo_id)?, &repo_id).await?;

    // Probed once for the whole listing, not once per file (task 2.4): the
    // machine does not change between two rows of the same response.
    let profile = hardware_probe::probe();
    let fit_for = fit_estimator(&profile);

    map_repo_files(&repo_id, &body, &fit_for)
}

/// Build the per-file fit closure for one probe result.
///
/// Returns `None` for every file when the machine could not be measured at all
/// (R2.5). `classify_fit` would answer `Tight` in that case — deliberately, and
/// correctly for its own caller, which is judging a model already on disk — but
/// R2.5 asks for an omitted badge rather than a verdict we cannot support, so
/// the absence is decided here and never reaches the classifier.
fn fit_estimator(
    profile: &hardware_probe::HardwareProfile,
) -> impl Fn(u64) -> Option<FitState> + '_ {
    let measurable = profile.system_memory_gb.is_some() || profile.available_memory_gb.is_some();

    move |size_bytes: u64| {
        if !measurable || size_bytes == 0 {
            return None;
        }
        // The question a browse-time badge answers is "could this machine run this model", and no
        // placement has been chosen yet — so the verdict is the **best** of the placements available,
        // not one of them picked in advance.
        //
        // It used to be the CPU-only verdict alone, on the reasoning that judging against VRAM the user
        // had not opted into would report `exceeds` for models that run fine. True, and the opposite
        // error was the one that actually cost something: on a machine with 15 GB of RAM (6.5 free) and
        // a 12 GB card, a 10 GB model needs 12.5 GB resident — `exceeds` against RAM, comfortable on the
        // card. The catalogue told the user a model was too large for a machine that runs it, and the
        // download they skipped was the right one.
        //
        // `block_count` is `None` throughout: these are catalogue entries on a Hub page, not headers on
        // this disk, so the model's depth is not knowable here. That only matters for a *partial*
        // offload, and neither placement below is partial — one charges everything to RAM, the other
        // everything to VRAM.
        let placement = |n_gpu_layers: u32| {
            classify_fit(FitInputs {
                model_size_bytes: size_bytes,
                total_memory_gb: profile.system_memory_gb,
                available_memory_gb: profile.available_memory_gb,
                vram_gb: profile.gpu_memory_gb,
                n_gpu_layers,
                block_count: None,
                ..FitInputs::default()
            })
            .state
        };
        let on_cpu = placement(0);
        // Only when there is a card to weigh against. Without a VRAM reading `classify_fit` falls back
        // to judging an offload against RAM, which would just be the CPU verdict twice.
        Some(match profile.gpu_memory_gb {
            Some(_) => best_of(on_cpu, placement(ALL_LAYERS_SENTINEL)),
            None => on_cpu,
        })
    }
}

/// llama.cpp's "offload everything" count, for the full-VRAM placement the browse verdict considers.
///
/// Named rather than inlined so it is obvious this is the *sentinel* and not a layer count: with no
/// `block_count` to compare against, `gpu_share` treats anything at or above 99 as the whole model.
const ALL_LAYERS_SENTINEL: u32 = 99;

// ── Download manager: pure seams (Phase 3) ────────────────────────────────
//
// Same order Phase 2 was built in, and for the same reason: the parts of a
// download that can be wrong *without* a network — where the bytes land, which
// URL is fetched, what the rate and ETA read, whether the size check passed —
// are pure functions with tests. The async loop below them owns only the socket
// and the file handle.

/// R3.4 — a small fixed cap, so two large models saturate the link at most.
/// Requests past this queue on the semaphore rather than being rejected: a
/// queued download is what R3.4 asks for, and `Queued` is already a state.
const MAX_CONCURRENT_DOWNLOADS: usize = 2;

/// R3.1 — floor on the gap between two progress emits for one download.
/// 500ms matches `llama_server.rs`'s `HEALTH_INTERVAL`, so the renderer sees one
/// cadence from both features.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(500);

/// The channel the renderer subscribes to, named like `llamacpp://status`.
pub const PROGRESS_EVENT: &str = "modelcatalog://download-progress";

/// No timeout on a body read: a 15 GB file over a slow link is not an error, and
/// [`HTTP_TIMEOUT`] would abort it mid-stream — a deliberate difference from the
/// metadata requests, which do deserve a deadline.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// A stall bound, which is not the same thing as a deadline (P3 item 19).
///
/// The paragraph above used to end "progress stalling is visible in the UI through `bytes_per_sec`, and
/// cancellation is the user's remedy". That asked the user to notice a number that had stopped moving
/// and to guess whether the connection was slow or dead. `read_timeout` resets on every successful read,
/// so a slow link is still unaffected — but a transfer that connects and then stops now fails, and a
/// failed download is *pausable*: it lands in the paused list with a reason and resumes from its
/// `.part`, which is the remedy the user actually wants.
const READ_STALL_TIMEOUT: Duration = Duration::from_secs(90);

/// Streamed progress for one download (R3.1). Mirrors
/// `shared_schema/model_catalog.py::DownloadProgress` field for field.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct DownloadProgress {
    pub download_id: String,
    pub repo_id: String,
    pub filename: String,
    pub state: DownloadState,
    pub bytes_downloaded: u64,
    pub bytes_total: u64,
    pub bytes_per_sec: f64,
    pub eta_seconds: Option<f64>,
    pub error: Option<String>,
    /// Where the weights land (R4.1, R6.2).
    ///
    /// Carried on every emit rather than only the terminal one, and set at queue
    /// time rather than on completion: R4.1 has the renderer build a `LocalModel`
    /// from the `complete` event, and a path that only appeared at the end would
    /// make the row's "delete" action wait for a download to finish before it
    /// knew what it would delete. For a shard set this is shard 1's path, which
    /// is the only one llama.cpp is given (R2.3).
    pub path: String,
}

/// `owner/repo` → `owner__repo` (design §7).
///
/// Flattened rather than nested because a Hub id's `/` is a namespace separator,
/// not a directory the user asked for; nesting would also make the sanitization
/// argument two levels deep instead of one. Safe to call only on an id that has
/// already been through [`validate_repo_id`] — which is why this is not `pub`
/// beyond the crate and why every caller below validates first.
pub fn repo_dir_name(repo_id: &str) -> String {
    repo_id.replace('/', "__")
}

/// Reject any filename that is not a safe repo-relative `.gguf` path (trust boundary).
///
/// The renderer sends this string and it becomes one or more path components, so
/// this is the same defense `validate_gguf` applies at `llamacpp_load`'s
/// boundary, with the extra structural checks that one does not need (it receives
/// a full path the user browsed to; this receives an untrusted value).
///
/// **A single `/`-separated path, not a bare leaf.** `map_repo_files` lists the
/// tree recursively — deliberately, because a repo may nest its weights in a
/// subdirectory and a flat listing would report that repo as having no GGUF at
/// all (task 2.3) — so `shards/Model-Q8_0-00001-of-00003.gguf` is a filename the
/// listing really produces. Rejecting it here would list a row and then refuse
/// to download it.
///
/// An allowlist of characters would be wrong — legitimate GGUF filenames carry
/// `.`, `-`, and `_` freely — so this rejects *structure* per segment
/// (traversal, absolute, empty, hidden, separators of the other kind) rather
/// than enumerating characters. What every rule below protects is one invariant:
/// `model_dir(repo).join(name)` stays under `model_dir(repo)`.
pub fn validate_gguf_filename(filename: &str) -> Result<(), CatalogError> {
    let bad = |detail: &str| {
        Err(CatalogError::Unexpected {
            detail: format!("{detail}: {filename}"),
        })
    };

    if filename.is_empty() || filename.len() > 512 {
        return bad("filename length out of range");
    }
    if !filename.to_ascii_lowercase().ends_with(".gguf") {
        return bad("not a .gguf file");
    }
    if filename.contains('\0') {
        return bad("filename must not contain a NUL");
    }
    // A backslash is a separator on Windows and a legal filename character on
    // Unix, so a path carrying one means different things on the two platforms.
    // Refused rather than resolved: the Hub's own paths never contain one.
    if filename.contains('\\') {
        return bad("filename must not contain a backslash");
    }
    // Absolute, or a Windows drive-relative path. `join` on an absolute path
    // *replaces* the base rather than extending it, which is the one failure
    // here that escapes silently.
    if filename.starts_with('/') || filename.contains(':') {
        return bad("filename must be repo-relative");
    }

    let segments: Vec<&str> = filename.split('/').collect();
    // A bound so a pathological input cannot produce a thousand-deep mkdir.
    if segments.len() > 8 {
        return bad("filename is nested too deeply");
    }
    for segment in &segments {
        if segment.is_empty() {
            return bad("filename has an empty path segment");
        }
        // Catches `..` and `.` as segments, and a hidden file or directory —
        // none of which is a name we should create under the models root.
        if segment.starts_with('.') {
            return bad("filename segment must not start with a dot");
        }
        if segment.len() > 255 {
            return bad("filename segment is too long");
        }
    }

    Ok(())
}

/// `~/.zoc-studio/models/<owner>__<repo>` (design §7, R3.1).
///
/// Falls back to a relative path on a machine with no home directory, the same
/// concession `runtime_state_path` and `checkpoint_dir` already make.
pub fn model_dir(repo_id: &str) -> std::path::PathBuf {
    dirs::home_dir()
        .map(|h| h.join(".zoc-studio").join("models"))
        .unwrap_or_else(|| std::path::PathBuf::from(".zoc-studio-models"))
        .join(repo_dir_name(repo_id))
}

/// Stable identity for one download: `<owner>__<repo>/<filename>`.
///
/// Deterministic rather than a counter or a UUID, and that is the whole point.
/// Phase 6.2 has to scan `~/.zoc-studio/models` for `.part` files at startup and
/// reconstruct the id of each interrupted download from its **path alone** — a
/// counter would need persisted state to survive a quit, and a UUID would need a
/// sidecar read before the id even existed. It also makes "is this already
/// downloading?" a map lookup instead of a scan, which is what
/// [`DownloadManager::start`] relies on to reject a double-start.
pub fn download_id(repo_id: &str, filename: &str) -> String {
    format!("{}/{}", repo_dir_name(repo_id), filename)
}

/// Every filename in a shard set, in order (R2.3, task 3.6).
///
/// Derived from the name rather than fetched: the Hub's shard convention encodes
/// the whole set in one filename, so `-00001-of-00003` already names its two
/// siblings. Re-listing the repo to discover them would be a second request for
/// information we are holding. Zero-padding is preserved from the input width, so
/// a repo that pads to four digits round-trips.
///
/// A non-shard filename yields a one-element set, which lets the download loop
/// treat both cases identically.
pub fn shard_filenames(filename: &str) -> Vec<String> {
    let Some(stem) = filename.strip_suffix(".gguf") else {
        return vec![filename.to_string()];
    };
    let Some((base, _, count)) = strip_shard_suffix(stem) else {
        return vec![filename.to_string()];
    };
    // Width taken from the count token as written, not assumed to be 5.
    let width = stem
        .rsplit_once("-of-")
        .map(|(_, c)| c.len())
        .unwrap_or(5)
        .clamp(1, 9);
    (1..=count)
        .map(|i| format!("{base}-{i:0width$}-of-{count:0width$}.gguf"))
        .collect()
}

/// Bytes URL for one file in a validated repo (design §6).
///
/// `resolve/main` redirects to the LFS/Xet CDN; the redirect is followed by the
/// policy in [`download_client`], which pins the hosts a hop may land on so this
/// stays a `huggingface.co` request in the sense R8.3 means.
fn download_url(repo_id: &str, filename: &str) -> Result<reqwest::Url, CatalogError> {
    let mut url = reqwest::Url::parse(HF_DOWNLOAD_BASE).map_err(|e| CatalogError::Unexpected {
        detail: format!("could not parse download base: {e}"),
    })?;
    {
        // Pushed as segments rather than formatted into the string: `Url` does the
        // percent-encoding, so a `+` or a space in a filename survives instead of
        // becoming a different path. `cannot_be_a_base` is impossible for an
        // https const, hence the mapped error rather than an unwrap.
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| CatalogError::Unexpected {
                detail: "download base cannot be a base url".to_string(),
            })?;
        // `owner/repo` is two segments; validation has already guaranteed exactly
        // one slash and no traversal, so splitting here cannot add a third.
        for seg in repo_id.split('/') {
            segs.push(seg);
        }
        segs.push("resolve");
        segs.push("main");
        segs.push(filename);
    }
    Ok(url)
}

/// Bytes-per-second and ETA for a progress emit (R3.1).
///
/// `elapsed` of zero yields a rate of zero rather than an infinity: the first
/// emit can legitimately land in the same instant the download started, and
/// `Infinity` does not survive JSON serialization. The ETA is `None` whenever it
/// cannot be honestly computed — unknown total, a total below the bytes already
/// read (a truncated `Content-Length`), or a stalled rate — because a progress
/// bar showing "0 seconds remaining" forever is worse than showing nothing.
pub fn progress_rate(bytes: u64, total: u64, elapsed: Duration) -> (f64, Option<f64>) {
    let secs = elapsed.as_secs_f64();
    let rate = if secs > 0.0 { bytes as f64 / secs } else { 0.0 };

    let eta = if rate > 0.0 && total > bytes {
        Some((total - bytes) as f64 / rate)
    } else {
        None
    };
    (rate, eta)
}

/// R3.1 — has enough time passed to emit again?
///
/// A terminal state always emits, whatever the clock says: the renderer's row
/// would otherwise sit at 97% forever because the last chunk arrived 200ms after
/// the previous emit. This is the one case where the throttle must not win.
pub fn should_emit(last: Option<Duration>, now: Duration, state: DownloadState) -> bool {
    use DownloadState::*;
    if matches!(state, Complete | Cancelled | Error | Paused | Verifying) {
        return true;
    }
    match last {
        None => true,
        // Saturating: a non-monotonic clock reading must not panic mid-download.
        Some(prev) => now.saturating_sub(prev) >= PROGRESS_INTERVAL,
    }
}

/// R3.5 — did the stream deliver what the server promised?
///
/// `None` for `expected` is a pass, not a failure: a server that omits
/// `Content-Length` (chunked transfer) has promised nothing to check against, and
/// failing every such download would break a legitimate mirror. What is *not*
/// tolerated is a mismatch against a stated length.
pub fn verify_size(written: u64, expected: Option<u64>) -> DownloadEvent {
    match expected {
        Some(n) if n != written => DownloadEvent::SizeMismatch,
        _ => DownloadEvent::SizeVerified,
    }
}

/// Is `host` this host or a subdomain of it? (R8.3)
///
/// Written out rather than `ends_with(suffix)` because the bare suffix check is
/// the classic hole: `huggingface.co.evil.example` ends with neither a dot-suffix
/// nor an exact match, but `evilhuggingface.co` *does* end with `huggingface.co`.
pub fn host_is_allowed(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_DOWNLOAD_HOSTS
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")))
}

// ── Download manager (R3, design §4/§5) ───────────────────────────────────

/// One in-flight download's shared state.
///
/// `AtomicBool` for cancellation rather than `tokio_util::CancellationToken`,
/// which design §5 explicitly offers as the alternative: the token's value is
/// async-await-ability, and this flag is only ever *polled* between chunks — the
/// same way `llama_server.rs` polls `generation: AtomicU64` to invalidate stale
/// work. A new dependency to avoid one `load()` per chunk is not a trade worth
/// making.
pub struct DownloadHandle {
    cancel: std::sync::atomic::AtomicBool,
    /// The last emitted progress, so `download_list` and the resume path can read
    /// a live row without waiting for the next emit.
    progress: Mutex<DownloadProgress>,
}

impl DownloadHandle {
    fn cancelled(&self) -> bool {
        self.cancel.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// Every active download, plus the concurrency cap (R3.4).
///
/// `parking_lot::Mutex` around the map and `tokio::sync::Semaphore` for the
/// slots: the map is only ever held for a lookup or an insert, never across an
/// await, while the semaphore is awaited by definition. That is the same pairing
/// `LlamaServerSupervisor` makes with its `Mutex` fields and its `load_lock`.
pub struct DownloadManager {
    active: Mutex<HashMap<String, Arc<DownloadHandle>>>,
    slots: Semaphore,
}

impl Default for DownloadManager {
    fn default() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            slots: Semaphore::new(MAX_CONCURRENT_DOWNLOADS),
        }
    }
}

impl DownloadManager {
    /// Register a new download, or refuse if that id is already live.
    ///
    /// Insert-if-absent under one lock rather than a `contains_key` followed by an
    /// `insert`: two `download_start` invokes for the same file can interleave
    /// between those two calls, and the loser would overwrite the winner's handle
    /// — leaving a running task whose cancel flag nobody holds.
    fn register(&self, id: &str, initial: DownloadProgress) -> Option<Arc<DownloadHandle>> {
        let mut active = self.active.lock();
        if active.contains_key(id) {
            return None;
        }
        let handle = Arc::new(DownloadHandle {
            cancel: std::sync::atomic::AtomicBool::new(false),
            progress: Mutex::new(initial),
        });
        active.insert(id.to_string(), handle.clone());
        Some(handle)
    }

    fn get(&self, id: &str) -> Option<Arc<DownloadHandle>> {
        self.active.lock().get(id).cloned()
    }

    fn remove(&self, id: &str) {
        self.active.lock().remove(id);
    }

    /// Snapshot of every live download.
    ///
    /// `#[cfg(test)]` deliberately: the concurrency-cap property test is the only
    /// caller today, and the renderer's progress list (Phase 5) is what will make
    /// it shipping code. Compiling it out until then keeps the shipping build free
    /// of `allow(dead_code)`.
    #[cfg(test)]
    pub fn snapshot(&self) -> Vec<DownloadProgress> {
        let handles: Vec<_> = self.active.lock().values().cloned().collect();
        handles.iter().map(|h| h.progress.lock().clone()).collect()
    }

    /// How many downloads are past the queue and actually streaming (R3.4).
    #[cfg(test)]
    pub fn downloading_count(&self) -> usize {
        self.snapshot()
            .iter()
            .filter(|p| p.state == DownloadState::Downloading)
            .count()
    }
}

/// HTTP client for the bytes stream.
///
/// Three differences from [`client`], each load-bearing:
/// - **No whole-request timeout.** [`HTTP_TIMEOUT`] is a deadline for a metadata
///   response; applied here it would abort a 15 GB download at 20 seconds.
///   `connect_timeout` bounds the part that can hang before any bytes arrive, and
///   [`READ_STALL_TIMEOUT`] the part that can hang after them.
/// - **A pinned redirect policy** (R8.3) — see [`host_is_allowed`].
/// - Nothing else; the user agent and TLS config are the same.
fn download_client() -> Result<reqwest::Client, CatalogError> {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_STALL_TIMEOUT)
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 {
                return attempt.error("too many redirects");
            }
            match attempt.url().host_str() {
                Some(h) if host_is_allowed(h) => attempt.follow(),
                // `stop` rather than `error`: the caller sees the 3xx and reports
                // it as an unexpected status, which is more useful than a
                // transport error with no status attached.
                _ => attempt.stop(),
            }
        }))
        .build()
        .map_err(|e| CatalogError::Network {
            detail: format!("http client: {e}"),
        })
}

/// Publish a progress row to the renderer and cache it on the handle (R3.1).
fn emit_progress<R: Runtime>(app: &AppHandle<R>, handle: &DownloadHandle, next: DownloadProgress) {
    *handle.progress.lock() = next.clone();
    // Ignored like `llama_server.rs`'s status emits: a closed window is a normal
    // way for this to fail, and it must not abort the download.
    let _ = app.emit(PROGRESS_EVENT, next);
}

/// Drive the state machine one event and publish the result.
///
/// Every state change below goes through here rather than assigning
/// `progress.state` directly. That is what makes [`next_download_state`] and its
/// property tests load-bearing instead of decorative — a transition the table
/// forbids cannot be reached by the download path, because the download path
/// does not know how to write a state itself.
fn advance<R: Runtime>(
    app: &AppHandle<R>,
    handle: &DownloadHandle,
    ev: &DownloadEvent,
) -> DownloadState {
    let mut next = handle.progress.lock().clone();
    next.state = next_download_state(next.state, ev);

    // The event carries the numbers, so this is the only writer of them too.
    match ev {
        // `max`, not assignment: `download_start` seeded the total from the
        // listing's size, and a `Range` response's length covers only the
        // remainder. Whichever is larger is the one that can be a whole file.
        DownloadEvent::Started { total_bytes } => {
            next.bytes_total = next.bytes_total.max(*total_bytes);
        }
        DownloadEvent::Chunk { bytes_downloaded } => {
            next.bytes_downloaded = *bytes_downloaded;
        }
        DownloadEvent::IoError(detail) => next.error = Some(detail.clone()),
        _ => {}
    }

    // A stopped download has no speed. Left set, the renderer's last row reads
    // "42 MB/s" next to a cancelled label.
    if !matches!(next.state, DownloadState::Downloading) {
        next.bytes_per_sec = 0.0;
        next.eta_seconds = None;
    }

    let state = next.state;
    emit_progress(app, handle, next);
    state
}

/// Stream one file to `<dest>.part`, emitting throttled progress (R3.1, R3.3).
///
/// Returns `(bytes written to this file, the `Content-Length` the server
/// declared)`. The caller owns the size check and the rename, so this function is
/// only ever transport: socket in, `.part` out.
///
/// `offset` is where the `.part` already reaches — 0 for a fresh download; the
/// resume path passes the on-disk length and this sends the matching `Range`
/// header (R5.3).
///
/// `base_bytes` and `base_total` are the shard aggregate (task 3.6): progress is
/// reported across the whole set, so a 3-shard download shows one bar that fills
/// once rather than three that each fill to 100%.
#[allow(clippy::too_many_arguments)]
async fn stream_to_part<R: Runtime>(
    app: &AppHandle<R>,
    handle: &DownloadHandle,
    client: &reqwest::Client,
    guard: &NetGuard,
    url: reqwest::Url,
    repo_id: &str,
    filename: &str,
    dest: &std::path::Path,
    offset: u64,
    base_bytes: u64,
    base_total: u64,
) -> Result<(u64, Option<u64>), CatalogError> {
    require_network(guard, url.as_str())?;
    let part = part_path(dest);
    if let Some(parent) = part.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| CatalogError::Unexpected {
                detail: format!("creating {}: {e}", parent.display()),
            })?;
    }

    // Kept as a string for the sidecar before `url` is consumed by the request.
    let url_for_sidecar = url.to_string();

    let mut req = client.get(url.clone());
    if offset > 0 {
        req = req.header(reqwest::header::RANGE, range_header(offset));
    }
    let resp = req.send().await.map_err(|e| CatalogError::Network {
        detail: format!("download request failed: {e}"),
    })?;

    // R5.3 — the bytes already on disk are only appendable if the server proved
    // the remote file is the same one and actually honoured the range. Decided
    // before a single byte is written, because the failure mode of getting it
    // wrong is a silently corrupt `.gguf`, not an error.
    let (resp, offset) = if offset > 0 {
        let stored = read_sidecar(dest).await;
        let decision = resume_decision(
            stored.as_ref(),
            resp.status().as_u16(),
            header_str(resp.headers(), reqwest::header::ETAG).as_deref(),
            header_str(resp.headers(), reqwest::header::LAST_MODIFIED).as_deref(),
        );
        match decision {
            ResumeDecision::Append => (resp, offset),
            ResumeDecision::RestartFromZero => {
                // The prefix is worthless, so it is discarded rather than
                // truncated in place — the stale sidecar has to go with it, or
                // the *next* resume revalidates against a file that no longer
                // exists. The re-request carries no `Range`, since asking for a
                // suffix of a file we have decided to re-fetch whole is the bug
                // this branch exists to avoid.
                discard_part(dest).await;
                let resp = client
                    .get(url)
                    .send()
                    .await
                    .map_err(|e| CatalogError::Network {
                        detail: format!("restarting download failed: {e}"),
                    })?;
                (resp, 0)
            }
        }
    } else {
        (resp, offset)
    };

    let status = resp.status();
    if !status.is_success() {
        // Same mapping as the metadata requests, so a 429 on the bytes stream
        // renders the same way a 429 on a search does. No repo id: the caller
        // already knows which download failed from the progress row's id.
        return Err(status_to_error(status.as_u16(), None, repo_id));
    }

    // Captured *before* the first chunk, per R3.5: the value to verify against is
    // what the server promised at the start, not something re-read at the end.
    // With a `Range` request this covers the remainder only, so the offset is
    // added back to get the whole file's length.
    let expected = resp.content_length().map(|n| n + offset);

    // R5.1 — the sidecar is written *before* the first byte, not after the last.
    // Its whole purpose is to survive an interruption, and an interruption that
    // happens during the transfer is the only kind there is.
    write_sidecar(
        dest,
        &PartSidecar {
            url: url_for_sidecar,
            repo_id: repo_id.to_string(),
            filename: filename.to_string(),
            etag: header_str(resp.headers(), reqwest::header::ETAG),
            last_modified: header_str(resp.headers(), reqwest::header::LAST_MODIFIED),
            total_bytes: expected.unwrap_or(0),
        },
    )
    .await;

    // Queued → Downloading (or Paused → Downloading on a resume). The first emit
    // of a download carries a real denominator, which is why it waits for headers
    // rather than firing at spawn.
    advance(
        app,
        handle,
        &DownloadEvent::Started {
            total_bytes: base_total.max(base_bytes + expected.unwrap_or(0)),
        },
    );

    // Append on resume, truncate on a fresh start. Truncating is what makes a
    // restart-after-error deterministic rather than appending onto old bytes.
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(offset > 0)
        .truncate(offset == 0)
        .open(&part)
        .await
        .map_err(|e| CatalogError::Unexpected {
            detail: format!("opening {}: {e}", part.display()),
        })?;

    let started = Instant::now();
    let mut written = offset;
    let mut last_emit: Option<Duration> = None;
    let mut resp = resp;

    loop {
        // Checked between chunks, which is what R3.3's "stops within one
        // read-chunk" means: the in-flight read is allowed to finish, and nothing
        // longer than that is waited on.
        if handle.cancelled() {
            return Err(CatalogError::Unexpected {
                detail: CANCELLED_SENTINEL.to_string(),
            });
        }

        let chunk = resp.chunk().await.map_err(|e| CatalogError::Network {
            detail: format!("stream interrupted: {e}"),
        })?;
        let Some(chunk) = chunk else { break };

        file.write_all(&chunk)
            .await
            .map_err(|e| CatalogError::Unexpected {
                detail: format!("writing {}: {e}", part.display()),
            })?;
        written += chunk.len() as u64;

        let elapsed = started.elapsed();
        if should_emit(last_emit, elapsed, DownloadState::Downloading) {
            last_emit = Some(elapsed);
            // `written` already includes `offset`, so a resumed download reports
            // the bytes on disk rather than only the ones this session fetched —
            // otherwise a 10 GB file resumed at 5 GB would show 50% when it
            // finished. The *rate*, below, is the opposite: only this session's
            // bytes over this session's clock, or a resume would report a speed
            // that includes bytes it never transferred.
            let done = base_bytes + written;
            let total = base_total.max(base_bytes + expected.unwrap_or(written));
            let (rate, _) = progress_rate(written - offset, expected.unwrap_or(0), elapsed);
            {
                let mut p = handle.progress.lock();
                p.bytes_total = total;
                p.bytes_per_sec = rate;
                p.eta_seconds = (rate > 0.0 && total > done).then(|| (total - done) as f64 / rate);
            }
            advance(
                app,
                handle,
                &DownloadEvent::Chunk {
                    bytes_downloaded: done,
                },
            );
        }
    }

    // Flushed explicitly: `tokio::fs::File` buffers, and dropping it does not
    // surface a failed final write. R3.5's size check is only meaningful if the
    // bytes actually reached the filesystem before it runs.
    file.flush().await.map_err(|e| CatalogError::Unexpected {
        detail: format!("flushing {}: {e}", part.display()),
    })?;
    drop(file);

    Ok((written, expected))
}

/// `<file>.gguf` → `<file>.gguf.part` (R5.1).
fn part_path(dest: &std::path::Path) -> std::path::PathBuf {
    let mut s = dest.as_os_str().to_os_string();
    s.push(".part");
    std::path::PathBuf::from(s)
}

/// `Range: bytes=<n>-` (R5.3). Its own function so the header string is unit
/// tested — an off-by-one here silently corrupts a resumed file rather than
/// failing.
pub fn range_header(offset: u64) -> String {
    format!("bytes={offset}-")
}

// ── Resume sidecar (R5.1, task 6.1) ───────────────────────────────────────

/// `<file>.gguf.part.json` — what a `.part` file cannot say about itself.
///
/// The bytes on disk are their own offset (which is why `run_download` reads the
/// `.part` length rather than a recorded position, and why an abrupt quit
/// mid-write needs no fsync bookkeeping — any prefix is a valid resume point).
/// What they *cannot* carry is whether the remote file is still the same one,
/// which is the question R5.3 makes resuming conditional on.
///
/// `repo_id` and `filename` are recorded rather than re-derived from the path.
/// `repo_dir_name` maps `owner/repo` to `owner__repo`, and that mapping is not
/// injective — an owner containing `__` reverses wrongly. The scan in
/// [`model_catalog_list_paused`] reads them from here and only falls back to
/// splitting the directory name when a `.part` predates its sidecar.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, Default)]
pub struct PartSidecar {
    pub url: String,
    pub repo_id: String,
    pub filename: String,
    /// `ETag` as the server sent it, weak validator prefix and all. Compared
    /// verbatim: a `W/` prefix that appears or disappears is itself a change.
    #[serde(default)]
    pub etag: Option<String>,
    #[serde(default)]
    pub last_modified: Option<String>,
    /// The whole file's length, so a paused row has a denominator before any
    /// request is made. 0 when the server declared none.
    #[serde(default)]
    pub total_bytes: u64,
}

/// `<file>.gguf.part` → `<file>.gguf.part.json`.
fn sidecar_path(dest: &std::path::Path) -> std::path::PathBuf {
    let mut s = part_path(dest).into_os_string();
    s.push(".json");
    std::path::PathBuf::from(s)
}

async fn write_sidecar(dest: &std::path::Path, sidecar: &PartSidecar) {
    let Ok(text) = serde_json::to_string_pretty(sidecar) else {
        return;
    };
    // Best-effort: a sidecar that fails to write costs the *revalidation* on a
    // later resume, which then restarts from zero. Failing the download over it
    // would trade a working transfer for a bookkeeping file.
    let _ = tokio::fs::write(sidecar_path(dest), text).await;
}

async fn read_sidecar(dest: &std::path::Path) -> Option<PartSidecar> {
    let text = tokio::fs::read_to_string(sidecar_path(dest)).await.ok()?;
    serde_json::from_str(&text).ok()
}

/// Delete the `.part` and its sidecar together (R5.4).
///
/// Together, and in that order: a sidecar left behind without its `.part` would
/// be read by the next scan as a paused download of zero bytes.
async fn discard_part(dest: &std::path::Path) {
    let _ = tokio::fs::remove_file(part_path(dest)).await;
    let _ = tokio::fs::remove_file(sidecar_path(dest)).await;
}

/// What to do with the bytes already on disk once the server has answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeDecision {
    /// The remote file is unchanged and the server honoured the range.
    Append,
    /// Truncate and re-request from byte zero (R5.3).
    RestartFromZero,
}

/// R5.3 — may the bytes in this response be appended to the `.part`?
///
/// Pure, and separated from the request for the reason design §10 gives: getting
/// this wrong does not fail, it silently concatenates two different files into
/// one `.gguf` that llama.cpp then refuses with a checksum error nobody can
/// trace back to here.
///
/// Three ways a resume must restart, and only the first is the one R5.3 names:
///
/// - **The validator changed.** A different `ETag` (or, absent one, a different
///   `Last-Modified`) means the remote file is not the file this prefix came
///   from.
/// - **The server answered `200`, not `206`.** A server that ignores `Range`
///   sends the *whole* body — appending it would duplicate the prefix. This is
///   not hypothetical: plain-file mirrors and some proxies do exactly that.
/// - **`416 Range Not Satisfiable`.** The `.part` is at or past the remote
///   length, so there is nothing to append and the local file is suspect.
///
/// A response carrying no validator at all is *not* a restart: many CDN
/// responses omit both, and refusing to resume from them would make R5 useless
/// against exactly the mirrors that serve the largest files. The size check in
/// [`verify_size`] is the backstop there.
pub fn resume_decision(
    stored: Option<&PartSidecar>,
    status: u16,
    etag: Option<&str>,
    last_modified: Option<&str>,
) -> ResumeDecision {
    if status == 416 || status == 200 {
        return ResumeDecision::RestartFromZero;
    }

    let Some(stored) = stored else {
        // No sidecar: a `.part` from before task 6.1, or one whose sidecar was
        // lost. Nothing to compare against, so the range stands — same reasoning
        // as an absent validator below.
        return ResumeDecision::Append;
    };

    // `ETag` is the stronger validator and wins when either side has one: a
    // server that starts sending an `ETag` where it previously sent only
    // `Last-Modified` has not thereby proved the file is unchanged.
    match (stored.etag.as_deref(), etag) {
        (Some(a), Some(b)) => {
            return if a == b {
                ResumeDecision::Append
            } else {
                ResumeDecision::RestartFromZero
            }
        }
        (Some(_), None) | (None, Some(_)) => return ResumeDecision::RestartFromZero,
        (None, None) => {}
    }

    match (stored.last_modified.as_deref(), last_modified) {
        (Some(a), Some(b)) if a != b => ResumeDecision::RestartFromZero,
        (Some(_), None) | (None, Some(_)) => ResumeDecision::RestartFromZero,
        _ => ResumeDecision::Append,
    }
}

/// Read one response header as a `&str`, dropping non-ASCII values.
fn header_str(
    headers: &reqwest::header::HeaderMap,
    name: reqwest::header::HeaderName,
) -> Option<String> {
    headers.get(name)?.to_str().ok().map(str::to_string)
}

/// Marker threaded through `CatalogError` to distinguish a user cancel from a
/// real failure without adding a variant the frontend would have to render.
/// Cancellation is not an error the user needs told about — they caused it — so
/// it terminates the task at `Cancelled`, not `Error`.
const CANCELLED_SENTINEL: &str = "__zoc_download_cancelled__";

fn is_cancellation(err: &CatalogError) -> bool {
    matches!(err, CatalogError::Unexpected { detail } if detail == CANCELLED_SENTINEL)
}

/// The whole download: acquire a slot, stream every shard, verify, rename (R3).
///
/// The semaphore is acquired **here**, inside the spawned task, not in
/// `download_start`. That is what makes R3.4's queue real: the third concurrent
/// request returns its id immediately and sits in `Queued` where the user can see
/// and cancel it, rather than blocking the invoke until a slot frees.
///
/// Every state change goes through [`advance`], so the sequence this function can
/// produce is exactly the one [`next_download_state`]'s property tests describe.
async fn run_download<R: Runtime>(
    app: AppHandle<R>,
    manager: Arc<DownloadManager>,
    handle: Arc<DownloadHandle>,
    id: String,
    repo_id: String,
    filenames: Vec<String>,
    guard: Arc<NetGuard>,
) {
    // Terminal exit: one transition, one emit, and the handle leaves the map.
    // Removing it last means a `cancel` racing the finish still finds a live
    // handle and sets a flag on a task that is already gone — harmless, and the
    // alternative (remove first) would emit a terminal row for an id the
    // renderer had already been told to forget.
    let finish = |ev: DownloadEvent| {
        advance(&app, &handle, &ev);
        manager.remove(&id);
    };

    let _permit = match manager.slots.acquire().await {
        Ok(p) => p,
        // Only reachable if the semaphore is closed, which nothing does.
        Err(_) => return finish(DownloadEvent::IoError("download queue closed".into())),
    };

    // Cancelled while queued (R3.4): the wait on `slots` is exactly where a user
    // has time to change their mind, so the flag is re-checked after the permit.
    if handle.cancelled() {
        return finish(DownloadEvent::CancelRequested);
    }

    let client = match download_client() {
        Ok(c) => c,
        Err(e) => return finish(DownloadEvent::IoError(format!("{e:?}"))),
    };

    let dir = model_dir(&repo_id);
    let mut aggregate = 0u64;
    // `None` as soon as any shard's server declined to declare a length, because
    // a partial sum is not something the whole-download check can be run against.
    let mut expected_total = Some(0u64);

    for filename in &filenames {
        let url = match download_url(&repo_id, filename) {
            Ok(u) => u,
            Err(e) => return finish(DownloadEvent::IoError(format!("{e:?}"))),
        };
        let dest = dir.join(filename);

        // Resume from whatever is already on disk (R5.3). Keyed off the actual
        // `.part` length rather than a recorded offset, so an abrupt quit
        // mid-write is harmless: any prefix of the file is a valid resume point,
        // which is why no fsync bookkeeping is needed here.
        let offset = tokio::fs::metadata(part_path(&dest))
            .await
            .map(|m| m.len())
            .unwrap_or(0);

        let total_hint = handle.progress.lock().bytes_total;
        let (written, expected) = match stream_to_part(
            &app, &handle, &client, &guard, url, &repo_id, filename, &dest, offset, aggregate,
            total_hint,
        )
        .await
        {
            Ok(pair) => pair,
            Err(e) if is_cancellation(&e) => return finish(DownloadEvent::CancelRequested),
            Err(e) => return finish(DownloadEvent::IoError(format!("{e:?}"))),
        };

        // Per-file guard, distinct from the whole-download check below: a short
        // shard must not be renamed to its final name, because the resume scan
        // would then read it as finished and llama.cpp would load a truncated
        // weight. The `.part` is left exactly where it is (R3.5) — it is both the
        // evidence and a resumable prefix.
        if verify_size(written, expected) == DownloadEvent::SizeMismatch {
            return finish(DownloadEvent::IoError(format!(
                "{filename}: wrote {written} bytes, server declared {}",
                expected.unwrap_or(0)
            )));
        }

        // Renamed per shard, not once at the end, for the same reason: a `.part`
        // surviving a verified shard would be re-downloaded by the resume scan.
        if let Err(e) = tokio::fs::rename(part_path(&dest), &dest).await {
            return finish(DownloadEvent::IoError(format!(
                "renaming {}: {e}",
                dest.display()
            )));
        }
        // The sidecar outlives its `.part` by exactly this long. Left behind, the
        // paused-scan would list a finished shard as resumable (R5.2).
        let _ = tokio::fs::remove_file(sidecar_path(&dest)).await;

        aggregate += written;
        expected_total = match (expected_total, expected) {
            (Some(sum), Some(n)) => Some(sum + n),
            _ => None,
        };
    }

    // R3.5 — the whole download is checked against what the servers declared
    // before it is called Complete. Downloading → Verifying → Complete/Error is
    // the only path into a terminal success, which the state machine's
    // `prop_complete_requires_verification` pins down.
    advance(&app, &handle, &DownloadEvent::StreamClosed);
    {
        let mut p = handle.progress.lock();
        p.bytes_downloaded = aggregate;
        p.bytes_total = expected_total.unwrap_or(aggregate).max(aggregate);
    }
    finish(verify_size(aggregate, expected_total));
}

// ── Download commands (R3.1–R3.3) ─────────────────────────────────────────

/// Begin downloading one GGUF unit; returns its `download_id` (R3.1).
///
/// Returns as soon as the task is registered, before a byte moves — the UI needs
/// the id to render a progress row, and blocking the invoke for the length of a
/// multi-GB download would freeze the webview's command queue.
#[tauri::command]
pub async fn model_catalog_download_start<R: Runtime>(
    app: AppHandle<R>,
    manager: tauri::State<'_, Arc<DownloadManager>>,
    guard: tauri::State<'_, Arc<NetGuard>>,
    repo_id: String,
    filename: String,
    size_bytes: Option<u64>,
) -> Result<String, CatalogError> {
    require_catalog_enabled()?;
    // Both are attacker-controlled from the renderer's perspective and both become
    // path components below, so both are validated before anything else happens.
    validate_repo_id(&repo_id)?;
    validate_gguf_filename(&filename)?;

    start_download(
        app,
        manager,
        guard.inner().clone(),
        repo_id,
        filename,
        size_bytes,
    )
    .await
}

/// Request cancellation (R3.3).
///
/// Sets the flag and returns; the terminal `cancelled` event comes from the
/// download task itself once it notices, which keeps a single writer for the
/// progress row. An unknown id is `Ok`, not an error — cancelling a download that
/// just finished is a race the user cannot avoid, not a mistake.
#[tauri::command]
pub async fn model_catalog_download_cancel(
    manager: tauri::State<'_, Arc<DownloadManager>>,
    download_id: String,
) -> Result<(), CatalogError> {
    if let Some(handle) = manager.get(&download_id) {
        handle
            .cancel
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(())
}

/// The repo's advertised context length, for pre-filling `n_ctx` (R4.3).
///
/// A separate command rather than a field on `CatalogFile`, for two reasons.
/// The value is a property of the *repo*, not of each quantization, so putting
/// it on every row would be the same number repeated N times; and it costs a
/// second Hub request, which R8.1 says to make only when it is actually needed —
/// that is at the moment a download completes and a `LocalModel` is built, not
/// every time someone expands a repo to look at its files.
///
/// `Ok(None)` rather than an error when the repo advertises nothing: most
/// GGUF-only repos carry no `config` block, and R4.3's fallback to
/// `DEFAULT_CONTEXT_WINDOW` is the normal outcome, not a failure.
#[tauri::command]
pub async fn model_catalog_context_length(
    guard: tauri::State<'_, Arc<NetGuard>>,
    repo_id: String,
) -> Result<Option<u32>, CatalogError> {
    require_catalog_enabled()?;
    validate_repo_id(&repo_id)?;
    let body = get_text(&guard, repo_info_url(&repo_id)?, &repo_id).await?;
    Ok(map_context_length(&body))
}

// ── Paused downloads (R5.2–R5.4, tasks 6.2–6.4) ───────────────────────────

/// One interrupted download found on disk (R5.2).
///
/// Mirrors `shared_schema/model_catalog.py::PausedDownload` field for field.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct PausedDownload {
    pub download_id: String,
    pub repo_id: String,
    pub filename: String,
    pub bytes_downloaded: u64,
    pub bytes_total: u64,
}

/// The models root, `~/.zoc-studio/models`.
fn models_root() -> std::path::PathBuf {
    dirs::home_dir()
        .map(|h| h.join(".zoc-studio").join("models"))
        .unwrap_or_else(|| std::path::PathBuf::from(".zoc-studio-models"))
}

/// `owner__repo/[sub/]name.gguf.part` → the row the Downloads list renders (R5.2).
///
/// Pure and path-in, so the scan's mapping is tested without a filesystem.
/// `relative` is the path **below the repo directory**, which for a nested weight
/// is `shards/Model-….gguf.part` rather than a bare leaf — the tree listing walks
/// recursively, so those exist.
///
/// The sidecar is authoritative for `repo_id`/`filename` when present, because
/// `repo_dir_name`'s `/` → `__` substitution is **not reversible**: an owner
/// whose own name contains `__` splits at the wrong place. Only a `.part` with
/// no sidecar falls back to splitting the directory name, and that is a
/// best-effort read of a file predating task 6.1.
fn paused_row(
    dir_name: &str,
    relative: &str,
    on_disk: u64,
    sidecar: Option<&PartSidecar>,
) -> Option<PausedDownload> {
    // `strip_suffix`, not `trim_end_matches`: the latter strips *every* trailing
    // repetition, so `x.gguf.part.part` would come back as `x.gguf` and a row
    // would claim a file that is not the one on disk.
    let filename = relative.strip_suffix(".part")?;
    if !filename.to_ascii_lowercase().ends_with(".gguf") {
        return None;
    }

    let (repo_id, filename) = match sidecar {
        Some(s) if !s.repo_id.is_empty() && !s.filename.is_empty() => {
            (s.repo_id.clone(), s.filename.clone())
        }
        _ => (dir_name.replacen("__", "/", 1), filename.to_string()),
    };

    Some(PausedDownload {
        download_id: download_id(&repo_id, &filename),
        repo_id,
        filename,
        bytes_downloaded: on_disk,
        // 0 when no sidecar recorded a length; the renderer shows a byte count
        // without a percentage rather than inventing a denominator.
        bytes_total: sidecar.map(|s| s.total_bytes).unwrap_or(0),
    })
}

/// One file found under `~/.zoc-studio/models/`.
struct ModelFile {
    /// The repo directory's name, e.g. `owner__repo`.
    repo_dir: String,
    /// Path below that directory, `/`-joined — `m.gguf` or `shards/m.gguf`.
    relative: String,
    path: std::path::PathBuf,
    len: u64,
}

/// Walk every file under the models root (R5.2, R6.1).
///
/// Recursive, because a repo may nest its weights in a subdirectory and the tree
/// listing walks recursively to find them (task 2.3) — a one-level scan would
/// miss a nested `.part` and under-report disk usage for the same repo.
///
/// An explicit stack rather than async recursion, which in Rust needs a boxed
/// future for no benefit here. Depth-bounded to match
/// [`validate_gguf_filename`]'s limit: nothing this module creates goes deeper,
/// so a deeper tree is not ours and not worth descending.
async fn walk_model_files() -> Vec<ModelFile> {
    let root = models_root();
    let mut found = Vec::new();

    let Ok(mut repos) = tokio::fs::read_dir(&root).await else {
        // No models directory yet is the normal first-run state, not an error.
        return found;
    };

    while let Ok(Some(repo)) = repos.next_entry().await {
        let repo_path = repo.path();
        if !repo_path.is_dir() {
            continue;
        }
        let repo_dir = repo.file_name().to_string_lossy().into_owned();

        // (directory to read, its path relative to the repo directory)
        let mut stack = vec![(repo_path, String::new())];
        while let Some((dir, prefix)) = stack.pop() {
            let Ok(mut entries) = tokio::fs::read_dir(&dir).await else {
                continue;
            };
            while let Ok(Some(entry)) = entries.next_entry().await {
                let name = entry.file_name().to_string_lossy().into_owned();
                let relative = if prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{prefix}/{name}")
                };
                // `metadata` follows symlinks; `file_type` from the entry does
                // not. Using the entry's type means a symlink out of the root is
                // neither descended into nor counted as a file.
                let Ok(kind) = entry.file_type().await else {
                    continue;
                };
                if kind.is_dir() {
                    if relative.split('/').count() < 8 {
                        stack.push((entry.path(), relative));
                    }
                } else if kind.is_file() {
                    let len = entry.metadata().await.map(|m| m.len()).unwrap_or(0);
                    found.push(ModelFile {
                        repo_dir: repo_dir.clone(),
                        relative,
                        path: entry.path(),
                        len,
                    });
                }
            }
        }
    }
    found
}

/// Scan `~/.zoc-studio/models/**/*.part` and list what can be resumed (R5.2).
///
/// Called when Settings → Models mounts, **not at app start** — R8.1 is explicit
/// that this feature reaches nothing until the user is looking at it, and while
/// this particular scan is local-only, running it at boot would make the
/// download machinery live on every launch for a user who never opens the tab.
///
/// Deliberately not gated on `catalogEnabled`: bytes already on the user's disk
/// are theirs to see and discard whether or not the catalog may reach the
/// network again. R8.2 guarantees zero *outbound requests*, which this makes
/// none of. Resuming one, which does, is gated.
#[tauri::command]
pub async fn model_catalog_list_paused() -> Result<Vec<PausedDownload>, CatalogError> {
    let mut rows = Vec::new();

    for file in walk_model_files().await {
        if !file.relative.ends_with(".part") {
            continue;
        }
        // The sidecar is keyed to the *final* path, so the `.part` suffix comes
        // off before it is looked up.
        let Some(dest) = file.path.to_str().and_then(|p| p.strip_suffix(".part")) else {
            continue;
        };
        let sidecar = read_sidecar(std::path::Path::new(dest)).await;
        if let Some(row) = paused_row(&file.repo_dir, &file.relative, file.len, sidecar.as_ref()) {
            rows.push(row);
        }
    }

    // Stable order so the list does not reshuffle between mounts — `read_dir`
    // yields in filesystem order, which is not sorted on any platform we ship.
    rows.sort_by(|a, b| a.download_id.cmp(&b.download_id));
    Ok(rows)
}

/// Resume a paused download (R5.3).
///
/// Takes `repo_id`/`filename` rather than the `download_id` design §5 sketched.
/// The id is `<owner>__<repo>/<filename>` and splitting it back apart is the
/// non-injective mapping [`paused_row`] documents — so the caller passes the two
/// values it already holds from the paused row instead of asking this command to
/// guess. Both are re-validated here regardless: they crossed the IPC boundary.
///
/// The work itself is [`model_catalog_download_start`]'s: `run_download` reads
/// the `.part` length as its offset and `stream_to_part` revalidates against the
/// sidecar, so a resume *is* a start that finds bytes already there. That is why
/// there is no second download loop to keep in step with the first.
#[tauri::command]
pub async fn model_catalog_download_resume<R: Runtime>(
    app: AppHandle<R>,
    manager: tauri::State<'_, Arc<DownloadManager>>,
    guard: tauri::State<'_, Arc<NetGuard>>,
    repo_id: String,
    filename: String,
) -> Result<String, CatalogError> {
    require_catalog_enabled()?;
    validate_repo_id(&repo_id)?;
    validate_gguf_filename(&filename)?;

    let dest = model_dir(&repo_id).join(&filename);
    // The recorded total seeds the progress denominator, so a resumed row shows
    // a real percentage from its first emit rather than climbing from zero.
    // The *offset* is not read here: `run_download` reads the `.part` length
    // itself, and a second read would be a second answer to the same question.
    let total = read_sidecar(&dest).await.map(|s| s.total_bytes);

    start_download(
        app,
        manager,
        guard.inner().clone(),
        repo_id,
        filename,
        total,
    )
    .await
}

/// Discard a paused download: delete the `.part` and its sidecar (R5.4).
///
/// Not gated on the toggle, for the same reason as the scan: this only ever
/// deletes local bytes. Refusing to let a user reclaim disk space because they
/// turned the catalog off would be a hostage, not a guardrail.
#[tauri::command]
pub async fn model_catalog_discard_paused(
    repo_id: String,
    filename: String,
) -> Result<(), CatalogError> {
    validate_repo_id(&repo_id)?;
    validate_gguf_filename(&filename)?;
    discard_part(&model_dir(&repo_id).join(&filename)).await;
    Ok(())
}

// ── Disk usage & deletion (R6.1, R6.2, task 5.6) ──────────────────────────

/// Total bytes under `~/.zoc-studio/models/` (R6.1).
///
/// Counts `.part` files too: they occupy the disk the user is being told about,
/// and a number that excluded a half-finished 15 GB download would be the one
/// figure most likely to send someone hunting for missing space.
#[tauri::command]
pub async fn model_catalog_disk_usage() -> Result<u64, CatalogError> {
    Ok(walk_model_files()
        .await
        .iter()
        .fold(0u64, |total, f| total.saturating_add(f.len)))
}

/// Is this path one the catalog owns? (R6.2)
///
/// The trust boundary for [`model_catalog_delete_weights`]. A path the user
/// browsed to by hand is **not** ours to delete — today's manual-browse flow
/// deliberately only forgets the path — so this command deletes only what it
/// downloaded, and "what it downloaded" means "lives under the models root".
///
/// Compared after canonicalizing both sides, so a symlink pointing out of the
/// root cannot borrow its prefix, and `..` cannot walk out of it. A path that
/// does not resolve is refused rather than treated as outside: it may be a
/// dangling symlink whose target is very much inside.
fn is_catalog_owned(path: &std::path::Path) -> bool {
    let Ok(root) = std::fs::canonicalize(models_root()) else {
        return false;
    };
    let Ok(resolved) = std::fs::canonicalize(path) else {
        return false;
    };
    resolved.starts_with(&root) && resolved != root
}

/// Delete downloaded weights from disk (R6.2).
///
/// The counterpart to `Models.tsx`'s existing "forget this path" removal, and
/// deliberately a different verb: a manually-browsed file belongs to the user
/// and is only unregistered, while a catalog download is owned by the app and is
/// really deleted. The confirmation copy says which — see `ModelCatalog.tsx`.
///
/// Refuses silently-out-of-scope paths as an error rather than skipping them: a
/// caller asking to delete something outside the models root has a bug, and
/// reporting it as success would hide it.
#[tauri::command]
pub async fn model_catalog_delete_weights(paths: Vec<String>) -> Result<u64, CatalogError> {
    let mut freed = 0u64;

    for raw in &paths {
        let path = std::path::PathBuf::from(raw);
        if !is_catalog_owned(&path) {
            return Err(CatalogError::Unexpected {
                detail: format!("{raw} is not a catalog-downloaded model; refusing to delete"),
            });
        }

        // Every shard, not just the path the `LocalModel` records: registration
        // stores shard 1 (task 3.6), so deleting only that leaves the other N-1
        // on disk as orphans no UI would ever mention again.
        let Some(dir) = path.parent().map(|p| p.to_path_buf()) else {
            continue;
        };
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();

        for sibling in shard_filenames(&name) {
            let target = dir.join(&sibling);
            // The weight, plus any `.part` and sidecar for the same file. A
            // half-finished shard left behind would be listed as a resumable
            // download of a model the user just deleted.
            for victim in [target.clone(), part_path(&target), sidecar_path(&target)] {
                if let Ok(meta) = tokio::fs::metadata(&victim).await {
                    if tokio::fs::remove_file(&victim).await.is_ok() {
                        freed = freed.saturating_add(meta.len());
                    }
                }
            }
        }

        // Prune the directories this left empty, innermost first, stopping at the
        // models root. `remove_dir` refuses a non-empty directory, so this cannot
        // take another repo's weights with it — and stopping at the root means a
        // last deletion does not remove the directory the next download expects.
        let root = std::fs::canonicalize(models_root()).ok();
        let mut cursor = Some(dir);
        while let Some(current) = cursor {
            if root.as_deref() == Some(current.as_path()) {
                break;
            }
            if tokio::fs::remove_dir(&current).await.is_err() {
                break;
            }
            cursor = current.parent().map(|p| p.to_path_buf());
        }
    }

    Ok(freed)
}

/// Shared body of `download_start` and `download_resume`.
///
/// Extracted so a resume cannot drift from a start: the queueing, the double-
/// start refusal, the shard expansion and the spawned task are all one
/// implementation, and the only difference between the two entry points is where
/// the byte total comes from.
async fn start_download<R: Runtime>(
    app: AppHandle<R>,
    manager: tauri::State<'_, Arc<DownloadManager>>,
    guard: Arc<NetGuard>,
    repo_id: String,
    filename: String,
    size_bytes: Option<u64>,
) -> Result<String, CatalogError> {
    let id = download_id(&repo_id, &filename);
    let initial = DownloadProgress {
        download_id: id.clone(),
        repo_id: repo_id.clone(),
        filename: filename.clone(),
        state: DownloadState::Queued,
        bytes_downloaded: 0,
        // The listing's size is a hint so the bar has a denominator before the
        // first response header arrives; `Content-Length` overrides it.
        bytes_total: size_bytes.unwrap_or(0),
        bytes_per_sec: 0.0,
        eta_seconds: None,
        error: None,
        // Task 3.6 stops at verified files on disk and names this as 4.1's:
        // `model_dir(&repo_id).join(&filenames[0])`. `filename` *is* filenames[0]
        // — the row the user clicked is shard 1 of its own set.
        path: model_dir(&repo_id)
            .join(&filename)
            .to_string_lossy()
            .into_owned(),
    };

    let Some(handle) = manager.register(&id, initial.clone()) else {
        return Err(CatalogError::Unexpected {
            detail: format!("{id} is already downloading"),
        });
    };

    emit_progress(&app, &handle, initial);

    let filenames = shard_filenames(&filename);
    let manager = Arc::clone(&manager);
    tauri::async_runtime::spawn(run_download(
        app,
        manager,
        handle,
        id.clone(),
        repo_id,
        filenames,
        guard,
    ));

    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── Quant + shard parsing (task 2.5, R2.2, R2.3) ──────────────────────

    #[test]
    fn parses_quant_suffix_table() {
        // Both separators, both extension cases, every quant family.
        let cases: &[(&str, Option<&str>)] = &[
            ("Meta-Llama-3-8B-Instruct-Q4_K_M.gguf", Some("Q4_K_M")),
            ("qwen2.5-coder-7b.Q8_0.gguf", Some("Q8_0")),
            ("Model-Q5_K_M.gguf", Some("Q5_K_M")),
            ("Model-Q6_K.GGUF", Some("Q6_K")),
            ("Model-q4_0.gguf", Some("Q4_0")),
            ("Model-IQ2_XS.gguf", Some("IQ2_XS")),
            ("Model-IQ4_NL.gguf", Some("IQ4_NL")),
            ("Model-TQ1_0.gguf", Some("TQ1_0")),
            ("ggml-model-f16.gguf", Some("F16")),
            ("ggml-model-bf16.gguf", Some("BF16")),
            // Unrecognized trailing token is `None`, not a guess (R2.2).
            ("Model-Instruct.gguf", None),
            ("model.gguf", None),
            ("Model-Q4_K_XL.gguf", None),
        ];

        for (filename, expected) in cases {
            let (quant, _, _) = parse_gguf_name(filename);
            assert_eq!(quant.as_deref(), *expected, "quant for {filename:?}");
        }
    }

    #[test]
    fn parses_shard_filenames() {
        // The counter sits where the quant would, so both must come out (R2.3).
        let (quant, index, count) = parse_gguf_name("DeepSeek-R1-Q4_K_M-00001-of-00009.gguf");
        assert_eq!(quant.as_deref(), Some("Q4_K_M"));
        assert_eq!((index, count), (Some(1), Some(9)));

        let (_, index, count) = parse_gguf_name("DeepSeek-R1-Q4_K_M-00007-of-00009.gguf");
        assert_eq!((index, count), (Some(7), Some(9)));

        // Four-digit padding still groups.
        let (_, index, count) = parse_gguf_name("Model-Q4_K_M-0002-of-0003.gguf");
        assert_eq!((index, count), (Some(2), Some(3)));

        // Unsharded stays unsharded.
        let (_, index, count) = parse_gguf_name("Model-Q4_K_M.gguf");
        assert_eq!((index, count), (None, None));
    }

    #[test]
    fn rejects_nonsense_shard_counters() {
        // 0-of-N, index past count, and non-numeric are not shard sets: treating
        // them as one would collapse unrelated files into a single row.
        for filename in [
            "Model-00000-of-00003.gguf",
            "Model-00004-of-00003.gguf",
            "Model-xx-of-00003.gguf",
            "Model-00001-of-zz.gguf",
        ] {
            let (_, index, count) = parse_gguf_name(filename);
            assert_eq!((index, count), (None, None), "{filename:?}");
        }
    }

    // ── Search mapping (task 2.5, R1.4, R1.5) ─────────────────────────────

    /// Saved `/api/models?filter=gguf` response, trimmed to the fields we read.
    /// Inline rather than a fixture file, matching `workspace.rs`'s existing
    /// raw-string payload tests, and no live network in CI.
    const SEARCH_FIXTURE: &str = r#"[
      {
        "id": "bartowski/Meta-Llama-3.1-8B-Instruct-GGUF",
        "author": "bartowski",
        "downloads": 412233,
        "likes": 88,
        "lastModified": "2026-05-02T11:04:19.000Z",
        "gated": false
      },
      {
        "id": "meta-llama/Llama-Guard-3-8B-GGUF",
        "downloads": 9001,
        "likes": 3,
        "lastModified": "2026-04-18T08:00:00.000Z",
        "gated": "manual"
      },
      {
        "id": "someone/tiny-gguf",
        "gated": "auto"
      }
    ]"#;

    #[test]
    fn maps_search_fixture() {
        let results = map_search_results(SEARCH_FIXTURE).expect("fixture parses");
        assert_eq!(results.len(), 3);

        assert_eq!(
            results[0],
            CatalogSearchResult {
                repo_id: "bartowski/Meta-Llama-3.1-8B-Instruct-GGUF".into(),
                author: "bartowski".into(),
                downloads: 412_233,
                likes: 88,
                last_modified: "2026-05-02T11:04:19.000Z".into(),
                gated: false,
            }
        );

        // Absent `author` falls back to the id's owner segment.
        assert_eq!(results[1].author, "meta-llama");
        // Absent counters and timestamp degrade to zero/empty, not a parse error.
        assert_eq!(results[2].downloads, 0);
        assert_eq!(results[2].last_modified, "");
    }

    #[test]
    fn gated_is_a_string_on_the_hub_not_a_bool() {
        // The whole reason `HfGated` is untagged: `"manual"`/`"auto"` are the
        // real wire values, and a `bool` field would fail to parse exactly the
        // repos R1.5 exists to disable.
        let results = map_search_results(SEARCH_FIXTURE).expect("fixture parses");
        assert_eq!(
            results.iter().map(|r| r.gated).collect::<Vec<_>>(),
            vec![false, true, true]
        );
    }

    #[test]
    fn malformed_search_body_is_unexpected_not_a_panic() {
        let err = map_search_results("{ not json").expect_err("must fail");
        assert!(matches!(err, CatalogError::Unexpected { .. }), "{err:?}");
    }

    // ── File listing (task 2.5, R2.1–R2.3) ────────────────────────────────

    /// Saved `/tree/main?recursive=true` response: a plain quant, a 3-shard set,
    /// a nested duplicate shard 1, an LFS pointer whose outer `size` lies, and
    /// non-weight files that must be filtered out.
    const TREE_FIXTURE: &str = r#"[
      { "type": "file", "path": ".gitattributes", "size": 1519 },
      { "type": "file", "path": "README.md", "size": 4210 },
      { "type": "directory", "path": "shards" },
      { "type": "file", "path": "Model-Q4_K_M.gguf", "size": 134,
        "lfs": { "size": 4920000000 } },
      { "type": "file", "path": "Model-Q8_0-00001-of-00003.gguf", "size": 134,
        "lfs": { "size": 3000000000 } },
      { "type": "file", "path": "Model-Q8_0-00002-of-00003.gguf", "size": 134,
        "lfs": { "size": 3000000000 } },
      { "type": "file", "path": "Model-Q8_0-00003-of-00003.gguf", "size": 134,
        "lfs": { "size": 1000000000 } },
      { "type": "file", "path": "shards/Model-Q8_0-00001-of-00003.gguf",
        "size": 500000000 },
      { "type": "file", "path": "tokenizer.json", "size": 9101 }
    ]"#;

    fn no_fit(_: u64) -> Option<FitState> {
        None
    }

    /// A probe result, so a browse verdict can be asked of an exact machine.
    fn machine(
        total: Option<f64>,
        avail: Option<f64>,
        vram: Option<f64>,
    ) -> hardware_probe::HardwareProfile {
        hardware_probe::HardwareProfile {
            system_memory_gb: total,
            available_memory_gb: avail,
            gpu_memory_gb: vram,
            ..hardware_probe::HardwareProfile::default()
        }
    }

    fn gb(n: f64) -> u64 {
        (n * 1_073_741_824.0) as u64
    }

    #[test]
    fn a_browse_verdict_takes_the_best_placement_the_machine_offers() {
        // The machine this was written on: 15 GB of RAM with 6.5 free, and an 11.98 GB card. An 8 GB
        // model needs 10 GB resident — past what is free in RAM, and 1.98 GB clear on the card.
        //
        // The old estimator asked only the CPU-only question and answered `exceeds`, telling the user a
        // model was too large for a machine that runs it. The download they skipped was the right one.
        let host = machine(Some(15.0), Some(6.5), Some(11.98));
        let fit = fit_estimator(&host);
        assert_eq!(
            fit(gb(8.0)),
            Some(FitState::Fits),
            "the card runs this comfortably"
        );

        // Same model, same RAM, no card: now `exceeds` is the honest answer.
        let headless = machine(Some(15.0), Some(6.5), None);
        let cpu_only = fit_estimator(&headless);
        assert_eq!(cpu_only(gb(8.0)), Some(FitState::Exceeds));

        // `best_of` is a ranking, not a boolean: a 9 GB model needs 11.25 GB, which leaves 0.73 GB on
        // the card — inside the tightness floor. `tight` beats the RAM verdict's `exceeds` and is still
        // the warning it should be, rather than being rounded up to `fits`.
        assert_eq!(fit(gb(9.0)), Some(FitState::Tight));
    }

    #[test]
    fn a_model_past_both_pools_still_exceeds() {
        // The guard against the fix becoming optimism: 30 GB needs 37.5 GB resident, which neither
        // 6.5 GB of free RAM nor a 12 GB card can hold. Considering both placements must not invent one.
        let host = machine(Some(15.0), Some(6.5), Some(11.98));
        let fit = fit_estimator(&host);
        assert_eq!(fit(gb(30.0)), Some(FitState::Exceeds));
    }

    #[test]
    fn a_small_model_fits_by_either_route() {
        let host = machine(Some(64.0), Some(40.0), Some(24.0));
        let fit = fit_estimator(&host);
        assert_eq!(fit(gb(4.0)), Some(FitState::Fits));
    }

    #[test]
    fn an_unmeasurable_machine_still_omits_the_badge() {
        // R2.5: no reading at all means no verdict, not an optimistic one. Considering a second
        // placement must not turn a machine we could not measure into one we can answer for.
        let blind = machine(None, None, Some(24.0));
        let fit = fit_estimator(&blind);
        assert_eq!(fit(gb(4.0)), None);
        // …and a zero-size entry is never judged either.
        let host = machine(Some(64.0), Some(40.0), Some(24.0));
        let measured = fit_estimator(&host);
        assert_eq!(measured(0), None);
    }

    #[test]
    fn maps_tree_fixture_collapsing_shards() {
        let files = map_repo_files("acme/Model-GGUF", TREE_FIXTURE, &no_fit).expect("parses");

        // Three units: the nested shard set is its own row, not folded into the
        // top-level one (the grouping key is path-based, not basename-based).
        assert_eq!(files.len(), 3, "{files:#?}");

        // Ascending size (R2.2).
        assert_eq!(files[0].filename, "shards/Model-Q8_0-00001-of-00003.gguf");
        assert_eq!(files[0].size_bytes, 500_000_000);

        assert_eq!(files[1].filename, "Model-Q4_K_M.gguf");
        // `lfs.size` wins over the pointer-file `size` (134 bytes).
        assert_eq!(files[1].size_bytes, 4_920_000_000);
        assert_eq!(files[1].quant.as_deref(), Some("Q4_K_M"));
        assert_eq!((files[1].shard_index, files[1].shard_count), (None, None));

        // The shard set sums to one row that registers shard 1 (R2.3).
        assert_eq!(files[2].filename, "Model-Q8_0-00001-of-00003.gguf");
        assert_eq!(files[2].size_bytes, 7_000_000_000);
        assert_eq!(files[2].quant.as_deref(), Some("Q8_0"));
        assert_eq!(
            (files[2].shard_index, files[2].shard_count),
            (Some(1), Some(3))
        );
    }

    #[test]
    fn non_gguf_and_directories_are_filtered() {
        let files = map_repo_files("acme/Model-GGUF", TREE_FIXTURE, &no_fit).expect("parses");
        assert!(
            files
                .iter()
                .all(|f| f.filename.to_ascii_lowercase().ends_with(".gguf")),
            "{files:#?}"
        );
    }

    #[test]
    fn fit_is_applied_to_the_summed_shard_size() {
        // A per-file estimate would call the shard set "fits" on 3GB when the
        // download is 7GB, which is the whole point of aggregating first (R2.4).
        let seen = std::cell::RefCell::new(Vec::new());
        let record = |n: u64| {
            seen.borrow_mut().push(n);
            Some(FitState::Fits)
        };
        let files = map_repo_files("acme/Model-GGUF", TREE_FIXTURE, &record).expect("parses");

        assert!(files.iter().all(|f| f.fit == Some(FitState::Fits)));
        assert!(
            seen.borrow().contains(&7_000_000_000),
            "fit never saw the summed size: {:?}",
            seen.borrow()
        );
    }

    #[test]
    fn empty_repo_is_an_empty_list_not_an_error() {
        let files = map_repo_files("acme/Empty", "[]", &no_fit).expect("parses");
        assert!(files.is_empty());
    }

    // ── Context length (task 4.2, R4.3) ───────────────────────────────────

    #[test]
    fn reads_the_advertised_context_length() {
        let body = r#"{"id":"Qwen/Qwen2.5-Coder-7B-Instruct",
          "config":{"max_position_embeddings":32768,"model_type":"qwen2"}}"#;
        assert_eq!(map_context_length(body), Some(32_768));
    }

    #[test]
    fn a_gguf_repo_with_no_config_advertises_nothing() {
        // The common case, not an edge one: most GGUF-only repos carry no
        // `config` block, because the config lives inside the GGUF itself.
        // R4.3's fallback to DEFAULT_CONTEXT_WINDOW is the normal outcome.
        assert_eq!(map_context_length(r#"{"id":"bartowski/Model-GGUF"}"#), None);
        assert_eq!(map_context_length(r#"{"id":"a/b","config":{}}"#), None);
    }

    #[test]
    fn an_implausible_context_length_is_ignored_rather_than_passed_on() {
        // llama.cpp allocates the KV cache from this value, so a bad number is
        // an OOM at load time rather than a visibly wrong field in Settings.
        for body in [
            r#"{"config":{"max_position_embeddings":0}}"#,
            r#"{"config":{"max_position_embeddings":16}}"#,
            r#"{"config":{"max_position_embeddings":999999999}}"#,
        ] {
            assert_eq!(map_context_length(body), None, "{body}");
        }
    }

    #[test]
    fn a_malformed_repo_info_body_is_none_not_a_panic() {
        assert_eq!(map_context_length("{ not json"), None);
        assert_eq!(map_context_length(""), None);
    }

    #[test]
    fn repo_info_url_stays_on_the_hub() {
        let url = repo_info_url("acme/Model-GGUF").expect("builds");
        assert_eq!(url.host_str(), Some("huggingface.co"));
        assert_eq!(url.path(), "/api/models/acme/Model-GGUF");
    }

    // ── Repo id validation (trust boundary, R8.3) ─────────────────────────

    #[test]
    fn accepts_real_hub_ids() {
        for id in [
            "bartowski/Meta-Llama-3.1-8B-Instruct-GGUF",
            "Qwen/qwen2.5-coder-7b-instruct-gguf",
            "TheBloke/Mistral-7B-v0.1-GGUF",
            "user_name/model.v2",
        ] {
            assert!(validate_repo_id(id).is_ok(), "{id:?} should be accepted");
        }
    }

    #[test]
    fn rejects_ids_that_could_steer_the_request() {
        for id in [
            "",
            "gpt2",   // no owner segment
            "a/b/c",  // extra path segment
            "/model", // empty owner
            "owner/", // empty name
            "../../etc/passwd",
            "owner/..",
            "owner/.hidden",
            ".hidden/model",
            "owner/model?x=1", // query injection
            "owner/model#frag",
            "owner/model/../../evil",
            "owner@evil.example/model",
            "owner/model%2f..",
            "owner /model", // whitespace
            "owner/mödel",  // non-ASCII
        ] {
            assert!(
                validate_repo_id(id).is_err(),
                "{id:?} must be rejected at the boundary"
            );
        }
    }

    #[test]
    fn rejects_overlong_ids() {
        let long = format!("owner/{}", "a".repeat(MAX_REPO_ID_LEN));
        assert!(validate_repo_id(&long).is_err());
    }

    // ── URL construction (R1.1, R1.2, R8.3) ───────────────────────────────

    #[test]
    fn search_url_omits_an_empty_query() {
        // `search=` would ask the Hub to match the empty string; R1.1 wants the
        // trending list instead.
        for empty in [None, Some(""), Some("   ")] {
            let url = search_url(empty, 25).expect("builds");
            assert!(
                !url.query().unwrap_or_default().contains("search="),
                "{url}"
            );
            assert!(
                url.query().unwrap_or_default().contains("filter=gguf"),
                "{url}"
            );
        }
    }

    #[test]
    fn search_url_encodes_the_query_and_clamps_the_limit() {
        let url = search_url(Some("c++ coder"), 9999).expect("builds");
        let pairs: Vec<(String, String)> = url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        // Decoded round-trip proves the `+` survived encoding rather than being
        // read back as a space.
        assert!(
            pairs.contains(&("search".into(), "c++ coder".into())),
            "{pairs:?}"
        );
        assert!(
            pairs.contains(&("limit".into(), MAX_LIMIT.to_string())),
            "{pairs:?}"
        );
    }

    #[test]
    fn urls_never_leave_huggingface() {
        assert_eq!(
            search_url(Some("x"), 25).unwrap().host_str(),
            Some("huggingface.co")
        );
        let url = repo_files_url("acme/Model-GGUF").expect("builds");
        assert_eq!(url.host_str(), Some("huggingface.co"));
        assert_eq!(url.path(), "/api/models/acme/Model-GGUF/tree/main");
        assert_eq!(url.query(), Some("recursive=true"));
    }

    // ── Error wire shape (R1.4, design §9) ────────────────────────────────

    #[test]
    fn error_kinds_serialize_as_kebab_case_tags() {
        // The frontend switches on `kind`; renaming a variant silently would
        // break it. Same pin as `git.rs`'s `not-a-repository` assertion.
        let cases = [
            (CatalogError::Network { detail: "x".into() }, "network"),
            (
                CatalogError::RateLimited {
                    retry_after_secs: Some(30),
                },
                "rate-limited",
            ),
            (
                CatalogError::NotFound {
                    repo_id: "a/b".into(),
                },
                "not-found",
            ),
            (
                CatalogError::Gated {
                    repo_id: "a/b".into(),
                },
                "gated",
            ),
            (
                CatalogError::Unexpected { detail: "x".into() },
                "unexpected",
            ),
        ];
        for (err, tag) in cases {
            let json = serde_json::to_value(&err).expect("serializes");
            assert_eq!(json["kind"], tag, "{err:?}");
        }
    }

    /// Map an HTTP status to the error kind the frontend switches on (R1.4).
    ///
    /// The status→kind decision inside [`get_text`], lifted out so task 8.3 can
    /// drive every shape the Hub returns without a socket. `get_text` calls this,
    /// so the test is not asserting a parallel copy of the logic.
    #[test]
    fn hub_error_statuses_map_to_the_documented_kinds() {
        // R1.4 / design §9. Each of these is a shape the Hub really returns, and
        // each drives a different affordance: `gated` must not offer a retry,
        // `rate-limited` must offer one but not immediately, `not-found` names
        // the repo so the row can be removed from a stale list.
        let cases: &[(u16, &str)] = &[
            (401, "gated"),
            (403, "gated"),
            (404, "not-found"),
            (429, "rate-limited"),
            (500, "unexpected"),
            (502, "unexpected"),
            (503, "unexpected"),
            (418, "unexpected"),
        ];

        for (status, expected) in cases {
            let err = status_to_error(*status, None, "acme/Model-GGUF");
            let json = serde_json::to_value(&err).expect("serializes");
            assert_eq!(json["kind"], *expected, "status {status}");
        }
    }

    #[test]
    fn a_retry_after_header_is_carried_through() {
        // The one piece of a 429 the user can act on: "try again in 30s" instead
        // of "try again", which invites an immediate second 429.
        let err = status_to_error(429, Some(30), "a/b");
        assert_eq!(
            err,
            CatalogError::RateLimited {
                retry_after_secs: Some(30)
            }
        );
        // Absent or unparseable is `None`, not a fabricated default.
        assert_eq!(
            status_to_error(429, None, "a/b"),
            CatalogError::RateLimited {
                retry_after_secs: None
            }
        );
    }

    #[test]
    fn a_gated_repo_is_named_in_its_error() {
        // The frontend renders "sign-in required" against a specific row, so the
        // repo id has to survive into the payload.
        assert_eq!(
            status_to_error(403, None, "meta-llama/Llama-Guard-3-8B"),
            CatalogError::Gated {
                repo_id: "meta-llama/Llama-Guard-3-8B".to_string()
            }
        );
    }

    #[test]
    fn catalog_file_serializes_with_the_shared_schema_field_names() {
        // `shared_schema/model_catalog.py` is `extra="forbid"`, so a renamed
        // field here is a CI failure there. Pin the names on this side too.
        let json = serde_json::to_value(CatalogFile {
            repo_id: "a/b".into(),
            filename: "m-Q4_K_M.gguf".into(),
            quant: Some("Q4_K_M".into()),
            size_bytes: 1,
            shard_index: None,
            shard_count: None,
            fit: Some(FitState::Tight),
        })
        .expect("serializes");

        assert_eq!(json["repo_id"], "a/b");
        assert_eq!(json["size_bytes"], 1);
        assert!(json["shard_index"].is_null());
        assert_eq!(json["fit"], "tight");
    }

    // ── Download state machine (tasks 3.1, 8.1 — design §4, §10) ──────────

    mod download_state {
        use super::super::*;
        use proptest::prelude::*;

        const ALL_STATES: &[DownloadState] = &[
            DownloadState::Queued,
            DownloadState::Downloading,
            DownloadState::Paused,
            DownloadState::Verifying,
            DownloadState::Complete,
            DownloadState::Cancelled,
            DownloadState::Error,
        ];

        fn any_state() -> impl Strategy<Value = DownloadState> {
            prop::sample::select(ALL_STATES)
        }

        fn any_event() -> impl Strategy<Value = DownloadEvent> {
            prop_oneof![
                any::<u64>().prop_map(|total_bytes| DownloadEvent::Started { total_bytes }),
                any::<u64>().prop_map(|bytes_downloaded| DownloadEvent::Chunk { bytes_downloaded }),
                Just(DownloadEvent::StreamClosed),
                Just(DownloadEvent::SizeMismatch),
                Just(DownloadEvent::SizeVerified),
                Just(DownloadEvent::PauseRequested),
                Just(DownloadEvent::ResumeRequested),
                Just(DownloadEvent::CancelRequested),
                ".{0,16}".prop_map(DownloadEvent::IoError),
            ]
        }

        #[test]
        fn happy_path_reaches_complete() {
            let events = [
                DownloadEvent::Started { total_bytes: 100 },
                DownloadEvent::Chunk {
                    bytes_downloaded: 50,
                },
                DownloadEvent::Chunk {
                    bytes_downloaded: 100,
                },
                DownloadEvent::StreamClosed,
                DownloadEvent::SizeVerified,
            ];
            let end = events
                .iter()
                .fold(DownloadState::default(), next_download_state);
            assert_eq!(end, DownloadState::Complete);
        }

        #[test]
        fn pause_resume_round_trips() {
            let s = next_download_state(
                DownloadState::Queued,
                &DownloadEvent::Started { total_bytes: 1 },
            );
            let s = next_download_state(s, &DownloadEvent::PauseRequested);
            assert_eq!(s, DownloadState::Paused);
            let s = next_download_state(s, &DownloadEvent::ResumeRequested);
            assert_eq!(s, DownloadState::Downloading);
        }

        #[test]
        fn size_mismatch_is_an_error_not_a_completion() {
            // R3.5 — a short file must never be registered as a usable model.
            let s = next_download_state(DownloadState::Verifying, &DownloadEvent::SizeMismatch);
            assert_eq!(s, DownloadState::Error);
        }

        proptest! {
            #![proptest_config(ProptestConfig::with_cases(256))]

            /// Terminal states are absorbing: nothing resurrects a download that
            /// completed, was cancelled, or failed. Without this a late chunk
            /// arriving after a cancel would restart a stream the user stopped.
            #[test]
            fn prop_terminal_states_absorb(
                current in prop::sample::select(&[
                    DownloadState::Complete,
                    DownloadState::Cancelled,
                    DownloadState::Error,
                ][..]),
                ev in any_event(),
            ) {
                prop_assert_eq!(next_download_state(current, &ev), current);
            }

            /// Every transition lands on one of the seven declared states — the
            /// invariant that catches a future arm inventing an eighth.
            #[test]
            fn prop_transitions_stay_in_the_state_set(
                current in any_state(),
                ev in any_event(),
            ) {
                let next = next_download_state(current, &ev);
                prop_assert!(ALL_STATES.contains(&next), "escaped: {:?}", next);
            }

            /// Cancel wins from any non-terminal state (R3.3): the user's stop is
            /// not conditional on which phase the download happens to be in.
            #[test]
            fn prop_cancel_from_any_live_state(current in any_state()) {
                let next = next_download_state(current, &DownloadEvent::CancelRequested);
                let expected = if matches!(
                    current,
                    DownloadState::Complete | DownloadState::Cancelled | DownloadState::Error
                ) {
                    current
                } else {
                    DownloadState::Cancelled
                };
                prop_assert_eq!(next, expected);
            }

            /// An arbitrary event sequence never yields `Complete` without a
            /// verification step: the only edge into it is Verifying+SizeVerified.
            #[test]
            fn prop_complete_requires_verification(
                events in prop::collection::vec(any_event(), 1..=24),
            ) {
                let mut state = DownloadState::default();
                for ev in &events {
                    let prev = state;
                    state = next_download_state(state, ev);
                    if state == DownloadState::Complete && prev != DownloadState::Complete {
                        prop_assert_eq!(prev, DownloadState::Verifying);
                        prop_assert_eq!(ev, &DownloadEvent::SizeVerified);
                    }
                }
            }
        }
    }

    // ── Download plumbing (tasks 3.2–3.6) ─────────────────────────────────

    mod download {
        use super::super::*;
        use proptest::prelude::*;

        #[test]
        fn download_id_is_reconstructible_from_a_part_path() {
            // The property Phase 6.2's startup scan depends on: the id is a pure
            // function of the two path components, so a `.part` found on disk
            // yields the same id the original start produced — no persisted
            // counter, no sidecar read.
            let id = download_id("TheBloke/Llama-2-7B-GGUF", "llama-2-7b.Q4_K_M.gguf");
            assert_eq!(id, "TheBloke__Llama-2-7B-GGUF/llama-2-7b.Q4_K_M.gguf");

            let dir = repo_dir_name("TheBloke/Llama-2-7B-GGUF");
            let rebuilt = format!("{dir}/{}", "llama-2-7b.Q4_K_M.gguf");
            assert_eq!(id, rebuilt);
        }

        #[test]
        fn repo_dir_is_flat_not_nested() {
            assert_eq!(repo_dir_name("owner/model"), "owner__model");
            // A validated id has exactly one slash, so exactly one substitution.
            assert!(!repo_dir_name("owner/model").contains('/'));
        }

        #[test]
        fn model_dir_stays_under_zoc_studio_models() {
            let dir = model_dir("owner/model");
            let s = dir.to_string_lossy().replace('\\', "/");
            assert!(s.contains(".zoc-studio"), "{s}");
            assert!(s.ends_with("models/owner__model"), "{s}");
        }

        // ── Filename validation (trust boundary) ───────────────────────────

        #[test]
        fn accepts_real_gguf_filenames() {
            for name in [
                "llama-2-7b.Q4_K_M.gguf",
                "Meta-Llama-3.1-8B-Instruct-IQ2_XS.gguf",
                "model-00001-of-00009.gguf",
                "Qwen2.5-Coder-7B.BF16.GGUF",
                // A nested weight, which `map_repo_files` really lists: the tree
                // is walked recursively, because a flat listing would report a
                // repo that subdirectories its weights as having no GGUF at all.
                // Rejecting this would show a row and then refuse to download it.
                "shards/Model-Q8_0-00001-of-00003.gguf",
            ] {
                assert!(validate_gguf_filename(name).is_ok(), "should accept {name}");
            }
        }

        #[test]
        fn rejects_filenames_that_could_escape_the_model_dir() {
            // Each of these becomes one or more path components in
            // `model_dir(..).join(..)`, so each is a traversal, an overwrite, or
            // a platform-dependent reading of the same string.
            for name in [
                "",
                "model.bin",
                "model.gguf.exe",
                "../evil.gguf",
                "../../../../etc/passwd.gguf",
                // Traversal *through* an otherwise-legal nested path.
                "shards/../../../etc/passwd.gguf",
                "sub/./model.gguf",
                "sub//model.gguf",
                "sub\\dir\\model.gguf",
                // `join` on an absolute path replaces the base rather than
                // extending it — the one escape here that is silent.
                "/absolute/model.gguf",
                "C:\\windows\\model.gguf",
                "C:/windows/model.gguf",
                ".hidden.gguf",
                "sub/.hidden.gguf",
                "..",
                "model\0.gguf",
                "model.gguf ",
                "a/b/c/d/e/f/g/h/i/deep.gguf",
            ] {
                assert!(
                    validate_gguf_filename(name).is_err(),
                    "should reject {name:?}"
                );
            }
        }

        #[test]
        fn rejects_overlong_filenames() {
            let long = format!("{}.gguf", "a".repeat(300));
            assert!(validate_gguf_filename(&long).is_err());
        }

        proptest! {
            /// Nothing that survives validation can escape the models directory —
            /// the invariant `model_dir(..).join(name)` relies on.
            ///
            /// Asserted against the **resolved** path rather than the string, so a
            /// traversal spelled some way this test did not think of still fails.
            /// `components()` normalises `.` away but keeps `..` as `ParentDir`,
            /// which is exactly the token that would climb out; a joined path that
            /// still starts with the base *and* contains no `ParentDir` cannot
            /// leave it, whatever the intervening segments are.
            ///
            /// The strategy is weighted towards names that *can* pass (a `.gguf`
            /// suffix, and the separators and dots that make a traversal) rather
            /// than fully arbitrary text: `any::<String>()` would spend almost
            /// every case rejected at the extension check, leaving the assertion
            /// body unreached and the property vacuous.
            #[test]
            fn prop_validated_filename_never_escapes(
                name in prop_oneof![
                    r"[a-zA-Z0-9._\-/\\]{0,30}\.gguf",
                    r"[./\\]{1,6}[a-zA-Z0-9._\-]{0,20}\.gguf",
                    r"[a-zA-Z0-9]{1,8}(/[a-zA-Z0-9.]{1,8}){0,3}\.gguf",
                    r".{0,40}",
                ],
            ) {
                if validate_gguf_filename(&name).is_ok() {
                    let base = std::path::Path::new("/base/dir");
                    let joined = base.join(&name);
                    prop_assert!(joined.starts_with(base), "escaped: {:?}", joined);
                    prop_assert!(
                        !joined
                            .components()
                            .any(|c| matches!(c, std::path::Component::ParentDir)),
                        "kept a `..` that could climb out: {:?}",
                        joined
                    );
                    // And it is strictly *inside* the base, not the base itself.
                    prop_assert_ne!(joined.as_path(), base);
                }
            }
        }

        // ── Shard expansion (task 3.6, R2.3) ───────────────────────────────

        #[test]
        fn expands_a_shard_set_from_one_name() {
            let names = shard_filenames("model-00001-of-00003.gguf");
            assert_eq!(
                names,
                vec![
                    "model-00001-of-00003.gguf",
                    "model-00002-of-00003.gguf",
                    "model-00003-of-00003.gguf",
                ]
            );
        }

        #[test]
        fn shard_expansion_preserves_the_padding_width() {
            // A repo that pads to four digits must round-trip, or every generated
            // sibling URL 404s.
            assert_eq!(
                shard_filenames("m-0001-of-0002.gguf"),
                vec!["m-0001-of-0002.gguf", "m-0002-of-0002.gguf"]
            );
        }

        #[test]
        fn a_plain_filename_is_a_one_element_set() {
            // What lets the download loop treat both cases with one code path.
            assert_eq!(
                shard_filenames("llama-2-7b.Q4_K_M.gguf"),
                vec!["llama-2-7b.Q4_K_M.gguf"]
            );
            assert_eq!(shard_filenames("no-extension"), vec!["no-extension"]);
        }

        proptest! {
            /// Expanding shard N of M always yields exactly M names, the Nth of
            /// which is the input. Guards the arithmetic against an off-by-one that
            /// would silently skip the last shard.
            #[test]
            fn prop_expansion_round_trips(index in 1u32..=20, count in 1u32..=20) {
                prop_assume!(index <= count);
                let name = format!("base-{index:05}-of-{count:05}.gguf");
                let names = shard_filenames(&name);
                prop_assert_eq!(names.len(), count as usize);
                prop_assert_eq!(&names[index as usize - 1], &name);
            }
        }

        // ── URL construction (R8.3) ────────────────────────────────────────

        #[test]
        fn download_url_targets_the_resolve_endpoint() {
            let url = download_url("TheBloke/Llama-2-7B-GGUF", "llama-2-7b.Q4_K_M.gguf").unwrap();
            assert_eq!(
                url.as_str(),
                "https://huggingface.co/TheBloke/Llama-2-7B-GGUF/resolve/main/llama-2-7b.Q4_K_M.gguf"
            );
        }

        #[test]
        fn download_url_percent_encodes_the_filename() {
            // `+` must survive as a literal: the Hub serves the file whose name
            // contains a plus, not one containing a space.
            let url = download_url("o/r", "a+b c.gguf").unwrap();
            assert_eq!(url.host_str(), Some("huggingface.co"));
            assert!(url.path().ends_with("/resolve/main/a+b%20c.gguf"), "{url}");
        }

        #[test]
        fn download_urls_never_leave_huggingface() {
            for repo in ["owner/model", "a/b", "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF"] {
                let url = download_url(repo, "m.gguf").unwrap();
                assert_eq!(url.scheme(), "https");
                assert_eq!(url.host_str(), Some("huggingface.co"));
            }
        }

        // ── Redirect host pinning (R8.3, task 7.5) ─────────────────────────

        #[test]
        fn allows_the_hub_and_its_cdn_subdomains() {
            for host in [
                "huggingface.co",
                "HuggingFace.co",
                "cdn-lfs.huggingface.co",
                "cdn-lfs-us-1.hf.co",
                "hf.co",
                "transfer.xethub.hf.co",
                "huggingface.co.", // trailing root dot is the same host
            ] {
                assert!(host_is_allowed(host), "should allow {host}");
            }
        }

        #[test]
        fn rejects_lookalike_redirect_targets() {
            // The bare-`ends_with` holes, spelled out. Each of these would be a
            // redirect off the Hub into an attacker's host.
            for host in [
                "evil.example",
                "huggingface.co.evil.example",
                "evilhuggingface.co",
                "nothf.co",
                "hf.co.evil.example",
                "xethub.hf.co.evil.example",
                "",
                "localhost",
                "127.0.0.1",
            ] {
                assert!(!host_is_allowed(host), "should reject {host}");
            }
        }

        // ── Rate and ETA (R3.1) ────────────────────────────────────────────

        #[test]
        fn rate_and_eta_are_computed_from_elapsed_time() {
            let (rate, eta) = progress_rate(1_000_000, 3_000_000, Duration::from_secs(2));
            assert_eq!(rate, 500_000.0);
            // 2 MB left at 500 KB/s.
            assert_eq!(eta, Some(4.0));
        }

        #[test]
        fn zero_elapsed_is_zero_rate_not_infinity() {
            // The first emit can land in the same instant as the start, and
            // `Infinity` does not survive `serde_json`.
            let (rate, eta) = progress_rate(4096, 1_000_000, Duration::ZERO);
            assert_eq!(rate, 0.0);
            assert_eq!(eta, None);
        }

        #[test]
        fn eta_is_none_when_it_cannot_be_honest() {
            // Unknown total.
            assert_eq!(progress_rate(500, 0, Duration::from_secs(1)).1, None);
            // Total below what we already read — a truncated `Content-Length`.
            assert_eq!(progress_rate(900, 500, Duration::from_secs(1)).1, None);
            // Already complete.
            assert_eq!(progress_rate(500, 500, Duration::from_secs(1)).1, None);
        }

        proptest! {
            /// Rate and ETA are always finite and non-negative, whatever the
            /// inputs. A NaN or an infinity here serializes to `null` and blanks
            /// the renderer's speed column.
            #[test]
            fn prop_rate_is_always_serializable(
                bytes in 0u64..u64::MAX / 2,
                total in 0u64..u64::MAX / 2,
                millis in 0u64..10_000_000,
            ) {
                let (rate, eta) = progress_rate(bytes, total, Duration::from_millis(millis));
                prop_assert!(rate.is_finite() && rate >= 0.0, "rate {rate}");
                if let Some(eta) = eta {
                    prop_assert!(eta.is_finite() && eta >= 0.0, "eta {eta}");
                }
            }
        }

        // ── Emit throttle (R3.1) ───────────────────────────────────────────

        #[test]
        fn throttles_mid_download_emits_to_the_interval() {
            let now = Duration::from_secs(10);
            // First emit always goes out — the row needs to exist.
            assert!(should_emit(None, now, DownloadState::Downloading));
            // 400ms after the last one: suppressed.
            assert!(!should_emit(
                Some(Duration::from_millis(9_700)),
                now,
                DownloadState::Downloading
            ));
            // Exactly 500ms: allowed, so a steady stream emits at 2 Hz rather than
            // 1 Hz on a boundary-aligned clock.
            assert!(should_emit(
                Some(Duration::from_millis(9_500)),
                now,
                DownloadState::Downloading
            ));
        }

        #[test]
        fn terminal_states_bypass_the_throttle() {
            // Otherwise the row sits at 97% forever when the last chunk lands
            // inside the throttle window.
            let just_now = Some(Duration::from_millis(9_999));
            let now = Duration::from_secs(10);
            for state in [
                DownloadState::Complete,
                DownloadState::Cancelled,
                DownloadState::Error,
                DownloadState::Paused,
                DownloadState::Verifying,
            ] {
                assert!(should_emit(just_now, now, state), "{state:?} must emit");
            }
        }

        #[test]
        fn a_non_monotonic_clock_does_not_panic() {
            // `last` ahead of `now`. Saturating rather than underflowing.
            assert!(!should_emit(
                Some(Duration::from_secs(30)),
                Duration::from_secs(10),
                DownloadState::Downloading
            ));
        }

        // ── Size verification (R3.5) ───────────────────────────────────────

        #[test]
        fn matching_size_verifies() {
            assert_eq!(
                verify_size(4_920_000_000, Some(4_920_000_000)),
                DownloadEvent::SizeVerified
            );
        }

        #[test]
        fn short_or_long_body_is_a_mismatch() {
            assert_eq!(
                verify_size(4_919_999_999, Some(4_920_000_000)),
                DownloadEvent::SizeMismatch
            );
            assert_eq!(
                verify_size(4_920_000_001, Some(4_920_000_000)),
                DownloadEvent::SizeMismatch
            );
            // And a mismatch is an `Error`, never a silent success.
            assert_eq!(
                next_download_state(DownloadState::Verifying, &verify_size(1, Some(2))),
                DownloadState::Error
            );
        }

        #[test]
        fn absent_content_length_verifies_rather_than_failing() {
            // A chunked-transfer mirror promised nothing to check against.
            // Failing every such download would be a regression, not a guard.
            assert_eq!(verify_size(123, None), DownloadEvent::SizeVerified);
        }

        // ── Resume header (R5.3) ───────────────────────────────────────────

        #[test]
        fn range_header_is_an_open_ended_suffix_from_the_part_length() {
            // Off-by-one here corrupts a resumed file silently, so the exact
            // string is pinned. A `.part` of N bytes holds indices 0..N-1, so the
            // next byte wanted is N.
            assert_eq!(range_header(0), "bytes=0-");
            assert_eq!(range_header(1), "bytes=1-");
            assert_eq!(range_header(4_920_000_000), "bytes=4920000000-");
        }

        // ── Manager (R3.4) ─────────────────────────────────────────────────

        fn progress(id: &str, state: DownloadState) -> DownloadProgress {
            DownloadProgress {
                download_id: id.to_string(),
                repo_id: "o/r".to_string(),
                filename: "m.gguf".to_string(),
                state,
                bytes_downloaded: 0,
                bytes_total: 0,
                bytes_per_sec: 0.0,
                eta_seconds: None,
                error: None,
                path: "/models/o__r/m.gguf".to_string(),
            }
        }

        #[test]
        fn a_double_start_is_refused_rather_than_overwriting_the_handle() {
            // The race that matters: two invokes for the same file. If the second
            // replaced the first's handle, the running task would poll a cancel
            // flag nobody could reach.
            let mgr = DownloadManager::default();
            let first = mgr.register("id", progress("id", DownloadState::Queued));
            assert!(first.is_some());
            assert!(mgr
                .register("id", progress("id", DownloadState::Queued))
                .is_none());

            // Same handle still reachable by id.
            let got = mgr.get("id").unwrap();
            assert!(Arc::ptr_eq(&got, first.as_ref().unwrap()));
        }

        #[test]
        fn cancel_flag_is_visible_through_the_map() {
            // What `download_cancel` and the streaming loop rely on: the flag the
            // command sets is the one the task polls.
            let mgr = DownloadManager::default();
            let handle = mgr
                .register("id", progress("id", DownloadState::Downloading))
                .unwrap();
            assert!(!handle.cancelled());

            mgr.get("id")
                .unwrap()
                .cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
            assert!(handle.cancelled());
        }

        #[test]
        fn removing_a_download_clears_it_from_the_snapshot() {
            let mgr = DownloadManager::default();
            mgr.register("a", progress("a", DownloadState::Downloading));
            mgr.register("b", progress("b", DownloadState::Queued));
            assert_eq!(mgr.snapshot().len(), 2);
            assert_eq!(mgr.downloading_count(), 1);

            mgr.remove("a");
            assert_eq!(mgr.snapshot().len(), 1);
            assert_eq!(mgr.downloading_count(), 0);
        }

        /// R3.4 / design §10 — at most two downloads stream at once, and the rest
        /// queue rather than being dropped.
        ///
        /// Driven through the real `Semaphore` with the same acquire-inside-the-task
        /// shape `run_download` uses, because the cap is a property of *that*
        /// ordering: acquiring in the command instead would still pass a count
        /// check while destroying the queue.
        #[test]
        fn at_most_two_downloads_stream_concurrently() {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .unwrap();

            rt.block_on(async {
                let mgr = Arc::new(DownloadManager::default());
                let peak = Arc::new(std::sync::atomic::AtomicUsize::new(0));
                let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));

                let mut tasks = Vec::new();
                for i in 0..8 {
                    let id = format!("id{i}");
                    let handle = mgr
                        .register(&id, progress(&id, DownloadState::Queued))
                        .expect("distinct ids all register");
                    let (mgr, peak, live) = (mgr.clone(), peak.clone(), live.clone());

                    tasks.push(tokio::spawn(async move {
                        let _permit = mgr.slots.acquire().await.unwrap();
                        handle.progress.lock().state = DownloadState::Downloading;

                        let now = live.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                        peak.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
                        // Yield across the "stream", so an over-admission has a
                        // window in which to be observed.
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        assert!(
                            mgr.downloading_count() <= MAX_CONCURRENT_DOWNLOADS,
                            "observed {} downloading",
                            mgr.downloading_count()
                        );

                        live.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                        handle.progress.lock().state = DownloadState::Complete;
                        mgr.remove(&id);
                    }));
                }

                for t in tasks {
                    t.await.unwrap();
                }

                assert_eq!(
                    peak.load(std::sync::atomic::Ordering::SeqCst),
                    MAX_CONCURRENT_DOWNLOADS,
                    "the cap should be reached, not just respected"
                );
                assert!(
                    mgr.snapshot().is_empty(),
                    "every download should be cleaned up"
                );
            });
        }

        #[test]
        fn part_path_appends_rather_than_replacing_the_extension() {
            // `.gguf` must stay in the name: Phase 6.2's scan looks for
            // `*.gguf.part`, and `set_extension` would have produced `m.part`.
            let p = part_path(std::path::Path::new("/models/o__r/m.gguf"));
            assert_eq!(p, std::path::Path::new("/models/o__r/m.gguf.part"));
        }

        #[test]
        fn cancellation_sentinel_is_distinguishable_from_a_real_failure() {
            assert!(is_cancellation(&CatalogError::Unexpected {
                detail: CANCELLED_SENTINEL.to_string()
            }));
            assert!(!is_cancellation(&CatalogError::Unexpected {
                detail: "size mismatch".to_string()
            }));
            assert!(!is_cancellation(&CatalogError::Network {
                detail: "reset".to_string()
            }));
        }

        #[test]
        fn progress_serializes_with_the_shared_schema_field_names() {
            // `DownloadProgress` in shared_schema is `extra="forbid"`, so a
            // renamed field here is a drift failure rather than a dropped value.
            let json = serde_json::to_value(progress("id", DownloadState::Downloading)).unwrap();
            let obj = json.as_object().unwrap();
            let mut keys: Vec<_> = obj.keys().map(String::as_str).collect();
            keys.sort_unstable();
            assert_eq!(
                keys,
                [
                    "bytes_downloaded",
                    "bytes_per_sec",
                    "bytes_total",
                    "download_id",
                    "error",
                    "eta_seconds",
                    "filename",
                    "path",
                    "repo_id",
                    "state",
                ]
            );
            assert_eq!(obj["state"], serde_json::json!("downloading"));
        }
    }

    // ── Resume (task 6.5, R5.1–R5.4, design §10) ──────────────────────────

    mod resume {
        use super::super::*;

        fn sidecar(etag: Option<&str>, last_modified: Option<&str>) -> PartSidecar {
            PartSidecar {
                url: "https://huggingface.co/o/r/resolve/main/m.gguf".into(),
                repo_id: "o/r".into(),
                filename: "m.gguf".into(),
                etag: etag.map(str::to_string),
                last_modified: last_modified.map(str::to_string),
                total_bytes: 4_920_000_000,
            }
        }

        #[test]
        fn a_matching_etag_appends() {
            // The happy path R5.3 exists for: same file, resume where we left off.
            // Also the *real* shape: measured against
            // `huggingface.co/.../resolve/main/*.gguf` on 2026-08-17, the Hub's CDN
            // answers with `accept-ranges: bytes`, a strong `ETag` (the file's
            // sha256) and **no** `Last-Modified`, and the ranged retry is a `206`
            // carrying that same `ETag`. So this exact combination is the live
            // resume path and the `Last-Modified` arm below is never reached.
            assert_eq!(
                resume_decision(
                    Some(&sidecar(Some("\"abc\""), None)),
                    206,
                    Some("\"abc\""),
                    None
                ),
                ResumeDecision::Append
            );
        }

        #[test]
        fn a_changed_etag_restarts_from_zero() {
            // The corruption this check exists to prevent: appending the tail of
            // v2 onto the head of v1 produces a file that is the right *length*
            // and the wrong *bytes*, so the size check would pass it.
            assert_eq!(
                resume_decision(
                    Some(&sidecar(Some("\"v1\""), None)),
                    206,
                    Some("\"v2\""),
                    None
                ),
                ResumeDecision::RestartFromZero
            );
        }

        #[test]
        fn last_modified_is_the_fallback_validator() {
            let stored = sidecar(None, Some("Wed, 21 Oct 2026 07:28:00 GMT"));
            assert_eq!(
                resume_decision(
                    Some(&stored),
                    206,
                    None,
                    Some("Wed, 21 Oct 2026 07:28:00 GMT")
                ),
                ResumeDecision::Append
            );
            assert_eq!(
                resume_decision(
                    Some(&stored),
                    206,
                    None,
                    Some("Thu, 22 Oct 2026 07:28:00 GMT")
                ),
                ResumeDecision::RestartFromZero
            );
        }

        #[test]
        fn a_validator_appearing_or_vanishing_restarts() {
            // A server that stops sending the `ETag` it used to send has not
            // thereby proved the file is unchanged — it has stopped answering
            // the question.
            assert_eq!(
                resume_decision(Some(&sidecar(Some("\"abc\""), None)), 206, None, None),
                ResumeDecision::RestartFromZero
            );
            assert_eq!(
                resume_decision(Some(&sidecar(None, None)), 206, Some("\"abc\""), None),
                ResumeDecision::RestartFromZero
            );
        }

        #[test]
        fn etag_outranks_last_modified() {
            // Both present, and they disagree. The strong validator decides, or a
            // CDN with a coarse mtime would wave through a changed file.
            let stored = sidecar(Some("\"v1\""), Some("Wed, 21 Oct 2026 07:28:00 GMT"));
            assert_eq!(
                resume_decision(
                    Some(&stored),
                    206,
                    Some("\"v2\""),
                    Some("Wed, 21 Oct 2026 07:28:00 GMT")
                ),
                ResumeDecision::RestartFromZero
            );
        }

        #[test]
        fn a_200_response_to_a_range_request_restarts() {
            // The trap a header-only check misses entirely: a server that ignores
            // `Range` sends the whole body with a matching `ETag`. Appending it
            // duplicates the prefix — the file ends up longer than it should be
            // and every byte after the offset is wrong.
            assert_eq!(
                resume_decision(
                    Some(&sidecar(Some("\"abc\""), None)),
                    200,
                    Some("\"abc\""),
                    None
                ),
                ResumeDecision::RestartFromZero
            );
        }

        #[test]
        fn a_416_restarts_rather_than_erroring() {
            // The `.part` is at or past the remote length. There is nothing to
            // append, and the local file is the suspect one.
            assert_eq!(
                resume_decision(Some(&sidecar(Some("\"abc\""), None)), 416, None, None),
                ResumeDecision::RestartFromZero
            );
        }

        #[test]
        fn a_part_with_no_sidecar_still_resumes() {
            // A `.part` written before task 6.1, or one whose sidecar was lost.
            // Refusing to resume would restart a 15 GB download to enforce a
            // check we have no data for; the size check is the backstop.
            assert_eq!(
                resume_decision(None, 206, Some("\"abc\""), None),
                ResumeDecision::Append
            );
        }

        #[test]
        fn a_response_with_no_validators_at_all_resumes() {
            // Many CDN responses carry neither header. Treating that as a
            // mismatch would make R5 useless against exactly the mirrors serving
            // the largest files.
            assert_eq!(
                resume_decision(Some(&sidecar(None, None)), 206, None, None),
                ResumeDecision::Append
            );
        }

        #[test]
        fn sidecar_sits_beside_the_part_not_in_place_of_it() {
            let dest = std::path::Path::new("/models/o__r/m.gguf");
            assert_eq!(
                part_path(dest),
                std::path::Path::new("/models/o__r/m.gguf.part")
            );
            assert_eq!(
                sidecar_path(dest),
                std::path::Path::new("/models/o__r/m.gguf.part.json")
            );
        }

        #[test]
        fn sidecar_round_trips_through_json() {
            let stored = sidecar(Some("\"abc\""), Some("Wed, 21 Oct 2026 07:28:00 GMT"));
            let text = serde_json::to_string(&stored).unwrap();
            let read: PartSidecar = serde_json::from_str(&text).unwrap();
            assert_eq!(read, stored);
        }

        #[test]
        fn an_older_sidecar_missing_new_fields_still_parses() {
            // Every added field is `#[serde(default)]`, so a sidecar written by
            // an earlier build resumes instead of being discarded as corrupt.
            let read: PartSidecar = serde_json::from_str(
                r#"{"url":"https://x/y","repo_id":"o/r","filename":"m.gguf"}"#,
            )
            .expect("parses");
            assert_eq!(read.etag, None);
            assert_eq!(read.total_bytes, 0);
        }

        // ── Paused-row mapping (R5.2, task 6.2) ────────────────────────────

        #[test]
        fn a_part_file_becomes_a_resumable_row() {
            let stored = sidecar(Some("\"abc\""), None);
            let row = paused_row("o__r", "m.gguf.part", 1_000, Some(&stored)).expect("is a row");
            assert_eq!(row.repo_id, "o/r");
            assert_eq!(row.filename, "m.gguf");
            assert_eq!(row.bytes_downloaded, 1_000);
            assert_eq!(row.bytes_total, 4_920_000_000);
            // The id has to match what `download_start` would mint, or resuming
            // registers a second row beside the one the user clicked.
            assert_eq!(row.download_id, download_id("o/r", "m.gguf"));
        }

        #[test]
        fn the_sidecar_beats_the_directory_name_for_the_repo_id() {
            // `repo_dir_name` maps `/` → `__` and that is not reversible: an owner
            // whose *own* name contains `__` splits at the wrong place. The
            // sidecar records the id, so the scan does not have to guess.
            let stored = PartSidecar {
                repo_id: "we__ird/model".into(),
                filename: "m.gguf".into(),
                ..sidecar(None, None)
            };
            let dir = repo_dir_name("we__ird/model");
            let row = paused_row(&dir, "m.gguf.part", 5, Some(&stored)).expect("is a row");
            assert_eq!(row.repo_id, "we__ird/model");
            assert_eq!(row.download_id, download_id("we__ird/model", "m.gguf"));

            // Without the sidecar the fallback splits at the first `__` and gets
            // it wrong — which is exactly why the sidecar is authoritative.
            let guessed = paused_row(&dir, "m.gguf.part", 5, None).expect("is a row");
            assert_ne!(guessed.repo_id, "we__ird/model");
        }

        #[test]
        fn non_part_and_non_gguf_entries_are_not_rows() {
            // A finished `.gguf`, a stray sidecar, and a non-weight `.part` must
            // not appear as paused downloads.
            assert!(paused_row("o__r", "m.gguf", 1, None).is_none());
            assert!(paused_row("o__r", "m.gguf.part.json", 1, None).is_none());
            assert!(paused_row("o__r", "notes.txt.part", 1, None).is_none());
        }

        #[test]
        fn a_nested_part_keeps_its_subdirectory_in_the_filename() {
            // The tree listing walks recursively, so `shards/…` is a filename the
            // download really used. A row that dropped the prefix would resume
            // into the wrong directory and re-download from zero.
            let row = paused_row("o__r", "shards/m.gguf.part", 7, None).expect("is a row");
            assert_eq!(row.filename, "shards/m.gguf");
            assert_eq!(row.download_id, download_id("o/r", "shards/m.gguf"));
        }

        #[test]
        fn only_one_part_suffix_is_stripped() {
            // `trim_end_matches` would strip every repetition and claim a row for
            // `x.gguf`, a file that is not the one on disk.
            let row = paused_row("o__r", "m.gguf.part.part", 1, None);
            assert!(row.is_none(), "{row:?}");
        }

        #[test]
        fn a_row_with_no_sidecar_has_no_denominator() {
            // 0 rather than a guess: the renderer shows a byte count without a
            // percentage, which is honest, where a fabricated total would render
            // a progress bar that is simply wrong.
            let row = paused_row("o__r", "m.gguf.part", 900, None).expect("is a row");
            assert_eq!(row.bytes_total, 0);
            assert_eq!(row.bytes_downloaded, 900);
        }

        // ── Deletion boundary (R6.2, task 5.6) ─────────────────────────────

        #[test]
        fn only_paths_under_the_models_root_are_deletable() {
            // The trust boundary that keeps `delete_weights` from being a
            // delete-any-file command. A manually-browsed model living anywhere
            // else on disk belongs to the user, and this command must refuse it.
            assert!(!is_catalog_owned(std::path::Path::new("/etc/passwd")));
            assert!(!is_catalog_owned(std::path::Path::new(
                "/home/someone/models/mine.gguf"
            )));
            // Nonexistent paths are refused rather than assumed outside.
            assert!(!is_catalog_owned(&models_root().join("o__r/absent.gguf")));

            let real = {
                let dir = std::env::temp_dir().join("zoc-catalog-owned-test");
                let _ = std::fs::create_dir_all(&dir);
                let f = dir.join("x.gguf");
                let _ = std::fs::write(&f, b"x");
                f
            };
            // A real file that exists but is outside the root is still refused —
            // proving the check is the *prefix*, not merely "does it resolve".
            assert!(!is_catalog_owned(&real));
            let _ = std::fs::remove_file(&real);
        }

        #[test]
        fn the_models_root_itself_is_not_deletable() {
            // `starts_with` is reflexive, so without the inequality a caller
            // passing the root would delete every model in one call.
            let root = models_root();
            let _ = std::fs::create_dir_all(&root);
            assert!(!is_catalog_owned(&root));
        }
    }

    // ── Network toggle (task 7.3, 7.4 — R8.2, design §9) ──────────────────

    mod toggle {
        use super::super::*;

        #[test]
        fn disabled_is_its_own_error_kind() {
            // The frontend switches on `kind` and must not offer a retry for
            // this one — retrying a setting does not change it.
            let json = serde_json::to_value(CatalogError::Disabled).expect("serializes");
            assert_eq!(json["kind"], "disabled");
        }

        #[test]
        fn the_guard_refuses_before_a_url_exists() {
            // R8.4 asks for *zero outbound requests* when the toggle is off, and
            // the only way to be sure is to return before a client is built. This
            // asserts the seam that guarantees it — the same "assert the argv,
            // don't spawn" style `build_server_args_*` uses.
            //
            // Driven through the pure decision rather than the config file so it
            // does not depend on the developer's `~/.zoc-studio/desktop.json`.
            assert!(matches!(
                require_catalog_enabled_with(false),
                Err(CatalogError::Disabled)
            ));
            assert!(require_catalog_enabled_with(true).is_ok());
        }

        #[test]
        fn the_toggle_defaults_off() {
            // design §11 — opt-in for the first release. A config file written
            // before the field existed must read as off, not as on.
            let cfg: crate::workspace::DesktopConfig = serde_json::from_str(
                r#"{"workspace_root":null,"first_run_done":true,"telemetry_opt_in":false}"#,
            )
            .expect("parses");
            assert!(!cfg.catalog_enabled);
            assert!(!crate::workspace::DesktopConfig::default().catalog_enabled);
        }
    }

    /// The catalog's half of the Offline_Gate — ui-rebuild UR8.1, UR8.6, task 10.4.
    ///
    /// The Hub is the first of the five surfaces 10.4 names, and it is the one with the most
    /// request paths: metadata through [`get_text`], bytes through [`stream_to_part`]. Both are
    /// asserted through the real function rather than through [`require_network`] alone, because
    /// what UR8.1 promises is that *no socket opens* — a gate that is called after the client is
    /// built and the connection is made would satisfy a test of the gate and still leak.
    ///
    /// `stream_to_part` needs an `AppHandle` to emit progress and this crate has no mock-app
    /// harness, so its URL is asserted against the gate directly. That is the one seam here that
    /// is checked one level in from the caller; the download's guard is the first statement of
    /// the function, which is what makes the two equivalent.
    mod offline {
        use super::super::*;

        /// Env-enforced, which is the state the renderer cannot toggle away (UR8.7).
        fn enforced() -> NetGuard {
            NetGuard::from_sources(false, Some("1"))
        }

        #[tokio::test]
        async fn hub_metadata_is_refused_before_a_socket_is_opened() {
            let guard = enforced();
            for url in [
                search_url(Some("gguf"), 5).expect("search url"),
                repo_files_url("owner/model").expect("files url"),
                repo_info_url("owner/model").expect("info url"),
            ] {
                let refused = get_text(&guard, url.clone(), "owner/model").await;
                assert!(
                    matches!(refused, Err(CatalogError::Offline)),
                    "{url} should be refused, got {refused:?}"
                );
            }
        }

        #[tokio::test]
        async fn the_same_request_reaches_the_network_when_offline_mode_is_off() {
            // Without this the test above passes for the wrong reason: every request fails in a
            // sandboxed test process, so `Offline` has to be distinguishable from "could not
            // connect". Port 1 has no listener, so an *allowed* request gets as far as the socket
            // and comes back `Network` — a different variant, from a different line.
            let url = reqwest::Url::parse("http://127.0.0.1:1/api/models").expect("url");
            let reached = get_text(&NetGuard::from_sources(false, None), url, "owner/model").await;
            assert!(
                matches!(reached, Err(CatalogError::Network { .. })),
                "expected a transport failure, got {reached:?}"
            );
        }

        #[test]
        fn the_download_url_is_refused_by_the_same_gate() {
            let url = download_url("owner/model", "model-Q4_K_M.gguf").expect("download url");
            assert!(matches!(
                require_network(&enforced(), url.as_str()),
                Err(CatalogError::Offline)
            ));
        }

        #[test]
        fn a_loopback_mirror_stays_reachable_while_offline() {
            // UR8.2: offline mode blocks egress, not the local machine. A self-hosted mirror on
            // loopback is the case that separates "no network" from "no outbound network".
            assert!(require_network(&enforced(), "http://127.0.0.1:8080/api/models").is_ok());
        }
    }
}
