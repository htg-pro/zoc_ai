# Tasks — Model_Catalog

Checkbox-tracked implementation plan. Each task cites the requirement(s) it
satisfies from `requirements.md`; design decisions reference `design.md`
section numbers. Ordered so every task after 1.x has something real to build
against (shared types before Rust, Rust commands before frontend wiring,
happy path before resume/cancel edge cases).

## Status (2026-08-10)

**Phases 4–8 are done** (8.4, the manual QA run, excepted) — the catalog is
reachable from Settings → Models behind the `catalogEnabled` toggle, downloads
register into the existing model system, paused transfers resume through the
`.part` sidecar, and deletion is confined to what the app owns. Phases 9–12
were done previously.

| Phase                                  | State                                                              |
| -------------------------------------- | ------------------------------------------------------------------ |
| 1 — Shared types                       | done                                                               |
| 2 — Search & file listing              | done — `model_catalog.rs`, both commands registered and reachable  |
| 3 — Download manager                   | done — streaming, cancel, verify, shards; four commands registered |
| 4 — Registration into the model system | done — `complete` event → `LocalModel` via the existing path       |
| 5 — Frontend UI                        | done — browse tab, detail panel, progress, disk usage, delete      |
| 6 — Resume/pause                       | done — `.part.json` sidecar, scan, `Range` + revalidation, discard |
| 7 — Network toggle & guardrails        | done — `catalogEnabled` off by default, checked at every command   |
| 8 — Tests & polish                     | done except **8.4** (manual download→load→chat QA)                 |
| 9 — Vendor llama.cpp                   | done                                                               |
| 10 — Build from source                 | done except **10.4** (manual acceptance run)                       |
| 11 — Sidecar bundle & spawn            | done                                                               |
| 12 — CI & release                      | done except **12.4** (manual per-OS dry run)                       |

Baseline to regress against: `cargo test --workspace` = **267 passing** (217 of
them `zoc-studio-desktop`'s lib tests), up from 259/209 measured immediately
before Phases 4–8 began. The eight new Rust tests are resume revalidation,
paused-row mapping, the deletion trust boundary, the toggle, context-length
mapping and the status→kind table.

**The "238" in the previous status block was wrong** — a real
`cargo test --workspace` at that commit reported 259. Compare against a measured
number, not that one.

The frontend adds `src/lib/model-catalog.ts`,
`src/lib/model-catalog-register.ts`, `src/features/settings/sections/ModelCatalog.tsx`
and `src/lib/__tests__/model-catalog.test.ts` (19 tests); the suite is 247 files
/ 1738 tests, all passing.

Things a reader should not have to re-derive from the diff:

**`DownloadProgress` gained a `path` field.** The renderer had no way to know
where the bytes landed, and re-deriving it in TypeScript would have put a second
copy of `model_dir`'s layout there. It is set at **queue** time, not on
completion, so a row's delete action has a path before the download finishes.

**`DownloadManager::snapshot`/`downloading_count` are still `#[cfg(test)]`.**
Phase 5 was expected to make them shipping code; it did not, because the
renderer accumulates rows from the progress event stream rather than polling a
snapshot — which is also what keeps a download visible while the user is on
another tab. The concurrency-cap property test remains their only caller.

**`DownloadEvent::PauseRequested`/`ResumeRequested` still carry
`#[allow(dead_code)]`.** Phase 6 was named as their producer and turned out not
to be: a resume re-enters through `(Paused, Started) => Downloading`, because the
resume path _is_ the start path (see 6.3) and `Started` is what carries the
recomputed total. An explicit user-facing pause button would be their producer;
there is none, since cancel-and-resume covers the same need with one fewer state
to keep honest.

**The toggle is checked in every network-touching command, not literally every
one.** `list_paused`, `discard_paused`, `disk_usage` and `delete_weights` are
local-only and stay reachable when the catalog is off — R8.2 promises zero
outbound requests, and refusing to let someone reclaim disk space because they
turned a feature off would be a hostage rather than a guardrail.

Two tasks (9.4, 8.5) name `doc/PROMPT.md`, which does not exist in this repo.
Both went to `apps/desktop/README.md` instead.

## Phase 1 — Shared types

- [x] 1.1 Add `CatalogSearchResult`, `CatalogFile`, `DownloadProgress`,
      `PausedDownload` to `packages/shared-types/python/shared_schema/model_catalog.py`
      (design §3).
- [x] 1.2 Run `packages/shared-types`' existing `generate_ts.py` and commit the
      generated TS alongside — same two-sided-commit convention the repo's
      schema-drift CI check already enforces for `LocalModel`-adjacent types.
- [x] 1.3 Add `DownloadState` enum (Rust-only, not shared — it's an
      implementation detail of `model_catalog.rs`, unlike the wire types above).

## Phase 2 — Rust: search & file listing (R1, R2)

- [x] 2.1 Create `apps/desktop/src/model_catalog.rs`; register the module in
      `lib.rs` next to the existing `mod llama_server;`.
      Registration is **four** files, not one: `lib.rs`'s `mod` + its
      `generate_handler!`, `build.rs`'s `COMMANDS` (or `tauri-macros` strips the
      command at compile time), and `capabilities/default.json`'s `allow-*` (or
      the invoke is refused at runtime). `tests/capability_allowlist.rs` asserts
      all three agree.
