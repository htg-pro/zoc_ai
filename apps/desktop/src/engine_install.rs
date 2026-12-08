//! Engine install — download one `llama.cpp` build, verify it, unpack it, and make it selectable.
//!
//! ## The order of operations is the security property
//!
//! Bytes arrive from a public release host, so nothing is trusted until it has been checked, and the
//! checks run in the only order that means anything:
//!
//! 1. **Re-resolve.** The renderer names a build tag and an asset filename. Every fact used to fetch
//!    — the URL, the size, the digest — comes back from `api.github.com` through
//!    [`crate::engine_registry::resolve_asset`], never from the caller. A window that asked for a URL
//!    could otherwise point a verified-looking install anywhere.
//! 2. **Refuse what cannot be verified.** No `sha256` digest, no install. GitHub computes one for
//!    every asset uploaded since June 2025; an older one is listed as unverifiable and stops here.
//! 3. **Download to `.part`.** Never to the install directory: a half-written engine that looks
//!    installed is worse than no engine, and the rename is what makes "installed" mean "complete".
//! 4. **Verify size, then digest.** Size first because it is free and catches the common truncation;
//!    the digest is what actually authenticates the bytes.
//! 5. **Unpack with a path guard.** An archive entry names its own destination, so every one is
//!    resolved against the install directory and refused if it escapes — the `..` in a tarball is the
//!    oldest trick there is, and `tar`'s own guard is backed up by [`safe_join`] rather than trusted
//!    alone.
//! 6. **Publish.** `engine.json` is written last. A directory without it is an interrupted install,
//!    which is what makes recovery a delete rather than a repair.
//!
//! ## What this does not do
//!
//! It does not switch the running engine. `llamacpp_load` resolves the selected build on its next
//! load (`llama_server::resolve_server_binary_with`), so a swap takes effect when the user next
//! loads a model — unloading a resident model to install an engine would be a surprise, and killing
//! a serving process mid-request to hot-swap a binary would be worse.

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::AsyncWriteExt;

use crate::engine_registry::{resolve_asset, Archive, EngineBackend, EngineBuild};
use crate::model_catalog::{progress_rate, should_emit, DownloadState};
use crate::net_guard::NetGuard;

/// The channel the renderer subscribes to, named like `llamacpp://status` and
/// `modelcatalog://download-progress`.
pub const INSTALL_EVENT: &str = "engine://install-progress";

/// No whole-request timeout on the bytes stream, for the reason
/// `model_catalog::download_client` gives: a deadline sized for a metadata response would abort a
/// 390 MB CUDA bundle mid-transfer. `connect_timeout` still bounds the part that can hang silently.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// The stall bound P3 item 19's watchdog is for, spelled as a per-read deadline rather than a task
/// that watches a byte counter.
///
/// `connect_timeout` covers a connection that never opens and the absent whole-request timeout is
/// deliberate, which left one gap between them: a transfer that connects, moves some bytes and then
/// stops. Nothing ever failed — the progress bar simply stopped moving, with a Cancel button as the only
/// way out, and no log line saying why. `read_timeout` resets on every successful read, so a slow
/// connection is unaffected and a dead one becomes an error the install surface already knows how to
/// report.
const READ_STALL_TIMEOUT: Duration = Duration::from_secs(60);

/// A bound on the walk that looks for `llama-server` inside an unpacked archive. The real layouts
/// put it at the root or one level down (`build/bin/`); six is slack, not a guess.
const MAX_SEARCH_DEPTH: usize = 6;

/// Carried as an error and mapped back to the `cancelled` state, so the cancel path does not need a
/// second return channel through every layer. Same trick as `model_catalog`'s cancel sentinel.
const CANCELLED: &str = "engine install was cancelled";

/// Where one install stands. Seven states, one meaning each — the same vocabulary
/// `model_catalog::DownloadState` uses, plus `unpacking`, which a model download has no equivalent
/// of and which is where a slow install spends its last few seconds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallState {
    #[default]
    Queued,
    Downloading,
    /// Size and digest are being checked against what the release promised.
    Verifying,
    Unpacking,
    Complete,
    Cancelled,
    Error,
}

/// One progress row, published on every emit.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct InstallProgress {
    /// The build id — `b10566-vulkan-x64` — which is also the install directory's name.
    pub id: String,
    pub build: String,
    pub asset: String,
    pub state: InstallState,
    pub bytes_downloaded: u64,
    pub bytes_total: u64,
    pub bytes_per_sec: f64,
    pub eta_seconds: Option<f64>,
    pub error: Option<String>,
    /// The `llama-server` this install produced. Set on `complete` and nowhere else: a path published
    /// before the unpack finished would name a file that does not exist yet.
    pub server_path: Option<String>,
}

/// The record written last, and the only thing that makes a directory an installed engine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstalledEngine {
    pub id: String,
    pub build: String,
    pub asset: String,
    pub backend: EngineBackend,
    pub backend_variant: Option<String>,
    /// Absolute path of the unpacked directory.
    pub dir: String,
    /// Absolute path of the `llama-server` inside it — what `llamacpp_load` spawns.
    pub server_path: String,
    /// The digest that was verified, kept so a later audit can re-check the archive it came from.
    pub sha256: String,
    pub size_bytes: u64,
    /// RFC 3339, from the same clock `provenance.rs` stamps with.
    pub installed_at: String,
}

