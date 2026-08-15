# Requirements — Model_Catalog (LM Studio–style search & download for llama.cpp)

**Feature slug:** `model-catalog`
**Repo:** htg-pro/zoc_ai (Zoc AI, v0.0.2)
**Status of base system this builds on (verified against `main`, 2026-08-08):**

- `apps/desktop/src/llama_server.rs` — `LlamaServerSupervisor` already owns the full
  `llama-server` process lifecycle: 4-state machine (`Stopped | Starting | Ready | Error`),
  500ms health polling, per-model `readiness_deadline_secs` override (default 120s,
  300s recommended for 70B Q4 cold loads), bounded 100-line log tail, one-live-process
  guarantee via `load_lock` + generation counter. **This does not change.**
- `apps/frontend/src/lib/local-models.ts` — `LocalModel[]` is persisted through
  Desktop_Core (`~/.zoc-studio/desktop.json`, `local_models_get`/`local_models_set`),
  with a `localStorage` cache/migration fallback. **This is the single source of
  truth the new feature must write into — not a parallel store.**
- `apps/frontend/src/features/settings/sections/Models.tsx` — the _only_ way to add a
  model today is `LocalModelsCard`'s "Browse" button (`tauri-plugin-dialog`), which
  requires the user to have already downloaded a `.gguf` file some other way and
  copied it to disk. There is no in-app discovery, search, or download of models.
- `crates/hardware-probe` + `localModelHardwareFit` — already computes a fit verdict
  (VRAM headroom) for a given path + `n_gpu_layers`. **Reused, not rebuilt.**
- `apps/agent-runtime/src/providers/*` — an unrelated, already-shipped "discover
  models" flow for _cloud_ providers (Groq etc., keyed by API key). Do not conflate
  this with Model_Catalog; Model_Catalog is local-weights-only (Hugging Face GGUF).

**Gap this feature closes:** Zoc AI advertises itself as "llama.cpp-powered,
local-first" but offers zero discovery — a brand-new user has a working inference
engine and no way to get a model into it short of leaving the app. This is the
single biggest gap versus LM Studio / Ollama / Jan.

**Second, more fundamental gap (verified, closed by Requirements 9-13 below):**
`llama_server.rs:552` spawns the engine with a bare
`tokio::process::Command::new("llama-server")` — resolved from the OS `PATH`.
`apps/desktop/tauri.conf.json`'s `externalBin` list ships only
`zoc-studio-agent`, `zoc-studio-agent-runtime`, and `zoc-studio-hotpath`.
`scripts/stage_dev_binaries.py` stages those same three and never touches
`llama-server`. There is no `vendor/`, `third_party/`, or submodule anywhere in
the repo pointing at `ggml-org/llama.cpp`. **In plain terms: llama.cpp is not
actually built or bundled anywhere in this project today.** A fresh install
cannot run a local model until the user separately installs `llama-server` and
puts it on `PATH` themselves — which contradicts "shipped as a Tauri v2 binary."
Requirements 9-13 close this by vendoring llama.cpp source into the repo and
building/bundling the real binary, so Requirements 1-8 (the search/download UI)
have a real, self-contained engine underneath them.

---

## Requirement 1 — Search the Hugging Face GGUF catalog

**User story:** As a Zoc AI user with no local models yet, I want to search for
models by name (e.g. "qwen coder", "llama 3.1 8b") from inside Settings → Models,
so that I don't have to leave the app to find a GGUF file.

**Acceptance criteria**

1. WHEN the user opens Settings → Models → the new "Browse catalog" tab THEN
   Model_Catalog SHALL display a search box and, before any query is typed, a
   default list of trending/most-downloaded GGUF repos (`sort=downloads`).
2. WHEN the user types a query and pauses for 400ms (debounced) THEN Model_Catalog
   SHALL query the Hugging Face Hub API (`GET /api/models?search=<q>&filter=gguf&full=false&limit=25`)
   and render results within the same panel, replacing the default list.
3. WHEN a search returns zero results THEN Model_Catalog SHALL show an explicit
   "no matches" state, never a blank panel.