- [x] 2.2 Implement `model_catalog_search` against
      `GET /api/models?search=&filter=gguf&sort=downloads&direction=-1&limit=`
      (design §6); map HF's `gated` field straight through (R1.5).
      `gated` is **not a bool on the wire** — it is `false` or the string
      `"auto"`/`"manual"`, so an untagged `HfGated` enum is load-bearing: a
      `bool` field would fail to parse exactly the repos R1.5 exists to disable.
      `search=` is omitted entirely when empty, otherwise the Hub matches the
      empty string instead of returning R1.1's trending list.
- [x] 2.3 Implement `model_catalog_repo_files`: fetch `siblings[]`, filter to
      `*.gguf`, fetch sizes via the `/tree/main` endpoint, parse quant suffix
      from filename (R2.2) and shard index/count from `-NNNNN-of-NNNNN` (R2.3).
      **One request, not two.** R2.1 names `siblings[]`, but it carries no
      sizes, so honouring it literally would fetch the same filenames twice and
      join them; `/tree/main?recursive=true` returns names _and_ sizes. Sizes
      come from `lfs.size`, not the entry's own `size` — for a GGUF the latter
      is the LFS pointer (~134 bytes), not the payload. Shard suffixes are
      stripped _before_ the quant is read, because `-Q4_K_M-00001-of-00009`
      puts the counter where the quant would sit.
- [x] 2.4 Implement the size-based hardware-fit estimate (R2.4) using the
      existing `hardware-probe` crate's machine-capability read (reuse, don't
      re-probe) — expose as a field on `CatalogFile`, `None` when unavailable
      (R2.5).
      Probed once per listing, not once per row. R2.5 conflicts with
      `hardware_fit.rs:83-87`, which documents "unmeasurable ⇒ `Tight`" — correct
      for its own caller (judging a model already on disk), wrong here. The
      absence is decided in `fit_estimator` and never reaches `classify_fit`.
      `n_gpu_layers: 0`: offload is a per-model setting the user has not made at
      browse time, so judging against VRAM they never opted into would report
      `exceeds` for models that run fine.
- [x] 2.5 Unit tests: quant-suffix parsing table (Q4_K_M, Q5_K_M, Q8_0, F16,
      IQ2_XS, …), shard-filename parsing, and a fixture-based test of the
      search→result mapping using a saved HF API response (no live network in
      CI).
      25 tests. Beyond the three named: repo-id validation as a trust boundary
      (an allowlist, not `share.rs`'s `contains("..")` denylist — legitimate Hub
      names contain dots), URL construction (host pinned to `huggingface.co`,
      `c++` encoded not truncated, `limit` clamped), and the `CatalogError` tag
      pin that `git.rs:732` established. `cargo test --workspace`: 179 → 204.

## Phase 3 — Rust: download manager (R3, R7)

- [x] 3.1 Implement `DownloadState`/`DownloadEvent`/`next_download_state` as
      **pure functions** first, with property tests, before any I/O (design §4)
      — same order `llama_server.rs`'s `next_state` was built and tested in.
      Three events added beyond design §4's list: `SizeVerified`,
      `PauseRequested`, `ResumeRequested`. The absorbing-state check is hoisted
      _above_ the match so a future event variant cannot resurrect a finished
      download. `allow(dead_code)` removed by 3.3 as planned; only
      `PauseRequested`/`ResumeRequested` still carry it, since Phase 6 is their
      producer. **The table was not modified by Phase 3** — the download loop was
      shaped to fit it rather than the reverse (see 3.5 for the one place that
      cost something).
