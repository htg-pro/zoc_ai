# Changelog

All notable changes to Zoc AI.

## [Unreleased]

### Added

- **A local model can be registered from Settings.** Settings → Model Defaults grows a "Local models"
  section: choose a `.gguf` with the native picker, and the file is registered by path with the launch
  parameters `llama-server` is given. Each row loads that model, promotes it to the default, or drops the
  registration — the weights themselves are never deleted, and the row says so. `pickGgufFile` had been in
  the bridge since the wizard was written, with a comment saying "Used by Settings → Models to register a
  locally-downloaded model", and the wizard was its only caller: a user who skipped the model step or moved
  a `.gguf` afterwards had no way to fix the shell's "No model is loaded" banner, because every path to it
  was behind first-run. "Default" is the first entry rather than a flag, because `loadLocalModels()[0]` is
  what the banner, the picker and `useResidentModel` all already read.
- **Engine registry** — Settings → Runtime can install `llama.cpp` builds. The registry is
  `ggml-org/llama.cpp`'s own release API rather than a manifest we host: the assets already carry
  their size and, since GitHub started computing them, a `sha256` digest, so the checksum verified
  before an archive is unpacked is the publisher's and not a number copied into this repo. A build
  with no published digest is listed as unverifiable and refused. The list is filtered to the
  machine's own platform, ordered with the backend `hardware-probe` recommends first, and says so
  when that backend is one upstream does not publish — release `b10566` ships no Ubuntu ROCm build,
  which is exactly what an AMD Linux machine needs told. Downloads verify size and digest, unpack
  through a path guard that refuses an entry escaping the install directory, and publish
  `engine.json` last, so a directory without one is an interrupted install rather than a broken
  engine. Nothing is fetched until the user presses the button (design §11), and offline mode
  refuses the request through the same central gate as the model catalog.
- `llamacpp_load` resolves a selected installed build ahead of the bundled sidecar, and
  `llamacpp_status` reports which of the three it used (`installed` / `bundled` / `path`) with the
  path — so "I installed the Vulkan build and still see `ngl 0`" is answerable.
- Settings → Runtime reports acceleration as two readings that can disagree: what the machine could
  run, from the probe's GPU vendor and bound driver, and what the engine actually did, from
  `gpu_offload_unsupported`. Before the first load the second is reported as unknown rather than as
  a working GPU.

### Performance

