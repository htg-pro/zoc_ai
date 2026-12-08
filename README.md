# Zoc AI

Local-first agentic coding desktop app — llama.cpp-powered, shipped as a
Tauri v2 binary with a bundled FastAPI sidecar.

The integrated workbench is under release qualification. Current implementation,
automated checks, and remaining Linux acceptance gates are recorded in
[IMPLEMENTATION-STATUS.md](docs/IMPLEMENTATION-STATUS.md). Existing installer files
do not establish that the current source was built or tested.

**Version:** see [`VERSION`](./VERSION).

## Architecture

```
zoc-studio/
├── apps/
│   ├── desktop/          # Tauri v2 shell, secrets, processes, models, native filesystem
│   ├── frontend/         # React + Vite + TypeScript, editor and chat screens
│   └── agent-runtime/    # Node/AI SDK runtime, structured parts, tools and policies
├── services/
│   ├── gateway/          # Python workspace services, durable sessions, documents and MCP
│   └── mcp_servers/      # Bundled documentation, search and Git tools
├── crates/
│   ├── hotpath/          # Search/indexing, checkpoints, patches and bounded processes
│   └── hardware-probe/   # Hardware inventory and capability information
├── python/               # Evolution engine and migration/build guard
├── packages/
│   └── shared-types/     # Pydantic ↔ TS schema (source of truth)
└── scripts/              # Release pipeline (version, sidecar, zip)
```

### Process model

The Tauri supervisor starts the Python gateway, the TypeScript runtime, and
llama.cpp. The gateway defaults to an OS-assigned loopback port and announces
`ZOC_STUDIO_AGENT_PORT=<n>` after it is ready. The runtime waits for that endpoint
before launching. Native tool calls use a separate authenticated bridge.

Mounted chat and the task board use the TypeScript runtime's `/v1/runs` execution
path, with versioned structured messages, run identities, steering, approvals,
bounded delegation and reconnect cursors. Python stores sessions, transcripts,
checkpoints, knowledge and task records. Production legacy inference endpoints
adapt requests to Node through private launch discovery. Runtime failure is shown
as unavailable; it cannot select an independent Python engine. Legacy diary migration
preserves originals and imports inert historical sessions before the mounted session
list loads, with visible conflicts and failures.

Chat, tasks and editor AI share the local inference queue. Cancellation stops
visible output while retaining capacity until the provider response drains. The
mounted IDE includes exact filename/content search, selected replacement review,
workspace-scoped task permissions and checkpointed Git operations. Extension
commands/editor/storage/messages are connected. Extension commands use strict
executable/argv requests through the canonical run manager, require exact human
approval and their own isolated worktree, and retain durable receipts. Shell strings
are refused. Local extension archives can be previewed and installed in Settings;
storage failures remain visible and unreadable records are preserved.

The hotpath CLI and llama-server are shipped binaries. Native commands bound
their output and kill their process trees when cancelled or timed out. Autonomous
Linux commands require the bubblewrap adapter; missing isolation disables them.
Installed namespace enforcement remains a Linux qualification gate.

Each chat turn includes an inspectable inference receipt with its actual provider,
model, request state, first-output latency and provider token counters. Runtime
request timing and native llama decoding timing are shown separately. Missing or
inconsistent measurements stay unavailable. The installed Linux qualification
harness binds these receipts to the submitted run and samples process-tree RSS
and AMD device memory against a supplied hardware and model fixture; CPU runs
report VRAM as not applicable. These collectors still need a real installed-app
run before performance or release readiness can be claimed.

Unreadable saved sessions retain current turns and local input, pause sending and
draft saving, and expose an explicit restoration retry. Readable backup recovery
preserves original records and identifies the recovered predecessor. Installed
corruption/recovery workflows are authored and remain Linux qualification gates.

## Quickstart

