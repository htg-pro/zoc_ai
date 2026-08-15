# Design — Model_Catalog

Companion to `requirements.md`. Requirement numbers below (`R1`…`R8`) refer to
that document.

## 1. Where this sits in the existing architecture

```
apps/desktop (Rust / Tauri v2)
├── src/llama_server.rs      # UNCHANGED — process supervisor (R7)
├── src/model_catalog.rs     # NEW — search, file listing, download manager
└── src/lib.rs               # +5 command registrations, +1 managed state

apps/frontend (React/TS)
├── src/lib/local-models.ts         # UNCHANGED — LocalModel store (R4.1)
├── src/lib/model-catalog.ts        # NEW — thin invoke() wrapper, mirrors
│                                    #   tauri-bridge.ts's existing pattern
├── src/lib/tauri-bridge.ts         # +5 wrapped invoke calls
└── src/features/settings/sections/
    ├── Models.tsx                  # +1 tab: "Browse catalog"
    └── ModelCatalog.tsx            # NEW — search UI, repo detail, downloads

packages/shared-types
└── python/shared_schema/model_catalog.py   # NEW — Pydantic source of truth,
                                             #   generated to TS per existing
                                             #   packages/shared-types convention
```

No changes to `services/gateway` — Model_Catalog is a desktop-shell concern
(it manages files on the user's disk and talks to Hugging Face), same as
`llama_server.rs` is. The Python agent gateway never needs to know a model came
from the catalog versus a manual browse; it only ever sees a `LocalModel.path`.

## 2. Why the Rust side owns HTTP, not the webview

Two options existed: (a) `fetch()` from the React webview straight to
`huggingface.co`, or (b) proxy everything through Tauri commands backed by
`reqwest`, which is **already a dependency** (`apps/desktop/Cargo.toml`:
`reqwest = { version = "0.12", features = ["rustls-tls", "json"] }`, currently
used for the `/health` polling in `llama_server.rs`).

Chose (b):

- Tauri v2's webview CSP would otherwise need `connect-src` opened to
  `huggingface.co` and its CDN hosts in `tauri.conf.json`, widening the
  attack surface of the _rendered, potentially-remote-content-adjacent_
  webview. Keeping network I/O in the Rust process means **zero CSP changes**.
- Download-to-disk has to happen in Rust anyway (webview `fetch()` can't stream
  multi-GB files to an arbitrary path). Doing search+listing there too means
  one language, one error-handling style, one place that owns "does this
  process talk to the internet" (R8).
- `reqwest`'s existing `rustls-tls` feature is reused as-is; no new TLS stack.

The only new Cargo dependency is **none** — `reqwest`, `serde`, `sha2`, `dirs`,
`tokio`, `chrono` are all already present in `apps/desktop/Cargo.toml`. Streamed
reads use `Response::chunk().await` in a loop (available on the base `reqwest`
build) rather than turning on the `stream` feature — smaller diff, same effect.

## 3. Data model (`packages/shared-types`)

```python
# packages/shared-types/python/shared_schema/model_catalog.py
from pydantic import BaseModel

class CatalogSearchResult(BaseModel):
    repo_id: str            # "Qwen/Qwen2.5-Coder-32B-Instruct-GGUF"
    author: str
    downloads: int
    likes: int
    last_modified: str      # ISO 8601, as returned by the Hub API
    gated: bool              # R1.5

class CatalogFile(BaseModel):
    repo_id: str
    filename: str            # "qwen2.5-coder-32b-instruct-q4_k_m.gguf"
    quant: str | None        # parsed suffix, e.g. "Q4_K_M"; None if unparsed
    size_bytes: int
    shard_index: int | None  # 1-based, for "-00001-of-00004" files (R2.3)
    shard_count: int | None
    fit: str | None          # "fits" | "cpu_only" | "too_large" | None (R2.4/2.5)

class DownloadProgress(BaseModel):
    download_id: str
    repo_id: str
    filename: str
    state: str                # DownloadState, see §4
    bytes_downloaded: int
    bytes_total: int
    bytes_per_sec: float
    eta_seconds: float | None
    error: str | None
```

Generated to `packages/shared-types/ts/model-catalog.ts` by the existing
`generate_ts.py` script — same mechanism `LocalModel`-adjacent shared types
already use, so the Rust struct field names, the generated TS interface, and
the Pydantic model never drift (mirrors the "schema drift is a CI failure"
convention called out in the repo's `README.md`).

## 4. Download state machine (Rust)

Deliberately built the same way `llama_server.rs` built `LlamaState`/
`next_state`: a small enum plus a **pure** transition function that is
property-tested without spawning real I/O, per the precedent in
`llama_server.rs`'s `prop_one_live_process` test.

```rust
// apps/desktop/src/model_catalog.rs

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    Queued,
    Downloading,
    Paused,      // R5.2 — a .part file found at startup, or user-paused
    Verifying,   // R3.5 — size check after the stream closes
    Complete,
    Cancelled,   // R3.3
    Error,
}

pub enum DownloadEvent {
    Started { total_bytes: u64 },
    Chunk { bytes_downloaded: u64 },
    StreamClosed,
    SizeMismatch,
    CancelRequested,
    IoError(String),
}

/// Pure, unit/property-testable — same shape as llama_server.rs::next_state.
pub fn next_download_state(current: DownloadState, ev: &DownloadEvent) -> DownloadState {
    use DownloadState::*;
    match (current, ev) {
        (Queued, DownloadEvent::Started { .. }) => Downloading,
        (Downloading, DownloadEvent::Chunk { .. }) => Downloading,
        (Downloading, DownloadEvent::StreamClosed) => Verifying,
        (Verifying, DownloadEvent::SizeMismatch) => Error,
        (_, DownloadEvent::CancelRequested) => Cancelled,
        (_, DownloadEvent::IoError(_)) => Error,
        (s, _) => s, // absorbing states (Complete/Cancelled/Error) stay put
    }
}
```

`Verifying → Complete` is driven by the caller after `next_download_state`
returns `Verifying` and the size check (R3.5) passes — kept out of the pure
function itself, matching how `llama_server.rs` keeps the _deadline_ check
(a wall-clock read) in the caller and only feeds the _outcome_ into `next_state`.

Concurrency cap (R3.4): a `Semaphore::new(2)` guarding the spawn point, held for
the duration of one download task. Matches the existing `load_lock:
AsyncMutex<()>` idiom in `LlamaServerSupervisor` — one more `tokio::sync`
primitive, same style.

## 5. Tauri commands (additive to `lib.rs`)

```rust
#[tauri::command]
async fn model_catalog_search(query: Option<String>, limit: u32)
    -> Result<Vec<CatalogSearchResult>, String>;               // R1

#[tauri::command]
async fn model_catalog_repo_files(repo_id: String)
    -> Result<Vec<CatalogFile>, String>;                       // R2

#[tauri::command]
async fn model_catalog_download_start<R: Runtime>(
    app: AppHandle<R>,
    mgr: tauri::State<'_, Arc<DownloadManager>>,
    repo_id: String,
    filename: String,           // or Vec<String> for a shard set (R2.3)
) -> Result<String /* download_id */, String>;                 // R3

#[tauri::command]
async fn model_catalog_download_cancel(
    mgr: tauri::State<'_, Arc<DownloadManager>>,
    download_id: String,
) -> Result<(), String>;                                       // R3.3

#[tauri::command]
async fn model_catalog_download_resume<R: Runtime>(
    app: AppHandle<R>,
    mgr: tauri::State<'_, Arc<DownloadManager>>,
    download_id: String,
) -> Result<(), String>;                                       // R5.3

#[tauri::command]
async fn model_catalog_list_paused() -> Result<Vec<PausedDownload>, String>; // R5.2

#[tauri::command]
async fn model_catalog_delete_weights(paths: Vec<String>) -> Result<(), String>; // R6.2
```

`DownloadManager` is a `Mutex<HashMap<String, DownloadHandle>>` keyed by
`download_id` (a UUID), each `DownloadHandle` holding a `CancellationToken`
(the `tokio_util` crate — small, or hand-rolled with an `AtomicBool`, matching
how `llama_server.rs` uses its `generation: AtomicU64` to invalidate stale
work rather than pulling in a new abstraction). Registered as
`app.manage(Arc::new(DownloadManager::default()))` next to the existing
`app.manage(Arc::new(LlamaServerSupervisor::default()))` in `lib.rs`.

Progress is pushed, not polled — `app.emit("modelcatalog://download-progress",
DownloadProgress { .. })` on every chunk batch (throttled to ≥500ms between
emits per `download_id`, same cadence as the 500ms `HEALTH_INTERVAL` already
used for `llamacpp://status`), so the frontend subscribes once with
`listen()` exactly like it already does for llama-server status.

## 6. Hugging Face API surface used

Read-only, three endpoints, no auth for v1 (public repos only, R1.5/Non-Goals):

| Purpose                      | Endpoint                                                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search (R1.2)                | `GET https://huggingface.co/api/models?search=<q>&filter=gguf&sort=downloads&direction=-1&limit=25`                                                        |
| Default/trending list (R1.1) | same endpoint, empty `search`                                                                                                                              |
| Repo file listing (R2.1)     | `GET https://huggingface.co/api/models/{repo_id}?full=true` → `siblings[].rfilename` (sizes need a follow-up HEAD or the `/tree/main` variant — see below) |
| File size before download    | `GET https://huggingface.co/api/models/{repo_id}/tree/main` → per-entry `size`/`lfs.size`                                                                  |
| Actual bytes                 | `GET https://huggingface.co/{repo_id}/resolve/main/{filename}` (redirects to the LFS/Xet CDN; `reqwest` follows redirects by default)                      |

All requests carry a `User-Agent: zoc-ai-desktop/<VERSION>` (reusing the
`VERSION` file already stamped into every manifest by
`scripts/stamp_version.py`) — good citizenship, and it's the header HF's own
docs ask integrators to set.

## 7. Filesystem layout

```
~/.zoc-studio/
├── desktop.json                 # UNCHANGED — LocalModel[] lives here (R4.1)
├── llamacpp-runtime.json        # UNCHANGED
├── logs/
│   └── llama-server.log         # UNCHANGED
└── models/                      # NEW (R3.1, R6.1)
    └── <owner>__<repo>/
        ├── model-q4_k_m.gguf
        ├── model-q5_k_m.gguf.part        # in-progress (R5.1)
        └── model-q5_k_m.gguf.part.json   # {url, etag, total_bytes} (R5.1)
```

Directory name sanitization reuses the same "no path traversal" discipline
`fs_commands.rs` already applies to workspace paths — `owner`/`repo` are
slash-containing HF ids, so they're joined with `__` rather than nested, and
every path component is checked against `..`/absolute-path injection before
any `std::fs` call, exactly as the existing patch-apply code does for
workspace-relative paths.

## 8. Frontend integration

`apps/frontend/src/lib/model-catalog.ts` mirrors the existing
`tauri-bridge.ts` shape (`localModelsGet`, `localModelHardwareFit`, etc.) —
one function per command, `isTauri()` guard, typed via the generated
`shared-types` package:

```ts
export async function searchCatalog(query: string, limit = 25): Promise<CatalogSearchResult[]>;
export async function repoFiles(repoId: string): Promise<CatalogFile[]>;
export async function startDownload(repoId: string, filename: string): Promise<string>;
export function subscribeDownloadProgress(cb: (p: DownloadProgress) => void): () => void;
```

`ModelCatalog.tsx` (new) is added as a second tab inside the existing Models
settings section — not a new top-level settings page — so `Settings → Models`
stays the one place a user thinks about "what can I run." On download
completion (`state === "complete"` in a progress event), it calls the
**existing** `addLocalModel` handler already defined in `Models.tsx` (R4.1),
passing a `LocalModel` built from the `DownloadProgress` + the originating
`CatalogFile`. No new registration path, no new list component for "catalog
models" versus "manual models" — they render in the same `LocalModelsCard`
list, distinguished only by an optional small "downloaded" badge for R6.2's
delete-confirmation copy.

## 9. Error handling & the R8 network toggle

A single `catalogEnabled` boolean, stored the same place today's other
Settings toggles live (Desktop_Core config, not `localStorage`, so it survives
reinstalling the frontend build). When `false`:

- `ModelCatalog.tsx`'s tab is hidden entirely (not just disabled) — R8.2.
- `model_catalog_search`/`repo_files`/`download_start` short-circuit with a
  clear `"catalog disabled in settings"` error at the Rust command boundary
  too, so a stale frontend build can't bypass the toggle — defense in depth,
  same reasoning as validating `.gguf` extension in `validate_gguf` rather
  than trusting the frontend to only ever send `.gguf` paths.

Network/API errors (R1.4) surface as a typed `CatalogError { kind: "network" |
"rate_limited" | "not_found" | "gated", message }` rather than a bare string,
so the frontend can render "retry" only where it makes sense (not for
`gated`).

## 10. Testing plan

- Rust: property tests for `next_download_state` (mirrors
  `prop_one_live_process`/`prop_child_exit_from_active_is_error` in
  `llama_server.rs`) — for any sequence of events, state is always one of the
  seven, `Cancelled`/`Error`/`Complete` are absorbing, at most `2` concurrent
  `Downloading` handles exist.
- Rust: unit tests for the Range-resume header construction and the ETag
  mismatch → restart-from-zero path (R5.3), and for path-sanitization of
  `owner/repo` → directory name.
- Rust: unit tests asserting `model_catalog_*` commands return the
  `"catalog disabled in settings"` error when the toggle is off, without
  making any network call (assert via a mock transport / no live-request
  assertion, same spirit as `build_server_args_*` asserting argv without
  spawning a process).
- Frontend: a `model-catalog.test.ts` alongside the existing
  `local-models-desktop-core.test.ts`, verifying a completed download produces
  a `LocalModel` that round-trips through `isLocalModel` and lands in
  `persistLocalModels` exactly once.
- Manual/QA checklist item: verify a full download → load → chat round-trip
  end-to-end on at least one small (<2GB) public GGUF repo before shipping.

## 11. Rollout

Ship behind the `catalogEnabled` toggle (R8.2), **default off** for the first
release so it's opt-in while the download path gets real-world mileage, then
flip the default once a release cycle passes with no integrity/corruption
reports. This costs nothing extra to build — the toggle is already required by
R8 — it's purely a default-value decision at ship time.

---

## 12. Bundling the llama.cpp engine itself (Requirements 9–13)

Independent of §1–§11 above and can ship in either order — §1–§11
(Model_Catalog) downloads GGUF **weight files**; this section bundles the
**inference engine** that loads them. Recommended order: this section first,
since it fixes the more fundamental gap — verified against `main`, there is
currently no `llama-server` binary anywhere in the shipped app at all
(`llama_server.rs:552` is a bare `Command::new("llama-server")` resolved from
`PATH`; `tauri.conf.json`'s `externalBin` never lists it;
`scripts/stage_dev_binaries.py` never stages it). Model_Catalog's own manual
QA step (tasks.md 8.4) is far more meaningful against a real bundled engine
than a developer's ad-hoc local install.

### 12.1 Submodule, not a vendored copy-paste

```bash
git submodule add https://github.com/<owner>/llama.cpp vendor/llama.cpp
git -C vendor/llama.cpp checkout <pinned-tag-or-sha>
git add .gitmodules vendor/llama.cpp
git commit -m "vendor: pin llama.cpp @ <tag>"
```

If "merge it as a new fork" means patches already live on a fork under your
own account, point the submodule URL at that fork — everything below is
identical either way; the submodule only cares about URL + pinned commit, not
which account owns it. Add upstream as a second remote _inside_ the submodule
so pulling new upstream fixes stays a normal git operation, decoupled from the
outer repo's history:

```bash
git -C vendor/llama.cpp remote add upstream https://github.com/ggml-org/llama.cpp
git -C vendor/llama.cpp fetch upstream
git -C vendor/llama.cpp merge upstream/master   # or cherry-pick a specific fix
```

A submodule (not a subtree, not a raw copy) because: (a) it's the smallest
possible diff against upstream — `git submodule update --remote` _is_ the
entire version-bump workflow (R9.2); (b) `vendor/llama.cpp` keeps its own
`.git`, so cherry-picking one upstream fix without waiting for a tagged
release is a normal in-place `git cherry-pick`; (c) it's the standard shape
for a large C++ dependency sitting next to a Rust/TS monorepo — no reason to
deviate.

### 12.2 Build script — same shape as `stage_dev_binaries.py`

```python
# scripts/build_llamacpp.py (new; called from stage_dev_binaries.py)
LLAMACPP_SRC = ROOT / "vendor" / "llama.cpp"
LLAMACPP_BUILD = ROOT / "target" / "llamacpp-build"   # out of git, out of vendor/

def _pinned_commit() -> str:
    return subprocess.check_output(
        ["git", "-C", str(LLAMACPP_SRC), "rev-parse", "HEAD"], text=True
    ).strip()

def _stage_llama_server(triple: str) -> int:
    suffix = _exe_suffix()
    target = BIN_OUT / f"llama-server-{triple}{suffix}"
    stamp = target.with_suffix(target.suffix + ".commit")
    if target.exists() and stamp.exists() and stamp.read_text().strip() == _pinned_commit():
        print(f"==> llama-server up to date @ {_pinned_commit()[:8]}")
        return 0
    if shutil.which("cmake") is None:
        print("!! cmake not found — https://cmake.org/install", file=sys.stderr)
        return 1
    args = ["-DLLAMA_BUILD_SERVER=ON", "-DCMAKE_BUILD_TYPE=Release"]
    if platform.system() == "Darwin":
        args += ["-DGGML_METAL=ON"]           # R12.1 — free on every supported Mac
    subprocess.check_call(["cmake", "-B", str(LLAMACPP_BUILD), "-S", str(LLAMACPP_SRC), *args])
    subprocess.check_call(["cmake", "--build", str(LLAMACPP_BUILD), "--target", "llama-server", "-j"])
    produced = LLAMACPP_BUILD / "bin" / f"llama-server{suffix}"  # verify against the
    shutil.copy2(produced, target)                                # pinned revision's own
    stamp.write_text(_pinned_commit())                             # CMakeLists output dir
    return 0
```

Staleness keys on the submodule's **pinned commit SHA**, not file mtimes —
unlike the hotpath/agent stagers, a submodule checkout doesn't touch mtimes
the way editing source does, so commit SHA is the only correct signal here.

### 12.3 Sidecar registration — reuse the exact existing pattern

`tauri.conf.json`:

```jsonc
"externalBin": [
  "binaries/zoc-studio-agent",
  "binaries/zoc-studio-agent-runtime",
  "binaries/zoc-studio-hotpath",
  "binaries/llama-server"          // NEW (R11.1)
]
```

`llama_server.rs`'s spawn point (currently the bare `tokio::process::Command`
at line ~552) switches to the `tauri-plugin-shell` sidecar API, mirroring
`sidecar.rs::spawn_once`'s handling of `zoc-studio-agent` line-for-line:

```rust
let shell = app.shell();
match shell.sidecar("llama-server") {
    Ok(cmd) => { /* bundled path (R11.2) */ }
    Err(_) => {
        tracing::warn!("no bundled llama-server sidecar; falling back to PATH (R11.3)");
        // existing tokio::process::Command::new("llama-server") stays here as the fallback
    }
}
```

Everything else in `llamacpp_load` — readiness polling, `next_state`, log
capture, event emission — is untouched; only the spawn call changes. Exact
glue depends on the `tauri-plugin-shell` version already pinned in
`apps/desktop/Cargo.toml` — copy `sidecar.rs::spawn_once`'s pattern rather
than re-deriving it, since it already solved "bundled-sidecar-with-PATH-aware
fallback" once for the agent.

### 12.4 CI (`release.yml`)

Per-OS toolchain install before the existing `make release` step:

| OS      | Add                                                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------- |
| Linux   | `apt-get install -y cmake ninja-build build-essential`                                                  |
| macOS   | `brew install cmake ninja` (Xcode CLT usually pre-present on GH runners)                                |
| Windows | `choco install cmake ninja` (or align with whatever the runner already provides for the Rust/MSVC side) |

Cache `target/llamacpp-build` keyed on the submodule's recorded gitlink SHA —
the single biggest CI-time risk in this whole addition, since a clean
llama.cpp CMake build is minutes even CPU-only. `scripts/verify_zip.py` gets
one more assertion: the unpacked bundle contains `llama-server`(.exe),
extending its existing "fail hard" posture (R13.3).