- **The initial chunk is 582 kB, down from 813 kB.** 06-polish.md §6.4 asks for the Settings popup, the
  Code/Diff popup and the Activity chart to be lazy; two of the three were, and the Code/Diff popup was
  not — `ReviewDiff` imported it statically, which puts a module back in the entry chunk however many
  other importers use `lazy()`. Rollup had been printing that on every build ("dynamically imported …
  but also statically imported …") and nothing read it. Agent Chat (180 kB), Review Diff and the
  Working Page are now split too, so a window that opens on Overview parses the Overview.
- **`bundle-baseline.json` is enforced instead of decorative.** Nothing read it: it claimed the entry
  chunk was 1,545,228 bytes when it was 812,712, and described Monaco chunks the tree no longer emits.
  It is now a budget (`entryMaxBytes`, plus the modules that must have their own chunk) checked by
  `scripts/check-bundle.mjs` at the end of `pnpm build`. A build that pulls a lazy module back into the
  entry chunk fails with the module named.
- **The status bar stopped reconciling MCP servers six times a minute.** `GET /v1/mcp/servers` runs a
  full `control.refresh()` in the runtime — `overview-loader.ts` said so, in a comment asking that it
  not be put behind a timer without a cache, and then the connections poll put it behind a 10 s timer.
  `fetchMcpServers` now single-flights concurrent callers (the Overview tile and the status bar's first
  pass were two reconciliations in the same instant on every cold start) and serves background callers
  an answer up to 30 s old, while a settings page still gets the truth. `reloadMcp` seeds the cache and
  a tool toggle drops it, so no reader can be handed a stale status.
- **Both samplers stop while the window is hidden.** A minimised window was still making an HTTP round
  trip a second for meters nobody could see, plus the 10 s connections pass. They skip on
  `document.hidden` and take one fresh sample on the way back, so nothing shows pre-hide numbers.

### Fixed

- Settings → Advanced's pick-lists are the design's `Select`, not the platform's `<select>`, whose
  popup the browser paints with the OS colours — a white menu on a dark app, at a height the OS
  chose rather than the 28px row. The design-token guard now refuses a native `<select>` on any
  surface, so the next one fails a test instead of a screenshot.
- Settings → Hardware stopped claiming the probe cannot read the CPU model, the core/thread split,
  the GPU vendor or the card count. It has read all four since onboarding §3.2 needed them, and a
  settings page reporting a value as unavailable while the wizard three screens back prints it is
  the same defect as a fake number, in the other direction.

## [0.0.3] - 2026-08-11

Interface release: six surfaces rebuilt against the design canvas, and seven
defects where the interface asserted something untrue fixed at the producer.
Full notes in [`RELEASE_NOTES_v0.0.3.md`](./RELEASE_NOTES_v0.0.3.md).

### Fixed

- Assistant answers render block typography again (headings, lists, tables,
  blockquotes). The markdown pipeline was correct; Tailwind Preflight was
  removing the block styles and nothing restored them. No new dependency.
- Change review is reachable. Nothing emitted `DiffPart`s, so the review tally
  counted an empty set ("0 of 0" beside "1 hunk") and Apply was permanently
  disabled. The runtime now emits one part per file in a mutation call, before
  the approval gate resolves, with content-derived hunk ids that survive a
  re-emission. Accepting a subset works: the selection travels with the decision
  and the runtime narrows the call, refusing an empty selection rather than
  applying the whole thing.
- An approval request is retracted when the run it belonged to is gone, instead
  of rendering "already decided" beneath a live Approve control.
- A run that ends by calling `declare_complete` settles. The call has no
  executor, so it never resolved and the run indicator span for ever; the
  settlement is written inside the stream, where the terminal lifecycle is.
- Tool rows show measured durations rather than "—".
- Offline mode refuses the editor's provider calls. Ghost text and ⌘K resolved
  their model without the checked transport, so a cloud Run was refused while
  autocomplete on the same model was not; the transport is now passed at the one
  place that omitted it, and the guard drives the route over HTTP.
- The bundled MCP servers start in the packaged build. `--collect-submodules`
  imported the package in a build interpreter that could not see `services/`,
  collected nothing, and exited 0; the old `--help` smoke test returned before
  the import and could not have caught it.
- Appearance settings that did nothing are gone or wired: reduce motion is a
  real three-value preference read by every animated surface; the theme picker
  and density switch are removed with the reason stated in their place.
- Settings resolve in hosts with no usable `localStorage` (including the test
  environment), where every read had silently fallen back to the default and
  every write was a no-op.

### Added

- The Assistant is a full-window view and the one the app boots into: a session
  list, one conversation column at a fixed measure, a time-of-day greeting, a
  subtitle naming where the model runs and what that means for the data, and
  three workspace-derived openers that each say what they will do. `⌘0`, the
  Activity bar, or "View: Show Assistant".
- First run is a full-viewport surface with named steps and a running summary of
  what has been chosen. The step machine is unchanged.
- The first-run model step downloads from the catalog when **Enable model
  catalog** is on — three curated models, into the registry Settings → Models
  writes to. Off by default, where the step is the manual `.gguf` picker.
- Settings → First-time setup re-runs setup without claiming the app was never
  set up.
- `--zoc-measure`, `--zoc-font-display`, `--zoc-text-display` tokens; the display
  serif is reserved for the one headline on a surface.

### Known limitations

The Assistant view hides the Explorer, dock and right rail; the model catalog is
off by default, so a first run that leaves it off needs a `.gguf` already on
disk; one theme. `cargo clippy` remains red on untouched files (`fmt` is clean).

## [0.0.2] - 2026-07-25

Production-hardening patch release for the local-first agent runtime, advanced
editor, MCP/plugin ecosystem, terminal integration, and atomic workspace edit
flow.

### Implementation patches

- Added model-backed reasoning with bounded `<think>` extraction, strict
  structured planning, a 30-step ReAct tool loop, verification, remediation,
  pause/resume, and recovery-budget enforcement.
- Added persistent hybrid workspace context search using BM25/vector reciprocal
  rank fusion, token-budgeted context injection, conversation compression,
  file steering, and debounced incremental indexing.
- Completed Monaco LSP integration for TypeScript/JavaScript, Python, and Rust,
  including diagnostics, hover, definition, references, rename, status badges,
  Problems grouping, navigation, and agent-assisted fixes.
- Added cancellable inline completions and Cmd+K inline edits with stale-buffer
  protection, contextual prompts, reduced-motion support, undo grouping, edit
  animation, cursor reveal, and completion toasts.
- Completed MCP stdio hosting, framed JSON-RPC, configuration layering,
  namespaced tools, trust/permission gating, crash and timeout isolation,
  frozen-sidecar dispatch, built-in documentation/Git/web-search servers, and
  live settings controls.
- Added a constrained plugin worker sandbox and marketplace with bounded ZIP
  extraction, manifest validation, lifecycle timeouts, namespaced storage,
  command registration, update handling, and gateway-backed terminal tools.
- Added split terminal panes, profiles, pane focus shortcuts, bounded transcript
  capture, clickable output annotations, test/stack/progress parsing, and
  agent-terminal command correlation.
- Added workspace trust, destructive-intent detection, permission auditing,
  fail-closed approval handling, Rust atomic write/delete/patch transactions,
  rollback, path/symlink confinement, and pre-run Git checkpoints.
- Added approval-aware multi-file edit staging so Monaco animation occurs only
  after the gateway commits accepted review files.
- Added exact package-local ESLint tooling for generated shared TypeScript
  schemas and restored complete all-workspace lint coverage.

### Bug-fix patches

- Restored disconnected browser-preview saves while retaining real Tauri and
  connected-browser filesystem writes.
- Prevented stale inline completions, recursive Monaco refreshes, dirty-buffer
  overwrite, stale Cmd+K application, and multi-step edit continuation after
  user divergence.
- Fixed duplicate approval decisions by making settled rows immutable and
  ignoring rapid follow-up actions.
- Corrected completion-row wording, Composer/AgentPanel accessibility labels,
  current production snapshots, toolbar selectors, and icon mocks.
- Hardened benchmark persistence by validating untrusted JSON, preserving
  camelCase API aliases, using typed internal fields, and rejecting malformed
  quality scores.
- Narrowed model-stream frames after sentinel handling and documented the
  guarded optional `psutil` import for strict typing.
- Replaced ignored filesystem exceptions with scoped suppression and corrected
  mutable test fixtures and intentional external-output Unicode markers.
- Fixed MCP child reaping, serialization, timeout classification, workspace
  restart propagation, frozen executable dispatch, and first-save workspace
  configuration behavior.
- Fixed plugin archive expansion limits, startup and invocation failures,
  dynamic-import escapes, command revocation, and worker update reloads.
- Fixed terminal session deduplication, pre-creation subscriptions, pane/session
  synchronization, lifecycle ownership, and safe disposal.
- Fixed isolated-review application so accepted files commit atomically and
  checkpoint failures are reported without corrupting successful edits.

### Validation

- Frontend: 119 test files, 664 tests passed.
- Gateway: 823 passed, 1 skipped.
- Rust workspace: 49 unit tests plus doc tests passed.
- Schema drift, TypeScript typechecks, strict mypy (63 source files), Ruff,
  workspace ESLint, and Clippy with `-D warnings` passed.
- Production build passed for the Vite frontend, PyInstaller gateway sidecar,
  Rust hotpath/desktop crates, Tauri desktop binary, Debian package, RPM
  package, and portable Linux tarball.

### Release assets

- `Zoc AI_0.0.2_amd64.deb`
- `Zoc AI-0.0.2-1.x86_64.rpm`
- `zoc-studio-0.0.2-linux-x86_64.tar.gz`
- `SHA256SUMS`

## [0.0.1] - 2026-07-23

Preview release. Re-baselines the project version to `0.0.1` while the new
architecture stabilizes ahead of a public `1.0`.

### Added

- **About section** in Settings (product name, version, application ID,
  runtime, copyright, and a link to the project repository).
- Build-time app version injection (`__APP_VERSION__`) sourced from the
  canonical `VERSION` file, so the UI always reflects the shipped build.

### Changed

- Project version stamped to `0.0.1` across all manifests (`package.json`,
  `Cargo.toml`, `pyproject.toml`, `tauri.conf.json`).

## [2.0.0] - 2026-05-28

Full rewrite. The pre-rewrite Electron/Python codebase under `legacy/` has been
removed.

### Architecture

- **Desktop shell**: Tauri v2 (Rust) replaces the previous Electron container.
  Single-instance, loopback-only, no remote web origins.
- **Agent**: FastAPI sidecar (Python 3.11+) shipped as a single-file
  PyInstaller binary via Tauri's `externalBin`. No system Python required at
  runtime.
- **Hot path**: Standalone Rust crate `zoc-studio-hotpath` (PTY, fs watcher,
  code indexer) invoked as a child CLI from the agent. No PyO3 coupling.
- **Shared schema**: Pydantic v2 models are the single source of truth and are
  projected to TypeScript via `pnpm schema:generate`.
- **Frontend**: React + Vite + TypeScript + Tailwind + shadcn/ui. Talks to the
  agent over HTTP/WS on a port discovered from the Tauri shell.

### Features

- End-to-end agentic loop with permission gating and patch application.
- Per-workspace persistence (`desktop.json`) with legacy import flow.
- File system watcher with debounced `fs://changed` events.
- Secret storage via OS keyring.
- Streaming chat over SSE.
- Reproducible release pipeline (`make release` / `pnpm release`) that builds
  the frontend, bundles the sidecar, builds the Rust workspace, and produces
  per-OS Tauri installers under `dist/installers/`.
- Auto-update channel scaffolded (Tauri updater) with a documented placeholder
  endpoint, **disabled by default**.

### Breaking changes vs legacy

- The Electron app, its IPC protocol, and the `legacy/python/` agent are
  removed. Workspaces created by the legacy app can be imported on first run.
- Configuration files moved from `~/.config/zoc-studio-electron/` to the
  platform-appropriate Tauri config directory.
- Plugin/extension surface from the legacy app is **not** carried over.

### Out of scope for this release

- Code signing and notarization (documented in `README.md`; certs not bundled).
- Publication to package registries or app stores.