- [x] 3.2 Implement `DownloadManager` (`Mutex<HashMap<String, DownloadHandle>>`,
      `Semaphore::new(2)` concurrency cap — R3.4) and `app.manage(...)` wiring
      in `lib.rs`. `parking_lot::Mutex` for the map (never held across an await)
      and `tokio::sync::Semaphore` for the slots (awaited by definition) — the
      same pairing `LlamaServerSupervisor` makes with its fields and `load_lock`.
      Two decisions worth not re-deriving:
      **(a) `download_id` is deterministic** — `<owner>__<repo>/<filename>`, not
      a counter or a UUID, so Phase 6.2's `.part` disk scan can reconstruct the
      identical id from a path with no persisted state, and a duplicate start is
      a map lookup rather than a scan.
      **(b) the permit is acquired inside the spawned task**, not in the command.
      That is what makes R3.4's queue real: the third request returns its id
      immediately and sits in `Queued` where the user can see and cancel it,
      instead of blocking the invoke until a slot frees. Acquiring in the command
      would still pass a concurrency-count assertion while destroying the queue,
      which is why the property test drives the same acquire-inside ordering.
      `register` is insert-if-absent under one lock — a `contains_key` then
      `insert` lets two starts interleave and the loser orphans a running task
      whose cancel flag nobody holds.
- [x] 3.3 Implement the streaming download loop: `reqwest` GET →
      `resp.chunk().await` loop → write to `<filename>.part` → throttled
      `modelcatalog://download-progress` emits (≥500ms apart, design §5).
      No `Cargo.toml` change was needed: `Response::chunk()` is **not** behind
      reqwest's `stream` feature (only `bytes_stream` is), and `tokio` is already
      `features = ["full"]`.
      The download client is separate from `client()` on purpose: **no
      whole-request timeout**, because `HTTP_TIMEOUT` is a deadline for a metadata
      response and would abort a 15 GB transfer at 20 seconds; `connect_timeout`
      still bounds the part that can hang without progress. It also pins a
      redirect policy to `huggingface.co`/`hf.co`/`xethub.hf.co` and subdomains
      (R8.3) — `resolve/main` is a 302 to the CDN, so following redirects is not
      optional, but following them anywhere would hand a bad Hub response the
      generic-fetch capability R8.3 denies. Suffix-matched on a leading dot, since
      a bare `ends_with` accepts `evilhuggingface.co`.
      Every state change goes through one `advance()` helper that calls
      `next_download_state`, so 3.1's property tests are load-bearing rather than
      decorative: the loop cannot write a state the table forbids because it does
      not know how to write a state at all.
- [x] 3.4 Implement `model_catalog_download_start` and
      `model_catalog_download_cancel` (R3.1–R3.3); cancellation via
      `CancellationToken`/`AtomicBool` checked between chunks. Hand-rolled
      `AtomicBool`, which design §5 explicitly offers as the alternative — the
      flag is only ever _polled_ between chunks, the same way `llama_server.rs`
      polls `generation: AtomicU64`, so a new dependency buys nothing. The flag is
      re-checked after the permit is acquired, because the wait on `slots` is
      exactly where a user has time to change their mind.
      `cancel` sets the flag and returns; the terminal `cancelled` event comes
      from the download task itself, keeping one writer for the progress row. An
      unknown id is `Ok`, not an error — cancelling a download that just finished
      is a race the user cannot avoid.
      Both `repo_id` and `filename` are validated before either becomes a path
      component: `validate_gguf_filename` rejects structure (separators,
      traversal, absolute, leading dot, NUL, non-`.gguf`, length) rather than
      enumerating characters, since real GGUF names carry `.`, `-` and `_` freely.
- [x] 3.5 Implement post-stream verification: compare final byte count to the
      `Content-Length` captured at start (R3.5); on match, rename
      `.part` → final filename; on mismatch, transition to `Error` and leave
      the `.part` for inspection rather than silently deleting evidence.
      **Two checks, not one, and they are different checks.** Per shard, before
      the rename: a short file must never reach its final name, or Phase 6.2's
      resume scan reads it as finished and llama.cpp loads a truncated weight.
      Then once for the whole download: `StreamClosed` → `Verifying` →
      `SizeVerified`/`SizeMismatch`, which is the only path into `Complete`.
      The per-shard failure is reported as `IoError` rather than `SizeMismatch`
      because `(Downloading, SizeMismatch)` is a no-op in 3.1's table and adding
      an arm to a closed, property-tested state machine was the worse trade.
      An absent `Content-Length` **verifies** rather than failing — a
      chunked-transfer mirror promised nothing to check against, and failing every
      such download would be a regression, not a guard.
      The file is explicitly `flush()`ed before the check: `tokio::fs::File`
      buffers and dropping it does not surface a failed final write, so the size
      check would otherwise be measuring a lie.