Prereqs: Node ≥ 20, pnpm ≥ 9, Python ≥ 3.11 (`uv` recommended), Rust stable,
Tauri v2 system deps for your OS
([install](https://tauri.app/start/prerequisites/)).

```bash
# one-time
make install

# full stack: Tauri window → Vite → FastAPI sidecar → hotpath
pnpm dev
```

## Dev loop

```bash
pnpm dev               # full stack via Tauri
pnpm dev:web           # browser + real gateway, fixed workspace, POSIX hosts
pnpm dev:frontend      # frontend only (Vite on :1420)
pnpm dev:agent         # agent only (auto-picked loopback port)
cargo run -p zoc-studio-hotpath -- version
```

For browser development, run `ZOC_STUDIO_WORKSPACE=/absolute/project pnpm dev:web`.
It starts the real gateway on `127.0.0.1:3001` and Vite on `127.0.0.1:1420`,
stops both on exit, and exposes a bounded filesystem bridge for that fixed
workspace. The desktop sidecar does not expose those development filesystem
routes. Native model loading and OS dialogs require the desktop shell.

When running the services separately, set `ZOC_STUDIO_GATEWAY_PORT=3001` for
`pnpm dev:agent` to match the frontend development proxy.

Quality gates:

```bash
make check    # lint + typecheck + tests across JS / Python / Rust
make lint
make typecheck
make fmt
```

Pull requests run [application CI](.github/workflows/ci.yml): frontend and runtime
checks, bundle budgets, Python 3.11/3.13, and Rust tests/Clippy. The restored
`pnpm --filter @zoc-studio/frontend test:perf` checks actual mounted chat commits
and event bursts in jsdom; browser frame timing and GPU/inference performance
need a live host.

## Build / release

The canonical version lives in [`VERSION`](./VERSION). `scripts/stamp_version.py`
fans it out to every manifest (`package.json`, `Cargo.toml`,
`pyproject.toml`, `tauri.conf.json`).

```bash
make release           # frontend → sidecar → hotpath → Tauri → dist/
make zip               # release + produce zoc-studio-v<version>.zip
```

Both the release script and the zip script **fail hard** if installers are
missing — a "release" with no installers is a bug, not a soft warning:

- `scripts/release.sh` exits non-zero if the Tauri CLI is unavailable or if
  the Tauri build produces no installer artifacts in `dist/installers/`.
- `scripts/make_zip.sh` exits non-zero if `dist/installers/` is empty.
- `scripts/verify_zip.py` validates a finished zip: required files present,
  no forbidden paths (`node_modules`, `target`, `legacy`, caches…), and at
  least one installer artifact.

For CI matrices that produce per-OS installers separately and merge later,
use the explicit source-only flow:

```bash
make release-source-only   # bash scripts/release.sh --source-only
make zip-source-only       # also runs verify_zip.py --source-only
```

What `make release` does, step by step:

1. `python3 scripts/stamp_version.py` — stamp `VERSION` everywhere.
2. `pnpm --filter @zoc-studio/frontend build` — Vite production bundle.
3. `cargo build --release -p zoc-studio-hotpath` — Rust hot-path crate.
4. `python3 scripts/bundle_sidecar.py` — PyInstaller `--onefile` build of the
   FastAPI agent, copied to
   `apps/desktop/binaries/zoc-studio-agent-<rust-target-triple>` so Tauri's
   `externalBin` picks it up.
5. Bundle the Node runtime with `python3 scripts/bundle_sidecar.py --target runtime`
   and build llama-server with `python3 scripts/build_llamacpp.py`.
6. `pnpm --filter @zoc-studio/desktop build` — Tauri bundler. The gateway,
   Node runtime, hotpath, and llama-server are
   registered as `externalBin` in `tauri.conf.json`, so the installer ships
   these binaries next to the main executable. At runtime the Tauri shell
   resolves it via `current_exe()` and exports `ZOC_STUDIO_HOTPATH_BIN` to
   the agent sidecar — no reliance on `PATH` or a developer's `target/` dir.
   Tauri puts the native Linux bundles under `target/release/bundle/`.
   The release script collects the `.deb` and `.rpm` and creates a portable
   `.tar.gz` under `dist/installers/`.

The integrated release targets Linux x86_64. Windows and macOS packaging and
qualification follow the Linux release.

### Linux CI release builds

Push a `v*` tag matching `VERSION` or select that tag in a manual workflow run.
CI tests the tagged source and builds independent CPU and Vulkan Linux packages.
Each build produces `.deb`, `.rpm` and portable `.tar.gz` packages with verified
contents, checksums and provenance. The Vulkan packages require a Vulkan loader
and a compatible GPU driver. The workflow uploads both sets of candidate packages
and records pending installed qualification. A separate six-job matrix installs
each format for both backends in fresh runtime containers. The Debian package
uses Debian 13 slim, RPM uses Fedora 44, and the portable archive uses Ubuntu
24.04. Native package
managers resolve the declared libraries. The portable case installs the runtime
libraries listed in its release provenance, verifies the tarball, and unpacks it
in a private directory. The portable CI job stops the installer after it stages
the desktop executable, checks that the version directory is still unpublished,
then retries with the same archive. The clean-install report includes the
archive and staged executable hashes.
The RPM jobs interrupt librpm during payload unpacking, remove the temporary
files from that transaction, and retry through DNF. Each job checks RPM ownership
and hashes for all installed executables.
The Debian jobs interrupt `dpkg` during unpacking, verify the half-installed
state, and explicitly reinstall the same archive through APT. They check
package ownership and executable hashes before the offline smoke.
Each case then starts the installed app and checks both sidecar protocols as an
unprivileged user with loopback-only networking. Its evidence retains the
actual image digest, package inventory, executable checks and startup result.
Supply the successful build's run ID and attempt to the paired installed
qualification workflow. It verifies that all six clean-install reports match
the exact installed CPU and AMD Vulkan manifests, including recovery results
for all three formats on both backends. Release publication follows
installed app, model and hardware qualification. [Installed qualification](./scripts/fixtures/DESKTOP_QUALIFICATION.md)
[`release.yml`](./.github/workflows/release.yml)

Run `make release` locally to build packages on a supported Linux host.

### Code signing & notarization

Out of scope for the default build. To enable:

- **macOS**: set `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`,
  `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`,
  then re-run `make release`. Tauri will sign and notarize automatically.
- **Windows**: configure `tauri.bundle.windows.certificateThumbprint` (or
  set `WINDOWS_CERTIFICATE` / `WINDOWS_CERTIFICATE_PASSWORD`).
- **Linux**: no signing required; sign the `.tar.gz` out-of-band with
  `gpg --detach-sign` (or rely on the GitHub Release page checksums).

### Auto-update

Release builds keep automatic updates disabled at the native command boundary.
The release manifest also requires an inactive updater configuration. Enabling
the updater requires a qualified signed feed, interrupted-update recovery, and
installed data-preservation tests. The release process records these gates in
[IMPLEMENTATION-STATUS.md](docs/IMPLEMENTATION-STATUS.md).

## Troubleshooting

- **`tauri: command not found`** — install the Tauri CLI:
  `pnpm --filter @zoc-studio/desktop add -D @tauri-apps/cli`.
- **Sidecar bundling fails** — install PyInstaller:
  `uv pip install pyinstaller`. Re-run `make sidecar`.
- **Webview missing on Linux** — install `webkit2gtk-4.1`, `libsoup-3.0`,
  and platform Tauri prerequisites.
- **Frontend can't reach agent** — check the workflow logs; the agent prints
  `ZOC_STUDIO_AGENT_PORT=<n>` on startup. The Tauri shell only forwards
  loopback URLs.
- **Schema drift CI failure** — edit Pydantic models, run
  `pnpm schema:generate`, commit both Python and TS sides.
- **App ships stale code after a rebuild** — the Tauri bundle ships the Python
  sidecar and hotpath as prebuilt `externalBin`s. `beforeBuildCommand` runs
  `scripts/prepare_tauri_build.sh` to rebuild the frontend **and** regenerate
  those binaries on every `tauri build`, so a direct build can't ship an old
  sidecar. If you bundle the sidecar yourself first, set
  `ZOC_STUDIO_SKIP_PREPARE=1` to skip the (slow) re-bundle.

## Conventions

- **Loopback only.** Never bind the agent to a public interface.
- **Schema drift is a CI failure.** Pydantic is the source of truth.
- **No silent fallbacks.** If a piece can't start, fail loudly with a clear
  error.

## Developer docs

Start with the mounted chat's [actions](apps/frontend/src/screens/agent-chat-actions.ts)
and [transcript store](apps/frontend/src/screens/agent-chat-store.ts), the
[gateway](services/gateway/src/zocai_gateway/), and the separate
[runtime](apps/agent-runtime/src/). Tests sit beside frontend/runtime modules
and under `services/gateway/tests`; `make check` runs the workspace quality gates.

See [`CHANGELOG.md`](./CHANGELOG.md) for release history.