/// `~/.zoc-studio/engines`, beside `models/` — the same fallback `model_catalog::model_dir` takes on
/// a machine with no home directory.
pub fn engine_root() -> PathBuf {
    dirs::home_dir()
        .map(|home| home.join(".zoc-studio").join("engines"))
        .unwrap_or_else(|| PathBuf::from(".zoc-studio-engines"))
}

/// Staging for in-flight archives. Inside the engine root rather than the system temp directory, so a
/// 390 MB download cannot fail on a small `/tmp` and a resumable `.part` survives a reboot.
fn staging_dir() -> PathBuf {
    engine_root().join(".downloads")
}

/// Refuse an id that is not one [`crate::engine_registry::build_id`] could have produced.
///
/// A trust boundary, and the reason it is not "sanitize and continue": the id becomes a directory
/// name under the engine root and is joined to it. Anything with a separator, a dot-segment or a
/// drive letter is refused outright rather than escaped, because there is no legitimate id that
/// contains one — every character of a real id comes from an asset name the release grammar admitted.
pub fn validate_engine_id(id: &str) -> Result<(), String> {
    let shaped = !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && !id.contains("..")
        && !id.starts_with('.');
    if shaped {
        Ok(())
    } else {
        Err(format!("not an engine id: {id:?}"))
    }
}

/// Resolve one archive entry against the install directory, or refuse it.
///
/// The zip-slip guard, and the reason it exists in this repo rather than being left to the `tar`
/// crate: an archive entry names its own destination, the archive comes off the public internet, and
/// `../../../.ssh/authorized_keys` is a legal thing to write inside a tarball. Every component is
/// inspected — `..`, a root, a Windows prefix and a backslash-bearing segment are all refused rather
/// than normalised, because there is no llama.cpp asset that legitimately contains one.
pub fn safe_join(base: &Path, entry: &Path) -> Result<PathBuf, String> {
    let refuse = || {
        Err(format!(
            "archive entry escapes the install directory: {}",
            entry.display()
        ))
    };
    let mut out = base.to_path_buf();
    for component in entry.components() {
        match component {
            // `./bin/llama-server` is an ordinary way for a tarball to spell a path.
            Component::CurDir => {}
            Component::Normal(part) => {
                let text = part.to_string_lossy();
                // A backslash is a separator on Windows and a filename byte on Unix, so one segment
                // here means two different paths on the two platforms.
                if text.contains('\\') || text.contains(':') || text.is_empty() {
                    return refuse();
                }
                out.push(part);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return refuse(),
        }
    }
    // Backstop for a platform whose parse disagrees with the loop above. `starts_with` is a
    // component-wise comparison, not a string prefix, so `/engines/b1-x` cannot pass for `/engines/b1`.
    if !out.starts_with(base) || out == base {
        return refuse();
    }
    Ok(out)
}

/// SHA-256 of a file, read in 1 MiB blocks so a 390 MB archive is not held in memory.
///
/// Blocking on purpose: the caller runs it inside `spawn_blocking`, which is where a CPU-bound read
/// of a few hundred megabytes belongs — hashing on the async runtime would stall every other task.
pub fn sha256_file(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("opening {} to hash it: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("reading {}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .fold(String::new(), |mut acc, byte| {
            use std::fmt::Write;
            let _ = write!(acc, "{byte:02x}");
            acc
        }))
}

/// Unpack a verified `.tar.gz` into `dest`, one guarded entry at a time.
///
/// `Archive::unpack` would be one line, and it is not used: it honours the archive's own permission
/// bits and creates its links, and this archive is a download. Permissions are dropped (the engine is
/// chmod'ed deliberately afterwards), and links are skipped — a symlink's target is attacker-supplied
/// text, and llama.cpp's bundles carry their shared objects as real files.
fn extract_tar_gz(archive: &Path, dest: &Path) -> Result<usize, String> {
    let file =
        std::fs::File::open(archive).map_err(|e| format!("opening {}: {e}", archive.display()))?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(file));
    tar.set_preserve_permissions(false);
    tar.set_preserve_mtime(false);
    tar.set_unpack_xattrs(false);
    tar.set_overwrite(true);

    let mut files = 0_usize;
    for entry in tar
        .entries()
        .map_err(|e| format!("reading {}: {e}", archive.display()))?
    {
        let mut entry = entry.map_err(|e| format!("reading an archive entry: {e}"))?;
        let relative = entry
            .path()
            .map_err(|e| format!("an archive entry has no usable path: {e}"))?
            .to_path_buf();
        let target = safe_join(dest, &relative)?;

        match entry.header().entry_type() {
            tar::EntryType::Directory => {
                std::fs::create_dir_all(&target)
                    .map_err(|e| format!("creating {}: {e}", target.display()))?;
            }
            tar::EntryType::Regular | tar::EntryType::Continuous | tar::EntryType::GNUSparse => {
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("creating {}: {e}", parent.display()))?;
                }
                entry
                    .unpack(&target)
                    .map_err(|e| format!("writing {}: {e}", target.display()))?;
                files += 1;
            }
            // Symlinks, hard links, devices, fifos: skipped, not refused. Refusing would fail the
            // whole install over an entry nothing needs.
            _ => continue,
        }
    }
    Ok(files)
}