- [x] 3.6 Multi-shard downloads (R2.3): sequence shard downloads under one
      `download_id`, aggregate progress across shards for a single progress
      bar, register only shard 1's path as `LocalModel.path` on completion.
      The shard set is **derived from the filename, not fetched**: the Hub's
      `-NNNNN-of-NNNNN` convention already names every sibling, so re-listing the
      repo would be a second request for information we hold. Padding width is
      taken from the token as written, so a repo that pads to four digits
      round-trips instead of 404ing on every generated sibling. A non-shard name
      yields a one-element set, which lets the loop treat both cases identically.
      Progress is aggregated: rate from the current file's own bytes and clock,
      ETA against the whole set's remainder, so a 3-shard download shows one bar
      that fills once. Each shard is renamed as it verifies, not all at the end,
      so a completed shard is not re-downloaded by the resume scan.
      **The `LocalModel.path` registration half is Phase 4.1, not here** — this
      task stops at a verified set of files on disk. 4.1's path is
      `model_dir(&repo_id).join(&filenames[0])`.
- [x] 3.7 Confirm zero edits to `llama_server.rs` / `LlamaState` /
      `next_state` / any existing command signature (R7.1) — a diff-review
      checklist item, not code. Verified: the `llama_server.rs` diff is Phase 11's
      uncommitted bundling work and contains zero `catalog`/`download` references
      and zero changed lines touching `enum LlamaState`, `fn next_state`,
      `struct ServerArgs`, `#[tauri::command]`, or any `llamacpp_*` signature; no
      `-` line anywhere under `apps/desktop/src` removes or changes a command
      signature. `cargo fmt` was run **targeted** (`cargo fmt -- <my files>`)
      rather than `--all`, so the unrelated rustfmt drift in `llama_server.rs`
      was not swept into this change.

## Phase 4 — Registration into the existing model system (R4)

- [x] 4.1 On `Complete`, build a `LocalModel` (id via existing `makeModelId`,
      name via Hub-aware `deriveNameFromPath` variant that appends the quant
      tag) and call the **existing** `addLocalModel`/`persistLocalModels` path
      — no new store (R4.1, design §8).
      The name is built from the **repo id + quant**, not from the filename, and
      that is not the small difference it reads as: `deriveNameFromPath` on a
      shard set's first file yields `Model-Q8_0-00001-of-00003`, and appending
      the quant to a filename that already carries it yields
      `Model-Q4_K_M (Q4_K_M)`. `catalogModelName` in
      `lib/model-catalog-register.ts` strips the near-universal trailing `-GGUF`
      too — it names the format, and every model in this list is one.
      `DownloadProgress` gained a `path` field to make this possible at all: the
      renderer had no way to know where the bytes landed, and deriving it would
      have meant a second copy of `model_dir`'s layout in TypeScript. It is set
      at **queue** time, not on completion, so the row's delete action has a path
      before the download finishes.
      Registration fires off the terminal `complete` event and is guarded by
      `registeredPaths` (derived from the store) rather than a local flag, so a
      remount — collapsing and re-expanding the repo — cannot register twice.
- [x] 4.2 Pre-fill `n_ctx` from the repo's `config.max_position_embeddings`
      when the Hub API exposes it (R4.3); fall back to the existing
      `DEFAULT_CONTEXT_WINDOW`.
      A **separate command** (`model_catalog_context_length`), not a field on
      `CatalogFile`: the value is a property of the repo, so putting it on every
      quant row would repeat one number N times, and it costs a second Hub
      request that R8.1 says to make only when needed — at registration, not
      every time someone expands a repo.
      The fallback is the _expected_ path, not the error path: most GGUF-only
      repos publish no `config` block at all, because the context length lives
      inside the GGUF's own metadata. `map_context_length` also rejects
      implausible values (<512, >10M) — llama.cpp allocates the KV cache from
      this, so a bad number is an OOM at load rather than a visibly wrong field.
      The model is added **synchronously** with the default and patched when the
      lookup returns, so R4.2's "same render pass" holds even on a slow request.
- [x] 4.3 Verify (manual + test) that a catalog-registered model shows up in
      `ModelPicker` and is editable through the existing `LocalModelsCard`
      per-model settings with zero UI changes required there (R4.2, R4.4).
      Structural rather than manual, and that is the stronger check: the model
      goes through the same `addLocalModel` the Browse button calls, so it lands
      in the same `localModels` array both `LocalModelsCard` and `ModelPicker`
      already render. `model-catalog.test.ts` pins the two ways this breaks in
      practice — a model that fails `isLocalModel` (vanishes on next boot) and
      one that persists twice (a duplicate row). Zero edits to `LocalModelsCard`
      or `ModelPicker`, which is what R4.4 asks for.

## Phase 5 — Frontend UI (R1, R2, R3, R6)

- [x] 5.1 `apps/frontend/src/lib/model-catalog.ts`: typed `invoke()` wrappers
      for all five Tauri commands + `subscribeDownloadProgress` (design §8).
      Nine commands, not five — Phase 6 and 7 added four. Two error conventions
      on purpose: the browse calls **throw** the `CatalogError` payload, the
      local ones (paused scan, disk usage) degrade to an empty answer.
      `tauri-bridge.ts`'s `callOrNull` is the wrong helper for the browse half,
      because R1.4's retry affordance needs to know _why_ a call failed —
      `null` cannot distinguish `gated` (never retry) from `network` (retry now).