4. WHEN the Hugging Face API call fails (network error, timeout, 5xx) THEN
   Model_Catalog SHALL show a retryable inline error and SHALL NOT crash or block
   the rest of the Models settings page.
5. WHEN a result repo is `gated` (per the Hub API's `gated` field) THEN
   Model_Catalog SHALL mark it "Gated — sign-in required" and SHALL disable its
   download action rather than attempting an unauthenticated download that will
   fail partway through. (Gated/authenticated downloads are out of scope for v1 —
   see Non-Goals.)
6. Each result row SHALL show: repo id (`owner/name`), download count, like count,
   and last-modified date, matching the density of the existing `LocalModelsCard`
   rows so the two lists feel like one system.

## Requirement 2 — Inspect a model's available quantizations before downloading

**User story:** As a user who found a model repo, I want to see which `.gguf`
quantization files it actually offers and how big each one is, so I can pick the
one that fits my machine instead of guessing.

**Acceptance criteria**

1. WHEN the user selects a search result THEN Model_Catalog SHALL fetch that repo's
   file listing (`GET /api/models/{repo_id}?blobs=false&full=true`, reading
   `siblings[]`) and list every file matching `*.gguf`.
2. WHEN the file listing includes multiple quantizations of the same base model
   (e.g. `Q4_K_M`, `Q5_K_M`, `Q8_0`, `F16`) THEN Model_Catalog SHALL group and sort
   them by ascending size, with the quantization suffix parsed from the filename
   for display (reuses the same "strip `.gguf`, take the trailing token" logic
   already in `deriveNameFromPath`).
3. WHEN a multi-part GGUF is listed (files matching `*-00001-of-0000N.gguf`) THEN
   Model_Catalog SHALL treat the shard set as a single downloadable unit, sum their
   sizes for display, and download all shards before registering the model
   (llama.cpp loads shard 1 and follows the split-file convention automatically —
   only shard 1's path is what gets registered as the `LocalModel.path`).
4. WHEN Desktop_Core reports hardware info for the current machine THEN
   Model_Catalog SHALL call the existing `localModelHardwareFit`-equivalent probe
   per quantization (estimated VRAM = file size × a small constant for KV-cache
   overhead, not a real load) and show a fit badge ("Fits comfortably" /
   "Will run, mostly CPU" / "Likely too large") **before** the user commits to a
   multi-gigabyte download. This is a size-based estimate, not the same runtime
   probe `llama_server.rs` uses post-load — acceptance is that it is directionally
   correct and clearly labeled as an estimate.
5. WHEN no fit data is available (non-desktop / hardware-probe unavailable) THEN
   Model_Catalog SHALL omit the badge rather than show a misleading default.

## Requirement 3 — Download with visible, cancellable progress

**User story:** As a user downloading a multi-gigabyte model, I want to see
progress, speed, and ETA, and be able to cancel or pause, so a wrong pick doesn't
strand a half-finished download or block the UI.

**Acceptance criteria**

1. WHEN the user clicks "Download" on a quantization THEN Model_Catalog SHALL
   begin a streamed download to `~/.zoc-studio/models/<owner>__<repo>/<filename>`
   and SHALL emit a `modelcatalog://download-progress` event (same `app.emit`
   pattern as `llamacpp://status`) at least every 500ms with bytes downloaded,
   total bytes, instantaneous speed, and ETA.
2. WHEN a download is in progress THEN the Models settings page SHALL render a
   progress row for it (reusing the visual language of the existing
   `LocalModelsCard` list) and the user SHALL be able to trigger cancel from that
   row.
3. WHEN the user cancels THEN Model_Catalog SHALL stop the transfer within one
   read-chunk, delete the partial file (or keep it as `.part` only if resume is
   supported per Requirement 5 — see that requirement for the exact contract),
   and emit a terminal `cancelled` progress event so the UI never spins forever.
4. WHEN two downloads are requested concurrently THEN Model_Catalog SHALL allow up
   to a small fixed number of concurrent downloads (default 2) and queue the rest,
   rather than either serializing everything or saturating the user's bandwidth
   unboundedly.
5. WHEN a download completes THEN Model_Catalog SHALL verify the final file size
   against the `Content-Length` reported at download start before treating it as
   successful; a mismatch SHALL surface as an error state, not a silently broken
   model entry.

## Requirement 4 — One-step registration into the existing model system

**User story:** As a user who just downloaded a model, I want it to show up
immediately where I already pick models, with no second "now add it" step.

**Acceptance criteria**

1. WHEN a download passes the Requirement 3.5 verification THEN Model_Catalog
   SHALL construct a `LocalModel` record (id via the existing `makeModelId`, name
   via a Hub-aware variant of `deriveNameFromPath` that also carries the
   quantization tag, `path` = the absolute downloaded file path) and SHALL persist
   it through the **existing** `persistLocalModels`/`local_models_set` path —
   Model_Catalog introduces no second store.
2. WHEN registration completes THEN the model SHALL appear in the `ModelPicker`
   and `LocalModelsCard` list within the same render pass a manually-browsed model
   would (i.e., via the existing `subscribeLocalModels` pub/sub — no new listener
   type).
3. WHEN the downloaded model's repo metadata suggests a context length (from the
   Hub API's `config.max_position_embeddings` when present) THEN Model_Catalog
   SHALL pre-fill `LocalModel.n_ctx` with that value instead of the generic 8192
   default, but SHALL still let the user override it in the per-model settings
   that already exist in `LocalModelsCard`.
4. Model_Catalog SHALL NOT duplicate any of the per-model tuning UI
   (`n_gpu_layers`, `n_ctx`, sampling defaults, `readiness_deadline_secs`) —
   once registered, a catalog-downloaded model is edited through the exact same
   controls as a manually-browsed one.

## Requirement 5 — Resumable downloads survive app restarts

**User story:** As a user on a slow connection who closes the app mid-download
(or loses network), I want to resume rather than restart a 15 GB download from
zero.

**Acceptance criteria**

1. WHEN a download is interrupted (app quit, crash, network loss) THEN
   Model_Catalog SHALL leave the partial bytes on disk as `<filename>.part`
   alongside a small sidecar `<filename>.part.json` recording the source URL,
   expected total size, and an `ETag`/`Last-Modified` value from the original
   response headers.
2. WHEN the user reopens Settings → Models → Downloads THEN any `.part` files
   SHALL be listed as "Paused" (not silently resumed and not silently discarded).
3. WHEN the user resumes a paused download THEN Model_Catalog SHALL re-request the
   resource with a `Range: bytes=<existing_size>-` header and SHALL verify the
   server's revalidation header (`ETag`/`Last-Modified`) still matches the sidecar
   before appending — a mismatch (the remote file changed) SHALL restart from zero
   rather than silently corrupt the file.
4. WHEN the user explicitly discards a paused download THEN Model_Catalog SHALL
   delete both the `.part` file and its sidecar.

## Requirement 6 — Manage disk usage of downloaded weights

**User story:** As a user with limited disk space, I want to see how much space
my downloaded models take and delete ones I no longer use, from the same screen
I downloaded them.

**Acceptance criteria**

1. Settings → Models SHALL show total bytes used under `~/.zoc-studio/models/`
   alongside the existing local-model list.
2. WHEN the user deletes a catalog-downloaded model THEN Model_Catalog SHALL
   remove the `LocalModel` entry via the existing removal path in `Models.tsx`
   **and** delete the underlying `.gguf` file(s) from disk — today's manual-browse
   flow only forgets the path and deliberately leaves the user's file alone
   (correct for a file the user placed themselves); a catalog download is owned
   by the app, so its delete SHALL be a true delete, and the confirmation copy
   SHALL say so explicitly.
3. WHEN the model being deleted is currently loaded (`LlamaServerStatus.state ==
Ready` with a matching `loaded_model_path`) THEN Model_Catalog SHALL require
   the user to unload it first (surfacing the same affordance the app already has
   for switching models) rather than deleting a file out from under a live
   `llama-server` process.

## Requirement 7 — Never touch the existing llama-server supervisor contract

**User story:** As the maintainer, I want this feature to be additive so it can't
regress the process-lifecycle work already hardened in `llama_server.rs`.

**Acceptance criteria**

1. Model_Catalog SHALL NOT modify `LlamaState`, `next_state`, `ServerArgs`, or any
   existing Tauri command signature in `llama_server.rs`.
2. Model_Catalog's Tauri commands SHALL live in a new module
   (`apps/desktop/src/model_catalog.rs`) and SHALL be additive registrations in
   `lib.rs`'s command handler list.
3. A model downloaded and registered by Model_Catalog SHALL be indistinguishable
   at load time from a manually-browsed one — `llamacpp_load` receives the same
   `path`/`model_id` shape either way.

## Requirement 8 — Respect network and privacy expectations of a local-first app

**User story:** As a privacy-conscious user of a "local-first" tool, I want to
know exactly when the app talks to the network and be able to turn it off.

**Acceptance criteria**

1. Model_Catalog SHALL only reach the network when the user is actively on the
   "Browse catalog" tab or has an active/paused download — no background polling
   of Hugging Face on app start.
2. Settings SHALL expose a single toggle ("Enable model catalog") that, when off,
   hides the Browse tab entirely and guarantees zero outbound requests from this
   feature; existing manually-registered models and `llama-server` operation are
   completely unaffected by this toggle (Requirement 7).
3. All outbound calls SHALL go to `huggingface.co` / its documented CDN hosts
   only; Model_Catalog SHALL NOT introduce a generic proxy-any-URL command.

## Requirement 9 — Vendor llama.cpp source into the repo

**User story:** As the maintainer, I want llama.cpp's source pinned and tracked
in this repo — not assumed to already exist on a user's `PATH` — so builds are
reproducible and there's something real to compile and bundle.

**Acceptance criteria**

1. The repo SHALL track `ggml-org/llama.cpp` source (or the maintainer's own
   fork of it, e.g. if "merging a fork" means carrying local patches) at
   `vendor/llama.cpp` as a **git submodule** pinned to an exact commit/tag —
   not a copy-pasted snapshot — so `git log`/`git blame` on the submodule
   pointer shows precisely which upstream revision ships.
2. WHEN llama.cpp publishes a new release THEN bumping the pin SHALL be
   `git submodule update --remote vendor/llama.cpp && git add vendor/llama.cpp
&& git commit` — no manual file surgery.
3. `vendor/llama.cpp` SHALL be marked `linguist-vendored` in `.gitattributes`
   and excluded from the `pnpm`/`cargo`/`uv` workspaces and from `make
fmt`/`make lint` (it's C/C++, not part of any of those toolchains).
4. llama.cpp's MIT license text SHALL be included in a `THIRD_PARTY_LICENSES`
   file shipped in the bundle, and the About/Settings screen SHALL credit
   llama.cpp / ggml-org — compatible with, and additional to, this repo's own
   existing MIT `LICENSE`.

## Requirement 10 — Build `llama-server` from the vendored source automatically

**User story:** As a developer running `make dev`, I want `llama-server` built
from the vendored source the same way `zoc-studio-hotpath` and
`zoc-studio-agent` already are — not a separate manual step to remember.

**Acceptance criteria**

1. A new `scripts/build_llamacpp.py` SHALL follow the same freshness-aware
   shape `scripts/stage_dev_binaries.py` already uses for the other two
   binaries, staleness keyed on the submodule's pinned commit SHA (not file
   mtimes — a submodule checkout doesn't touch mtimes the way a source edit
   does).
2. `scripts/stage_dev_binaries.py` SHALL call it as a third staging step, so
   `make dev` alone produces a fully working local-model pipeline on a clean
   checkout with zero manual llama.cpp setup.
3. The build SHALL run llama.cpp's own CMake pipeline
   (`cmake -B ... -DLLAMA_BUILD_SERVER=ON ...`) and fail with a clear,
   named-tool error (missing `cmake`/`ninja`/C++ compiler) rather than a raw
   CMake stack trace — matching the existing `make doctor` philosophy.
4. The produced binary SHALL land at
   `apps/desktop/binaries/llama-server-<rust-target-triple>` — the exact
   naming convention `tauri.conf.json`'s `externalBin` already expects.
5. `make doctor` SHALL additionally report `cmake`/`ninja` availability.

## Requirement 11 — Ship `llama-server` as a real bundled sidecar

**User story:** As an end user installing Zoc AI, I want local models to work
immediately after install, with nothing else to separately download or put on
`PATH`.

**Acceptance criteria**

1. `tauri.conf.json`'s `externalBin` SHALL add `"binaries/llama-server"`, so
   `make release` fails hard (matching the existing "a release with no
   installers is a bug, not a soft warning" posture already documented for
   `dist/installers/`) if the binary is missing at bundle time.
2. `llamacpp_load` in `llama_server.rs` SHALL spawn the bundled sidecar via
   `app.shell().sidecar("llama-server")` — the same `tauri-plugin-shell` API
   `sidecar.rs::spawn_once` already uses for `zoc-studio-agent` — instead of
   today's bare `tokio::process::Command::new("llama-server")`, so an
   installed build resolves the binary Tauri bundled, not the OS `PATH`.
3. WHEN no bundled sidecar can be resolved (a from-source dev build that
   hasn't staged binaries yet) THEN the supervisor SHALL fall back to a
   `PATH` lookup and SHALL log, visibly, which resolution path was used —
   informative, never silent, per the repo's own "no silent fallbacks"
   convention.
4. The existing spawn-failure message SHALL be updated to name both possible
   causes (bundled binary missing from this build vs. no `PATH` fallback
   found) so it stays accurate once the bundled path exists.

## Requirement 12 — Honest hardware-backend scope for v1

**User story:** As a user with a GPU, I want to know whether the bundled
engine can actually use it, rather than silently running CPU-only.

**Acceptance criteria**

1. v1 release builds SHALL ship CPU-only for Linux and Windows; the macOS
   build SHALL enable Metal (llama.cpp's own CMake turns this on by default
   on Apple platforms — free to include, every supported Mac has it).
2. CUDA and Vulkan backend variants for Linux/Windows are explicitly deferred
   (see Non-Goals) — they require a matching toolkit/driver on the _build_
   machine and would meaningfully complicate the existing per-OS "Bundle
   targets per OS" release matrix; shipping a correct CPU baseline first is
   preferred over a half-working GPU build.
3. Whichever backend is active SHALL be visible to the user — `llama-server`'s
   own startup log line already states its backend and is already captured
   into `LlamaServerStatus.log_tail`; this requirement is "don't swallow that
   line," not a new capture mechanism.

## Requirement 13 — CI builds the engine per OS

**User story:** As the maintainer, I want `.github/workflows/release.yml` to
actually produce a working `llama-server` for each platform's installer, not
just verify the installer files it already checks today.

**Acceptance criteria**

1. Each OS's CI job SHALL install the C++ toolchain llama.cpp's CMake needs
   before `make release` runs (`cmake`/`ninja`/`build-essential` on Linux,
   Xcode CLT on macOS, `cmake`+MSVC on Windows).
2. Build time SHALL be mitigated with a compiler cache
   (`ccache`/`sccache`) keyed on the submodule's pinned commit, so a release
   with no llama.cpp version bump doesn't rebuild the engine from scratch on
   every run.
3. `scripts/verify_zip.py`'s existing artifact check SHALL be extended to
   assert a `llama-server`(.exe) binary is present inside the unpacked bundle
   — not just that _some_ installer file exists — closing the loop so a
   release that silently forgot the engine can never ship.

## Non-Goals (v1)

- Authenticated / gated model downloads (HF tokens) — repos requiring auth are
  shown but disabled (Requirement 1.5).
- Non-GGUF formats (safetensors, AWQ, GPTQ) — out of scope; llama.cpp only.
- Model catalogs other than Hugging Face (Ollama registry, ModelScope) — future
  work, but the design (Requirement design.md §"Provider abstraction") SHALL NOT
  preclude adding one later.
- Automatic quantization/conversion of non-GGUF repos — out of scope.
- Editing an already-downloaded model's _quantization_ in place (that's a new
  download of a different file, not an edit).
- GPU backends beyond macOS/Metal (CUDA, Vulkan, ROCm) for the bundled engine
  — tracked as an explicit follow-up (Requirement 12.2).
- Windows ARM64 llama.cpp builds — out of scope until the rest of the Windows
  release matrix supports ARM64.