/// Unpack a verified `.zip`. Windows only, because that is the only platform the release zips are for.
///
/// ponytail: shells out to `tar.exe` (bsdtar, shipped with Windows since 10 1803), which reads zip —
/// so the `zip` crate stays out of the dependency list for one archive format on one platform. The
/// ceiling is that extraction safety is then bsdtar's rather than [`safe_join`]'s. Upgrade path:
/// `zip = "4"` (already in `Cargo.lock` via the updater plugin) if a Windows without bsdtar appears,
/// or if the guard needs to be ours.
fn extract_zip(archive: &Path, dest: &Path) -> Result<usize, String> {
    if !cfg!(windows) {
        return Err(
            "zip archives are the Windows builds; this platform's builds are .tar.gz".to_string(),
        );
    }
    std::fs::create_dir_all(dest).map_err(|e| format!("creating {}: {e}", dest.display()))?;
    let status = std::process::Command::new("tar")
        .arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(dest)
        .status()
        .map_err(|e| format!("running tar to unpack the archive: {e}"))?;
    if !status.success() {
        return Err(format!("tar refused the archive ({status})"));
    }
    Ok(count_files(dest, 0))
}

/// Files under `dir`, so an unpack that produced nothing can be reported as such.
fn count_files(dir: &Path, depth: usize) -> usize {
    if depth > MAX_SEARCH_DEPTH {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => count_files(&entry.path(), depth + 1),
            Ok(kind) if kind.is_file() => 1,
            _ => 0,
        })
        .sum()
}

fn extract(archive: &Path, dest: &Path, kind: Archive) -> Result<usize, String> {
    let files = match kind {
        Archive::TarGz => extract_tar_gz(archive, dest)?,
        Archive::Zip => extract_zip(archive, dest)?,
    };
    if files == 0 {
        return Err("the archive unpacked to nothing".to_string());
    }
    Ok(files)
}

/// Find `llama-server` in an unpacked tree.
///
/// A search rather than a fixed path: the bundles put it at the root on some platforms and under
/// `build/bin/` on others, and a hardcoded layout would break on the first release that moves it. The
/// depth bound stops a pathological archive turning this into an unbounded walk.
pub fn find_server_binary(dir: &Path) -> Option<PathBuf> {
    let wanted = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    find_named(dir, wanted, 0)
}

fn find_named(dir: &Path, name: &str, depth: usize) -> Option<PathBuf> {
    if depth > MAX_SEARCH_DEPTH {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirectories = Vec::new();
    // Files first, across the whole level, so a match at this depth wins over one below it.
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => subdirectories.push(path),
            Ok(kind) if kind.is_file() => {
                if path.file_name().is_some_and(|found| found == name) {
                    return Some(path);
                }
            }
            _ => {}
        }
    }
    subdirectories
        .into_iter()
        .find_map(|child| find_named(&child, name, depth + 1))
}