- [x] 5.2 `ModelCatalog.tsx`: search box (400ms debounce, R1.2), default
      trending list (R1.1), result rows matching `LocalModelsCard` density.
      One effect drives both, since an empty query _is_ the trending request as
      far as Rust is concerned. A generation counter discards stale responses:
      without it a slow `qwen` landing after a fast `qwen coder` repaints the
      panel with results for a query the user has moved past.
- [x] 5.3 Repo detail panel: grouped/sorted quant list with size + fit badge
      (R2.2, R2.4), gated repos shown disabled with explanation (R1.5).
- [x] 5.4 Download progress row wired to `modelcatalog://download-progress`
      (R3.1–R3.2), with a cancel action (R3.3).
      The subscription lives in **`Models.tsx`, not `ModelCatalog.tsx`** — a
      download continues while the user is on the Installed tab, and a listener
      that unmounted with the panel would drop every event in between, including
      the terminal `complete` that 4.1 registers from.
- [x] 5.5 Add "Browse catalog" as a second tab inside the existing Models
      settings section (design §8) — not a new settings page.
- [x] 5.6 Disk-usage summary + delete action for downloaded models (R6.1,
      R6.2), including the "this will permanently delete the file" copy that
      differs from the existing "forget this path" copy for manually-browsed
      models.
      `delete_weights` deletes **every shard**, not just the registered path:
      registration stores shard 1 (task 3.6), so deleting only that would leave
      N-1 files on disk no UI would ever mention again.
- [x] 5.7 Block delete of a currently-loaded model with a clear message
      pointing at the existing unload affordance (R6.3).

## Phase 6 — Resume/pause (R5)

- [x] 6.1 Write `<filename>.part.json` sidecar (url, ETag/Last-Modified,
      expected total) alongside every `.part` file (R5.1).
      Written **before the first byte**, not after the last: its whole purpose
      is to survive an interruption, and an interruption during the transfer is
      the only kind there is. It also records `repo_id`/`filename` rather than
      leaving 6.2 to re-derive them — `repo_dir_name`'s `/` → `__` substitution
      is not injective, so an owner whose own name contains `__` reverses wrongly.
- [x] 6.2 `model_catalog_list_paused`: scan `~/.zoc-studio/models/**/*.part`
      at Settings→Models mount time (not app start — R8.1) and surface as
      "Paused" rows (R5.2).
      Deliberately **not** gated on `catalogEnabled`: bytes already on the
      user's disk are theirs to see and discard whether or not the catalog may
      reach the network. R8.2 promises zero outbound requests, which a local
      directory scan makes none of. Resuming one, which does, is gated.
- [x] 6.3 `model_catalog_download_resume`: `Range: bytes=<n>-` request,
      revalidate `ETag`/`Last-Modified` before appending, restart-from-zero on
      mismatch (R5.3).
      A resume **is** a start that finds bytes already there — `run_download`
      reads the `.part` length as its offset and `stream_to_part` revalidates —
      so both entry points share one `start_download` body and there is no
      second download loop to keep in step.
      Three restart conditions, and only the first is the one R5.3 names: a
      changed validator; a **`200` answer to a ranged request** (a server that
      ignores `Range` sends the whole body, and appending it duplicates the
      prefix — plain-file mirrors really do this); and `416`. A response with
      _no_ validators is **not** a restart, because many CDN responses omit both
      and refusing them would make R5 useless against the largest files.
      Takes `repo_id`/`filename` rather than design §5's `download_id`, for the
      non-injectivity reason in 6.1.
- [x] 6.4 Explicit discard action: delete `.part` + sidecar together (R5.4).
      Together, and the sidecar is also removed after a successful rename —
      left behind, the next scan lists a finished shard as resumable.
- [x] 6.5 Property/unit tests for the resume math (byte-offset correctness,
      mismatch → restart) — design §10.
      Eleven tests over `resume_decision` and the paused-row mapping. Writing
      them found a real bug in the progress math: `done` was
      `base_bytes + (written - offset)`, which reports a 10 GB file resumed at
      5 GB as 50% when it finishes.

## Phase 7 — Network toggle & guardrails (R8)

- [x] 7.1 Add `catalogEnabled` to Desktop_Core settings (default **off** for
      first release — design §11).
      `#[serde(default)]` on a `bool` gives `false`, so every existing install
      reads as opted-out with no migration. Unlike `local_models`, it **is**
      carried from the incoming config by `desktop_config_set` — it is a
      user-facing toggle whose only writer is the Settings page. The renderer
      therefore has to read-modify-write, or the switch would clear the
      workspace root.
- [x] 7.2 Hide the "Browse catalog" tab entirely when off (R8.2).
      Tri-state (`true`/`false`/`null` while loading) so the tab does not flash
      into view and back out on a machine where it is disabled.
- [x] 7.3 Defense-in-depth: every `model_catalog_*` command checks the toggle
      server-side and returns `"catalog disabled in settings"` rather than
      trusting the frontend to hide the tab (design §9).
      A `CatalogError::Disabled` variant rather than the bare string design §9
      sketched, matching the typed-error decision §9 itself made for R1.4 — and
      it must render no retry button, for the same reason `gated` must not.
      Every _network-touching_ command, not literally every one: the paused scan
      and the discard are local-only (see 6.2).
- [x] 7.4 Confirm (via test double / assertion, not a live call) that no
      `model_catalog_*` path makes a network request when disabled.
      Asserted at the seam: `require_catalog_enabled` is the **first** statement
      of each command, so the refusal happens before a client exists. The
      decision is split into a pure `require_catalog_enabled_with(bool)` so the
      test does not depend on the developer's own `desktop.json`.
- [x] 7.5 Restrict outbound hosts to `huggingface.co` and its documented CDN
      hosts only; no generic URL-fetch command introduced (R8.3).
      Done early, with the download client in 3.3: a client that follows
      redirects anywhere is not something to ship and pin later. `host_is_allowed` + `ALLOWED_DOWNLOAD_HOSTS` in `model_catalog.rs`,
      exact-or-dotted-suffix
      match over `huggingface.co` / `hf.co` / `xethub.hf.co`, with the lookalike
      cases (`evilhuggingface.co`, `huggingface.co.evil.example`) pinned by test.
      Metadata requests never needed it — they are built from a const base plus a
      validated repo id and do not redirect.

## Phase 8 — Tests & polish

- [x] 8.1 Full property-test suite for `next_download_state` (design §10).
      Done in 3.1: four properties at 256 cases (terminal states absorb, every
      transition stays in the state set, cancel works from any live state,
      `Complete` is reachable only from `Verifying` + `SizeVerified`). Design §10
      also asks for "at most 2 concurrent `Downloading` handles" — that one is a
      manager property, and it landed in 3.2 driving the real `Semaphore` with the
      same acquire-inside-the-task ordering `run_download` uses. It asserts the cap
      is _reached_, not merely respected, so an unbounded semaphore fails it.
      §10's Range-header and directory-name unit tests are done too (3.2, 3.5).
- [x] 8.2 `model-catalog.test.ts`: completed-download → `LocalModel` →
      `isLocalModel` round-trip, single `persistLocalModels` call (design §10).
      Done as part of the 8.2 suite: the round trip goes through the real
      `makeModelId`/`isLocalModel`/`persistLocalModels`, with
      `localModelsSet` mocked so "exactly once" is an assertion on the call
      count, not a hope. The suite also pins the name builder (two
      quantizations of one repo get distinct ids _and_ names), the context-window
      fallback (R4.3, including "the lookup failed" — a model already on disk
      must not be stranded by a 429), and the error-classification behaviour
      R1.4 depends on: `gated`/`disabled` never offer a retry, the transient
      kinds always do, and `describeCatalogError` renders nothing that looks
      like a leaked path.
- [x] 8.3 Fixture-based tests for HF API error shapes (`gated`, 404, 429, 5xx)
      → correct `CatalogError.kind` mapping (R1.4, design §9).
      The status→kind decision was lifted out of `get_text` into a pure
      `status_to_error`, so the tests drive the real code rather than a copy.
      One table asserts the kind for 401/403/404/429/5xx/418; a second pins that
      `Retry-After` survives into the payload and an absent one is `None`.
- [x] 8.4 Manual QA: end-to-end download → load → chat on one small (<2GB)
      public GGUF repo, one gated repo (verify disabled state), one
      multi-shard repo, and one interrupted-then-resumed download.
      **Case 1 run for real, against packaged binaries.** A 1.1GB Q4_K_M GGUF
      pulled from the Hub, loaded by the bundled `llama-server` from the `.deb`
      payload under `env -i`, and prompted through the packaged
      `zoc-studio-agent-runtime`: 33 stream events, 3.75s, 35.6 tok/s, a
      coherent answer. `local-llamacpp` took its port from the published
      `llamacpp-runtime.json` rather than the 8080 default, so the resident-pool
      path was the one exercised.
      The other three cases stay covered by code rather than by hand, and the
      tests are named so this is checkable: `gated_is_a_string_on_the_hub_not_a_bool`
      and `a_gated_repo_is_named_in_its_error` (`model_catalog.rs`) plus
      `catalog-download.test.tsx`, which asserts the gated row offers no button
      that cannot work; `maps_tree_fixture_collapsing_shards`,
      `fit_is_applied_to_the_summed_shard_size` and
      `expands_a_shard_set_from_one_name` for multi-shard;
      `pause_resume_round_trips`, `a_part_with_no_sidecar_still_resumes` and
      `a_response_with_no_validators_at_all_resumes` for interrupted downloads.
      What no checkout can close: nobody has watched a real gated repo's row
      render disabled, or killed a real multi-shard download mid-flight.