/// Make the unpacked `llama-server` executable.
///
/// Necessary because [`extract_tar_gz`] deliberately drops the archive's permission bits: the mode a
/// downloaded tarball asks for is not a mode to honour, but the binary still has to run, so the one
/// bit it needs is set here explicitly rather than inherited.
fn make_executable(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(path)
            .map_err(|e| format!("reading {}: {e}", path.display()))?
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(path, permissions)
            .map_err(|e| format!("chmod {}: {e}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

// ── One install at a time ─────────────────────────────────────────────────

/// The in-flight install's shared state. `AtomicBool` for cancellation, polled between chunks — the
/// same choice `model_catalog::DownloadHandle` makes, for the same reason.
#[derive(Debug)]
pub struct InstallHandle {
    id: String,
    cancel: AtomicBool,
    progress: Mutex<InstallProgress>,
}

impl InstallHandle {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

/// One slot, not a queue.
///
/// A second concurrent engine install has no use: they are 16–390 MB each, only one can be selected,
/// and two downloads sharing a link make both slower. The model catalog allows two because a user
/// legitimately wants several models; an engine is a single choice.
#[derive(Default)]
pub struct EngineInstaller {
    active: Mutex<Option<Arc<InstallHandle>>>,
}

impl EngineInstaller {
    fn begin(&self, initial: InstallProgress) -> Result<Arc<InstallHandle>, String> {
        let mut slot = self.active.lock();
        if let Some(existing) = slot.as_ref() {
            return Err(format!(
                "an engine install is already running ({})",
                existing.id
            ));
        }
        let handle = Arc::new(InstallHandle {
            id: initial.id.clone(),
            cancel: AtomicBool::new(false),
            progress: Mutex::new(initial),
        });
        *slot = Some(Arc::clone(&handle));
        Ok(handle)
    }

    fn end(&self) {
        *self.active.lock() = None;
    }

    /// Ask the running install to stop. `false` when there is nothing to cancel, which the renderer
    /// treats as "already finished" rather than an error.
    pub fn cancel(&self) -> bool {
        match self.active.lock().as_ref() {
            Some(handle) => {
                handle.cancel.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }

    /// The last published row, so a window that opened mid-install has something to draw.
    pub fn snapshot(&self) -> Option<InstallProgress> {
        self.active
            .lock()
            .as_ref()
            .map(|handle| handle.progress.lock().clone())
    }
}

/// Cache the row on the handle and publish it. A closed window is a normal way for the emit to fail
/// and must not abort the install — the same tolerance `llama_server.rs` shows its status emits.
fn publish<R: Runtime>(app: &AppHandle<R>, handle: &InstallHandle, next: InstallProgress) {
    *handle.progress.lock() = next.clone();
    let _ = app.emit(INSTALL_EVENT, next);
}

/// Move to `state`, and stop claiming a transfer rate once there is no transfer.
fn set_state<R: Runtime>(
    app: &AppHandle<R>,
    handle: &InstallHandle,
    state: InstallState,
    error: Option<String>,
) {
    let mut next = handle.progress.lock().clone();
    next.state = state;
    if error.is_some() {
        next.error = error;
    }
    if state != InstallState::Downloading {
        next.bytes_per_sec = 0.0;
        next.eta_seconds = None;
    }
    publish(app, handle, next);
}

/// Bytes client. No whole-request timeout (see [`CONNECT_TIMEOUT`]) and a redirect policy pinned to
/// the release hosts, because `browser_download_url` 302s to a CDN and an open redirect policy would
/// follow that hop anywhere.
fn download_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_STALL_TIMEOUT)
        .user_agent(concat!("zoc-ai-desktop/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 {
                return attempt.error("too many redirects");
            }
            match attempt.url().host_str() {
                Some(host) if crate::engine_registry::host_is_allowed(host) => attempt.follow(),
                _ => attempt.stop(),
            }
        }))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// Stream the asset to `<staging>/<asset>.part`, emitting throttled progress.
///
/// No resume, deliberately: the model catalog's resume machinery is validated by an ETag sidecar and a
/// revalidation decision before a single byte is appended, and an engine archive is between 11 and
/// 390 MB — a re-download costs a minute where getting resume validation subtly wrong costs a corrupt
/// binary. A stale `.part` is discarded rather than appended to.
/// ponytail: no resume for engine archives; add the sidecar dance if someone installs a 4 GB bundle
/// over a metered link.
async fn download_archive<R: Runtime>(
    app: &AppHandle<R>,
    handle: &InstallHandle,
    guard: &NetGuard,
    build: &EngineBuild,
    part: &Path,
) -> Result<u64, String> {
    crate::engine_registry::require_engine_host(guard, &build.url)?;
    if let Some(parent) = part.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("creating {}: {e}", parent.display()))?;
    }

    let response = download_client()?
        .get(&build.url)
        .send()
        .await
        .map_err(|e| format!("download request failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("the release host answered {}", status.as_u16()));
    }

    // The release API already told us the size, so a body that declares a different one is refused
    // before a byte is written rather than after the digest fails. Cheap, and it names the real fault.
    if let Some(declared) = response.content_length() {
        if declared != build.size_bytes {
            return Err(format!(
                "{} declares {declared} bytes; the release lists {}",
                build.asset, build.size_bytes
            ));
        }
    }

    let mut file = tokio::fs::File::create(part)
        .await
        .map_err(|e| format!("creating {}: {e}", part.display()))?;
    let started = Instant::now();
    let mut written = 0_u64;
    let mut last_emit: Option<Duration> = None;
    let mut response = response;

    set_state(app, handle, InstallState::Downloading, None);
    loop {
        if handle.cancelled() {
            return Err(CANCELLED.to_string());
        }
        let chunk = response
            .chunk()
            .await
            .map_err(|e| format!("stream interrupted: {e}"))?;
        let Some(chunk) = chunk else { break };
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("writing {}: {e}", part.display()))?;
        written += chunk.len() as u64;

        let elapsed = started.elapsed();
        if should_emit(last_emit, elapsed, DownloadState::Downloading) {
            last_emit = Some(elapsed);
            let (rate, eta) = progress_rate(written, build.size_bytes, elapsed);
            let mut next = handle.progress.lock().clone();
            next.bytes_downloaded = written;
            next.bytes_per_sec = rate;
            next.eta_seconds = eta;
            publish(app, handle, next);
        }
    }

    // Buffered writes are not durable until flushed, and the digest check reads this file back — a
    // short final write would otherwise look like a corrupt download.
    file.flush()
        .await
        .map_err(|e| format!("flushing {}: {e}", part.display()))?;
    drop(file);
    Ok(written)
}

// ── Verify, unpack, publish ───────────────────────────────────────────────

/// Everything after the digest matched: unpack, locate the binary, mark it executable, record it.
///
/// Blocking, and called inside `spawn_blocking` — a 1 GB extraction on the async runtime would stall
/// every other task. `verified_sha256` is stored, not re-checked: the caller has already compared it,
/// and hashing 390 MB twice to reach the same conclusion is a minute of a user's time for nothing.
fn unpack_and_record(
    build: &EngineBuild,
    part: &Path,
    verified_sha256: &str,
) -> Result<InstalledEngine, String> {
    let dir = engine_root().join(&build.id);
    // A previous attempt's tree is removed rather than unpacked over: a half-extracted directory plus
    // a fresh archive is how a file from build A survives inside an install labelled B.
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("clearing {}: {e}", dir.display()))?;
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    extract(part, &dir, build.archive)?;

    let server = find_server_binary(&dir).ok_or_else(|| {
        format!(
            "{} unpacked without a llama-server binary in it",
            build.asset
        )
    })?;
    make_executable(&server)?;

    let record = InstalledEngine {
        id: build.id.clone(),
        build: build.build.clone(),
        asset: build.asset.clone(),
        backend: build.backend,
        backend_variant: build.backend_variant.clone(),
        dir: dir.to_string_lossy().to_string(),
        server_path: server.to_string_lossy().to_string(),
        sha256: verified_sha256.to_string(),
        size_bytes: build.size_bytes,
        installed_at: chrono::Utc::now().to_rfc3339(),
    };
    // Written last: a directory with no `engine.json` is an interrupted install, and that is what makes
    // `installed_engines` a listing of complete installs rather than a list of directories.
    let json = serde_json::to_string_pretty(&record)
        .map_err(|e| format!("serializing the engine record: {e}"))?;
    std::fs::write(dir.join(RECORD_NAME), json)
        .map_err(|e| format!("writing {}: {e}", dir.join(RECORD_NAME).display()))?;
    // The archive has done its job; keeping 390 MB "in case" is 390 MB of nobody's.
    let _ = std::fs::remove_file(part);
    Ok(record)
}