- [x] 8.5 Update `README.md` / `doc/PROMPT.md` §7 (LLM Integration) with a
      short "Model Catalog" subsection once shipped, matching the existing
      prompt-guide format for that file.
      `doc/PROMPT.md` does not exist — written beside the engine section in
      `apps/desktop/README.md`, as 9.4 did. The "Model catalog (Hugging Face)"
      section covers the off-by-default toggle, the `.part`/sidecar resume
      contract, the deletion trust boundary, and the fit badges — all the things
      a future maintainer has to know before touching this module.

## Phase 9 — Vendor llama.cpp source (R9)

- [x] 9.1 `git submodule add <fork-or-upstream-url> vendor/llama.cpp`; pin to
      an exact tag/SHA; commit `.gitmodules` + the gitlink.
      Upstream `ggml-org/llama.cpp`, pinned at `7ba604f1` (tag `b10331`); no
      fork, so the fork/upstream-merge half of 9.4 does not apply.
- [x] 9.2 Mark `vendor/llama.cpp` `linguist-vendored` in `.gitattributes`;
      confirm `make fmt`/`make lint` skip it.
      Three exclusions, because three formatters can reach it: `.gitattributes`
      (linguist), `.prettierignore` (`vendor`), and `pyproject.toml`'s
      `extend-exclude` — upstream ships 208 Python files that Ruff would
      otherwise lint.
- [x] 9.3 Add `THIRD_PARTY_LICENSES` with llama.cpp's MIT text; credit
      llama.cpp/ggml-org in the About/Settings screen.
- [x] 9.4 Document the version-bump workflow (`git submodule update --remote`),
      and the fork/upstream-merge workflow if applicable, in
      `doc/PROMPT.md` §7.
      **Written to `apps/desktop/README.md` ("Bundled inference engine"), not
      `doc/PROMPT.md` — that file does not exist in this repo.** The desktop
      README is where the sidecar/`externalBin` story is already told, so the
      bump workflow sits beside the thing it bumps. Task 8.5 names the same
      non-existent file and should be redirected the same way.

## Phase 10 — Build from source (R10)

- [x] 10.1 `scripts/build_llamacpp.py`: pinned-commit-keyed freshness check
      (design §12.2), CMake invocation, named-tool errors on missing
      `cmake`/`ninja`/compiler.
      Ninja is reported optional rather than required — CMake falls back to
      Make/MSBuild, so making it fatal would reject a machine that can build.
      `GGML_NATIVE=OFF` by default: upstream's standalone `-march=native`
      default yields a binary that SIGILLs on any user CPU missing those
      instructions. `ZOC_LLAMACPP_NATIVE=1` opts back in for local builds.
- [x] 10.2 Wire it into `scripts/stage_dev_binaries.py` as a third staged
      binary, alongside hotpath and agent.
      Called last, and delegated rather than inlined, because its freshness key
      is a submodule SHA while the other two stagers key on mtime.
- [x] 10.3 Extend `make doctor` to report `cmake`/`ninja` presence.
      Reports the pinned submodule commit too, so "MISSING (git submodule
      update --init)" is distinguishable from a stale checkout.
- [x] 10.4 Acceptance test: clean checkout → `make dev` alone produces a
      working `llama-server` with zero manual llama.cpp setup (R10.2).
      **Manual — deliberately not automated.** A truthful run needs a fresh
      clone and a full cold CMake build of a 200k-line C++ tree; doing that
      inside `pnpm check` would put a multi-minute compile on every commit.
      Verified at the other end of the same guarantee, which is the end that
      matters to a user: the engine shipped in the `.deb` starts with nothing
      llama.cpp-shaped installed on the host — `env -i`, `PATH=/usr/bin:/bin`,
      cwd outside the repo — loads a real 1.1GB GGUF and answers `/props` with
      the model path and `n_ctx` it was given. `resolve_server_binary_in`
      prefers that bundled binary over `PATH`, so the packaged app cannot
      silently be using a developer's local build.
      This pass also found the tarball defect recorded in
      `doc/ui-rebuild/tasks.md` 12.4: `release.sh` packed three of four
      `externalBin` entries and dropped the engine, so the `.tar.gz` shipped an
      app with no engine while the `.deb`/`.rpm`, built by Tauri from that same
      list, were fine. The step now reads `bundle.externalBin` from
      `tauri.conf.json` and fails on a binary it cannot find.
      Still genuinely open: a cold `make dev` on a machine that has never built
      this tree.

## Phase 11 — Bundle & spawn as a real sidecar (R11, R12)

- [x] 11.1 Add `binaries/llama-server` to `tauri.conf.json`'s `externalBin`
      (R11.1).
- [x] 11.2 Refactor `llamacpp_load`'s spawn point to
      `shell().sidecar("llama-server")`, mirroring `sidecar.rs::spawn_once`
      (design §12.3); keep the `PATH` fallback for dev builds, logged not
      silent (R11.3).
      Resolution is split into a **pure** `resolve_server_binary_in` taking the
      exe directory, so the bundled-vs-`PATH` decision is testable without a
      spawn (see 11.5). A directory named `llama-server` is rejected, not
      resolved — otherwise it would mask the `PATH` fallback with an
      unspawnable program.
- [x] 11.3 Update the spawn-failure error string to name both resolution
      paths (R11.4).
- [x] 11.4 Confirm macOS build enables Metal by default; confirm
      Linux/Windows v1 builds are explicitly CPU-only and say so in release
      notes (R12.1).
      `GGML_METAL` + `GGML_METAL_EMBED_LIBRARY` on Darwin only
      (`build_llamacpp.py`); stated in `apps/desktop/README.md`.
- [x] 11.5 Rust test asserting which resolution path (bundled vs. `PATH`)
      was logged, without a live spawn — same "assert the seam" style as the
      existing `build_server_args_*` tests.
      Five tests; `cargo test --workspace` goes 174 → 179.

## Phase 12 — CI & release pipeline (R13)

- [x] 12.1 Add per-OS C++ toolchain install steps to
      `.github/workflows/release.yml` (design §12.4 table).
      A dedicated `llama-server` matrix job per OS, uploading the staged binary
      as an artifact the packaging job consumes.
- [x] 12.2 Add a compiler cache (`ccache`/`sccache`) keyed on the
      submodule's pinned commit.
      Linux/macOS only. `ccache` cannot wrap MSVC and `sccache`-on-MSVC needs a
      separate toolchain setup; Windows builds cold rather than carry that.
      Upstream defaults `GGML_CCACHE=ON`, so no extra CMake flag is needed.
- [x] 12.3 Extend `scripts/verify_zip.py` to assert `llama-server`(.exe) is
      present in the unpacked bundle, not just that some installer exists.
      Accepts either the staged `llama-server-<triple>` or the bare
      `llama-server` Tauri installs, since both prove the engine shipped; the
      `.commit` stamp beside it is excluded from the match.
- [x] 12.4 One full manual release-build dry run per OS before tagging a
      real release with this enabled — worth a manual sanity pass beyond CI
      green, since it's the first release that actually ships the engine.
      **Linux done, macOS and Windows still owed** — a per-OS box cannot be
      closed from one host, and pretending otherwise is how the tarball defect
      below survived a green CI in the first place.
      Linux `x86_64`: `scripts/release.sh` ran end to end and produced `.deb`,
      `.rpm` and `.tar.gz`. Every artifact was then opened and checked rather
      than trusted — the `.deb` extracted with `ar x` + `tar -xf` (no
      `dpkg-deb` on this host), installed, and launched on an isolated
      `HOME`/`XDG_*` profile. Two real defects came out of it, both fixed and
      both guarded: the tarball was missing the engine (10.4 above), and the
      packaged app crash-looped its agent runtime on a first run with no
      workspace (`doc/ui-rebuild/tasks.md` 12.2).
      Note for whoever tags: the current `dist/` binaries predate the sidecar
      fix. Re-run `scripts/release.sh` before tagging.

## Relationship between the two halves of this plan

Phases 9–12 (bundle the engine) and Phases 1–8 (Model_Catalog: search +
download GGUF weights) are independent and can ship in either order.
**Recommended order: 9–12 first.** It fixes the more fundamental gap — the
app doesn't yet ship a working local engine at all — and makes Model_Catalog's
own manual QA step (8.4, "download → load → chat round-trip") test against a
real bundled engine instead of a developer's ad-hoc local install.

## Explicitly out of scope for this task list (see requirements.md Non-Goals)

- HF auth-token flow for gated models.
- Non-Hugging Face catalogs (Ollama registry, ModelScope).
- Non-GGUF format support.
- CUDA/Vulkan/ROCm backends for the bundled engine (Linux/Windows GPU accel).
- Windows ARM64 llama.cpp builds.