/// The filename that makes a directory an installed engine.
const RECORD_NAME: &str = "engine.json";

// ── What is on disk ───────────────────────────────────────────────────────

/// Every **complete** install under the engine root, newest first.
///
/// Two checks before a record is returned, and both are about the fact that this list decides what
/// gets spawned: the binary it names must exist, and it must live under the engine root. `engine.json`
/// is an ordinary file that any process could write, and a record pointing at `/bin/sh` must not turn
/// into a `llama-server` the supervisor launches.
pub fn installed_engines() -> Vec<InstalledEngine> {
    installed_engines_in(&engine_root())
}

/// The same listing against a named root, so the two guards above are testable without a `$HOME`.
/// Split for the reason `workspace::write_config_at` is.
pub fn installed_engines_in(root: &Path) -> Vec<InstalledEngine> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut found: Vec<InstalledEngine> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let text = std::fs::read_to_string(entry.path().join(RECORD_NAME)).ok()?;
            let record: InstalledEngine = serde_json::from_str(&text).ok()?;
            let server = Path::new(&record.server_path);
            (server.starts_with(root) && server.is_file()).then_some(record)
        })
        .collect();
    found.sort_by(|a, b| b.installed_at.cmp(&a.installed_at));
    found
}

/// The install the next `llamacpp_load` will use, or `None` for the bundled sidecar.
///
/// Resolved through [`installed_engines`] rather than straight from the config string, so a selection
/// whose directory was deleted behind the app's back reads as "not installed" and the loader falls
/// back to the bundle instead of failing to spawn a missing path.
pub fn selected_engine() -> Option<InstalledEngine> {
    let id = crate::workspace::load_config().engine_selected?;
    installed_engines().into_iter().find(|entry| entry.id == id)
}

/// What the Runtime page draws without touching the network.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct EngineInventory {
    pub root: String,
    pub installed: Vec<InstalledEngine>,
    /// The selected id, even when its directory is gone — the page says "missing" rather than
    /// silently showing the bundle as selected.
    pub selected: Option<String>,
    /// A live install, so a reopened window rejoins a download in progress.
    pub active: Option<InstallProgress>,
}

// ── Commands ──────────────────────────────────────────────────────────────

/// The installed engines and the current selection. Local only: no request, so the Runtime page can
/// draw this on mount without breaking design §11's local-first rule.
#[tauri::command]
pub fn engine_inventory(installer: tauri::State<'_, Arc<EngineInstaller>>) -> EngineInventory {
    EngineInventory {
        root: engine_root().to_string_lossy().to_string(),
        installed: installed_engines(),
        selected: crate::workspace::load_config().engine_selected,
        active: installer.snapshot(),
    }
}

/// Choose which engine the next model load spawns. `None` returns to the bundled sidecar.
///
/// Refuses an id that is not installed, rather than storing it and failing at load time: a selection
/// that cannot be honoured is a setting that lies, and the Runtime page has no way to show that.
#[tauri::command]
pub fn engine_select(id: Option<String>) -> Result<Option<String>, String> {
    if let Some(id) = id.as_deref() {
        validate_engine_id(id)?;
        if !installed_engines().iter().any(|entry| entry.id == id) {
            return Err(format!("no installed engine with id {id:?}"));
        }
    }
    let mut config = crate::workspace::load_config();
    config.engine_selected = id.clone();
    crate::workspace::write_config(&config)?;
    Ok(id)
}

/// Delete an installed engine's directory, and drop the selection if it was the one selected.
///
/// ponytail: no check for "is this engine currently serving". On Unix the running process keeps its
/// deleted inode and goes on answering until the next unload; on Windows the delete fails with a
/// sharing violation the user reads. Upgrade path: take `LlamaPool` state here and refuse while the
/// resident model's `binary_path` is inside this directory.
#[tauri::command]
pub fn engine_uninstall(id: String) -> Result<(), String> {
    validate_engine_id(&id)?;
    let root = engine_root();
    let dir = root.join(&id);
    // The id is validated above, so this is a backstop rather than the guard — the same doubling
    // `safe_join` does, and for the same reason: this call deletes a tree.
    if !dir.starts_with(&root) || dir == root {
        return Err(format!("refusing to delete {}", dir.display()));
    }
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("deleting {}: {e}", dir.display()))?;
    }
    let mut config = crate::workspace::load_config();
    if config.engine_selected.as_deref() == Some(id.as_str()) {
        config.engine_selected = None;
        crate::workspace::write_config(&config)?;
    }
    Ok(())
}

/// Stop the running install. `false` when there was none.
#[tauri::command]
pub fn engine_install_cancel(installer: tauri::State<'_, Arc<EngineInstaller>>) -> bool {
    installer.cancel()
}

/// Download, verify and unpack one build — the whole feature, in the order the module header sets out.
///
/// `build` and `asset` are the only inputs, and neither is used to reach the network directly: the URL,
/// the size and the digest are re-resolved from the release API, so a renderer cannot aim this at a
/// host of its own choosing. The command awaits the install and returns the record; progress arrives
/// on `engine://install-progress` in the meantime.
#[tauri::command]
pub async fn engine_install<R: Runtime>(
    app: AppHandle<R>,
    installer: tauri::State<'_, Arc<EngineInstaller>>,
    guard: tauri::State<'_, Arc<NetGuard>>,
    build: String,
    asset: String,
) -> Result<InstalledEngine, String> {
    let guard = Arc::clone(&guard);
    let resolved = resolve_asset(&guard, &build, &asset).await?;
    // Step 2 of the header's order: no digest, no install. Checked before the handle is registered, so
    // an unverifiable build never even shows a progress row.
    let expected = resolved.sha256.clone().ok_or_else(|| {
        format!(
            "{} has no published SHA-256, so it cannot be verified and will not be installed",
            resolved.asset
        )
    })?;

    let handle = installer.begin(InstallProgress {
        id: resolved.id.clone(),
        build: resolved.build.clone(),
        asset: resolved.asset.clone(),
        state: InstallState::Queued,
        bytes_downloaded: 0,
        // A real denominator from the first frame: the release API states the size, so the bar never
        // has to guess or wait for a `Content-Length`.
        bytes_total: resolved.size_bytes,
        bytes_per_sec: 0.0,
        eta_seconds: None,
        error: None,
        server_path: None,
    })?;

    let part = staging_dir().join(format!("{}.part", resolved.id));
    let outcome = install_now(&app, &handle, &guard, &resolved, &part, &expected).await;
    installer.end();

    match outcome {
        Ok(record) => {
            let mut next = handle.progress.lock().clone();
            next.state = InstallState::Complete;
            next.bytes_downloaded = record.size_bytes;
            next.bytes_per_sec = 0.0;
            next.eta_seconds = None;
            next.server_path = Some(record.server_path.clone());
            publish(&app, &handle, next);
            Ok(record)
        }
        Err(error) => {
            // A cancel is not a failure, and the renderer's row must not turn red for one.
            let cancelled = error == CANCELLED;
            let _ = tokio::fs::remove_file(&part).await;
            set_state(
                &app,
                &handle,
                if cancelled {
                    InstallState::Cancelled
                } else {
                    InstallState::Error
                },
                Some(error.clone()),
            );
            Err(error)
        }
    }
}

/// The three phases, so [`engine_install`] can own the terminal states and this can own the sequence.
async fn install_now<R: Runtime>(
    app: &AppHandle<R>,
    handle: &InstallHandle,
    guard: &NetGuard,
    build: &EngineBuild,
    part: &Path,
    expected_sha256: &str,
) -> Result<InstalledEngine, String> {
    let written = download_archive(app, handle, guard, build, part).await?;
    // The size the release stated, checked exactly. `model_catalog::verify_size` tolerates a missing
    // `Content-Length` because the Hub does not always send one; here the number came from the API
    // alongside the digest, so a mismatch is a fault rather than an unknown.
    if written != build.size_bytes {
        return Err(format!(
            "{} downloaded {written} bytes; the release lists {}",
            build.asset, build.size_bytes
        ));
    }
    if handle.cancelled() {
        return Err(CANCELLED.to_string());
    }

    set_state(app, handle, InstallState::Verifying, None);
    let to_hash = part.to_path_buf();
    let digest = tokio::task::spawn_blocking(move || sha256_file(&to_hash))
        .await
        .map_err(|e| format!("hashing the archive failed to run: {e}"))??;
    if digest != expected_sha256 {
        // The bytes are wrong, so they do not get to stay on disk and be mistaken for a resumable
        // download later.
        let _ = tokio::fs::remove_file(part).await;
        return Err(format!(
            "{} failed its checksum: the release lists {expected_sha256}, the download hashed to {digest}",
            build.asset
        ));
    }
    if handle.cancelled() {
        return Err(CANCELLED.to_string());
    }

    set_state(app, handle, InstallState::Unpacking, None);
    let (build, to_unpack, verified) = (
        build.clone(),
        part.to_path_buf(),
        expected_sha256.to_string(),
    );
    tokio::task::spawn_blocking(move || unpack_and_record(&build, &to_unpack, &verified))
        .await
        .map_err(|e| format!("unpacking failed to run: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_join_refuses_every_way_out_of_the_install_directory() {
        let base = Path::new("/engines/b10566-vulkan-x64");
        // The ordinary shapes a tarball uses.
        assert_eq!(
            safe_join(base, Path::new("build/bin/llama-server")).unwrap(),
            base.join("build/bin/llama-server")
        );
        assert_eq!(
            safe_join(base, Path::new("./llama-server")).unwrap(),
            base.join("llama-server")
        );

        for entry in [
            "../escaped",
            "../../etc/passwd",
            "build/../../escaped",
            "/etc/passwd",
            // A Windows path inside a tarball extracted on Unix: one component here, two paths there.
            "..\\escaped",
            "build\\bin\\llama-server",
            "C:/windows/system32/evil.dll",
            // Nothing at all: `dest` itself is not an entry to write.
            ".",
            "",
        ] {
            assert!(
                safe_join(base, Path::new(entry)).is_err(),
                "{entry:?} should be refused"
            );
        }
    }

    #[test]
    fn hashes_a_file_the_way_the_release_does() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("archive");
        std::fs::write(&path, b"abc").unwrap();
        // The published SHA-256 of "abc" — a fixed vector, so a swapped hasher or a byte-order slip in
        // the hex encoding fails here rather than against a live download.
        assert_eq!(
            sha256_file(&path).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // Every byte is two lowercase hex digits, including a leading zero.
        assert_eq!(sha256_file(&path).unwrap().len(), 64);
    }

    #[test]
    fn engine_ids_that_could_become_a_path_are_refused() {
        assert!(validate_engine_id("b10566-cuda-12.4-x64").is_ok());
        assert!(validate_engine_id("b1-cpu-arm64").is_ok());
        for bad in [
            "",
            "..",
            "../../etc",
            "b10566/../x",
            "b10566/cuda",
            "b10566\\cuda",
            ".hidden",
            "C:x",
            "engine id",
            &"b".repeat(65),
        ] {
            assert!(
                validate_engine_id(bad).is_err(),
                "{bad:?} should be refused"
            );
        }
    }

    /// Build a `.tar.gz` with the layout a release bundle has, plus whatever extra entries a test
    /// wants. Returns the archive path.
    fn write_tarball(dir: &Path, extra: &[(&str, &[u8])]) -> PathBuf {
        let archive = dir.join("bundle.tar.gz");
        let file = std::fs::File::create(&archive).unwrap();
        let encoder = flate2::write::GzEncoder::new(file, flate2::Compression::fast());
        let mut builder = tar::Builder::new(encoder);
        let entries: Vec<(&str, &[u8])> = [
            ("build/bin/llama-server", b"#!/bin/false\n" as &[u8]),
            ("build/bin/libggml.so", b"elf" as &[u8]),
            ("README.md", b"read me" as &[u8]),
        ]
        .into_iter()
        .chain(extra.iter().copied())
        .collect();
        for (name, body) in entries {
            let mut header = tar::Header::new_gnu();
            // Written through the raw GNU name field rather than `set_path`, because one of the callers
            // needs an entry whose path a well-behaved writer would refuse to produce — which is exactly
            // the entry the extractor has to refuse to consume.
            {
                let gnu = header.as_gnu_mut().unwrap();
                let bytes = name.as_bytes();
                gnu.name[..bytes.len()].copy_from_slice(bytes);
            }
            header.set_size(body.len() as u64);
            header.set_entry_type(tar::EntryType::Regular);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append(&header, body).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
        archive
    }

    #[test]
    fn unpacks_a_release_bundle_and_finds_the_server_in_it() {
        let dir = tempfile::tempdir().unwrap();
        let archive = write_tarball(dir.path(), &[]);
        let dest = dir.path().join("install");

        let files = extract(&archive, &dest, Archive::TarGz).unwrap();
        assert_eq!(files, 3);
        assert_eq!(
            std::fs::read_to_string(dest.join("README.md")).unwrap(),
            "read me"
        );

        // The binary is two levels down, which is why resolution is a search and not a fixed path.
        let server = find_server_binary(&dest).unwrap();
        assert_eq!(server, dest.join("build/bin/llama-server"));

        // And it is executable afterwards, because the extractor deliberately dropped the archive's
        // own mode bits.
        make_executable(&server).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&server).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o755);
        }
    }

    #[test]
    fn refuses_an_archive_that_writes_outside_its_install_directory() {
        let dir = tempfile::tempdir().unwrap();
        // The oldest trick in archive extraction, and the reason `safe_join` is not left to the tar
        // crate: a `..` entry that lands beside the install directory instead of inside it.
        let archive = write_tarball(dir.path(), &[("../pwned.txt", b"owned")]);
        let dest = dir.path().join("install");

        let error = extract(&archive, &dest, Archive::TarGz).unwrap_err();
        assert!(error.contains("escapes the install directory"), "{error}");
        // Nothing was written where the entry asked, and that is the assertion that matters — an error
        // returned after the file landed would be a report, not a defence.
        assert!(!dir.path().join("pwned.txt").exists());
    }

    #[test]
    fn an_archive_with_no_files_is_an_error_rather_than_an_empty_install() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("empty.tar.gz");
        let encoder = flate2::write::GzEncoder::new(
            std::fs::File::create(&archive).unwrap(),
            flate2::Compression::fast(),
        );
        tar::Builder::new(encoder)
            .into_inner()
            .unwrap()
            .finish()
            .unwrap();

        let error = extract(&archive, &dir.path().join("install"), Archive::TarGz).unwrap_err();
        assert!(error.contains("unpacked to nothing"), "{error}");
    }

    #[test]
    fn a_zip_is_refused_off_windows_rather_than_half_handled() {
        if cfg!(windows) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let error = extract(
            &dir.path().join("nothing.zip"),
            &dir.path().join("install"),
            Archive::Zip,
        )
        .unwrap_err();
        assert!(error.contains("Windows"), "{error}");
    }

    /// Write one `engine.json` under `root/<id>/`, with `server_path` pointed wherever the caller says.
    fn write_record(root: &Path, id: &str, server_path: &Path, installed_at: &str) {
        let dir = root.join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let record = InstalledEngine {
            id: id.to_string(),
            build: "b10566".to_string(),
            asset: format!("llama-b10566-bin-ubuntu-{id}.tar.gz"),
            backend: EngineBackend::Vulkan,
            backend_variant: None,
            dir: dir.to_string_lossy().to_string(),
            server_path: server_path.to_string_lossy().to_string(),
            sha256: "0".repeat(64),
            size_bytes: 33_296_263,
            installed_at: installed_at.to_string(),
        };
        std::fs::write(
            dir.join(RECORD_NAME),
            serde_json::to_string(&record).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn lists_only_complete_installs_whose_binary_is_inside_the_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        // A good install: record present, binary present, inside the root.
        let good = root.join("b10566-vulkan-x64").join("llama-server");
        std::fs::create_dir_all(good.parent().unwrap()).unwrap();
        std::fs::write(&good, b"elf").unwrap();
        write_record(root, "b10566-vulkan-x64", &good, "2026-08-21T10:00:00Z");

        // An interrupted install: a directory with no record at all.
        std::fs::create_dir_all(root.join("b10500-cpu-x64")).unwrap();

        // A record whose binary is gone — a directory someone emptied by hand.
        write_record(
            root,
            "b10400-vulkan-x64",
            &root.join("b10400-vulkan-x64").join("llama-server"),
            "2026-08-01T10:00:00Z",
        );

        // A record pointing at a binary outside the root. `engine.json` is an ordinary file that any
        // process can write, and this list decides what gets spawned — so this one must not be listed.
        let outside = dir.path().parent().unwrap().join("sh");
        std::fs::write(&outside, b"elf").ok();
        write_record(root, "b10300-cpu-x64", &outside, "2026-09-01T10:00:00Z");

        let listed = installed_engines_in(root);
        assert_eq!(
            listed.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec!["b10566-vulkan-x64"]
        );
        let _ = std::fs::remove_file(outside);
    }

    #[test]
    fn a_missing_engine_root_lists_nothing_rather_than_failing() {
        // The first-run state: nobody has installed an engine, so there is no directory to read.
        let dir = tempfile::tempdir().unwrap();
        assert!(installed_engines_in(&dir.path().join("absent")).is_empty());
    }

    #[test]
    fn newest_install_is_listed_first() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for (id, when) in [
            ("b10400-vulkan-x64", "2026-08-01T10:00:00Z"),
            ("b10566-vulkan-x64", "2026-08-21T10:00:00Z"),
            ("b10500-vulkan-x64", "2026-08-10T10:00:00Z"),
        ] {
            let server = root.join(id).join("llama-server");
            std::fs::create_dir_all(server.parent().unwrap()).unwrap();
            std::fs::write(&server, b"elf").unwrap();
            write_record(root, id, &server, when);
        }
        let listed = installed_engines_in(root);
        assert_eq!(
            listed.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec![
                "b10566-vulkan-x64",
                "b10500-vulkan-x64",
                "b10400-vulkan-x64"
            ]
        );
    }

    #[test]
    fn one_install_at_a_time_and_cancel_reaches_it() {
        let installer = EngineInstaller::default();
        let row = |id: &str| InstallProgress {
            id: id.to_string(),
            build: "b10566".to_string(),
            asset: "llama-b10566-bin-ubuntu-vulkan-x64.tar.gz".to_string(),
            state: InstallState::Queued,
            bytes_downloaded: 0,
            bytes_total: 33_296_263,
            bytes_per_sec: 0.0,
            eta_seconds: None,
            error: None,
            server_path: None,
        };

        // Nothing running: nothing to cancel, and that is not an error the renderer should show.
        assert!(!installer.cancel());
        assert!(installer.snapshot().is_none());

        let handle = installer.begin(row("b10566-vulkan-x64")).unwrap();
        // The second one is refused rather than queued — two 390 MB downloads over one link make both
        // slower and only one engine can be selected.
        let refused = installer.begin(row("b10566-cpu-x64")).unwrap_err();
        assert!(refused.contains("already running"), "{refused}");

        // A live row is readable, so a window opened mid-install has something to draw.
        assert_eq!(installer.snapshot().unwrap().bytes_total, 33_296_263);
        assert!(!handle.cancelled());
        assert!(installer.cancel());
        assert!(handle.cancelled());

        installer.end();
        assert!(installer.snapshot().is_none());
        assert!(installer.begin(row("b10566-cpu-x64")).is_ok());
    }

    #[test]
    fn the_search_for_the_server_is_bounded_and_prefers_the_shallowest() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // Two candidates: one at depth 2, one at the root. The root one wins, so a bundle that ships a
        // second copy under `tools/` cannot be the one that gets spawned.
        let deep = root.join("build").join("bin");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("llama-server"), b"elf").unwrap();
        let shallow = root.join("llama-server");
        std::fs::write(&shallow, b"elf").unwrap();
        assert_eq!(find_server_binary(root).unwrap(), shallow);

        // Deeper than the bound: not found, rather than an unbounded walk.
        let mut nested = root.join("a");
        for part in ["b", "c", "d", "e", "f", "g", "h"] {
            nested = nested.join(part);
        }
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("llama-server"), b"elf").unwrap();
        assert_eq!(
            find_server_binary(&root.join("a")),
            None,
            "the walk must stop at MAX_SEARCH_DEPTH"
        );
    }
}
