# `@zoc-studio/desktop`

Tauri v2 shell. Loads the Vite dev server (`apps/frontend`) in dev and the
built frontend in prod. On launch it spawns the FastAPI agent sidecar via the
shell plugin, reads `ZOC_STUDIO_AGENT_PORT=<n>` from stdout, and exposes the
port to the frontend via the `agent_port` Tauri command.

## Sidecar binaries

`tauri.conf.json` declares the Python Gateway, the Node Agent_Runtime, the Rust
hotpath, and `llama-server` as external bins. The packaging phase produces one
native binary for each and places it at `apps/desktop/binaries/<name>-<triple>`.
During dev, `pnpm dev` runs `scripts/stage_dev_binaries.py` so all four launch
artifacts exist before Tauri starts; `pnpm dev:agent` remains available for
running the Gateway manually.

## Bundled inference engine (llama.cpp)

`llama-server` is built from source pinned at `vendor/llama.cpp` (a submodule)
by `scripts/build_llamacpp.py`, which `stage_dev_binaries.py` calls last. A
clean checkout plus `make dev` therefore yields a working local engine with no
manual llama.cpp install.

Freshness is keyed on the **pinned submodule commit**, recorded next to the
staged binary as `llama-server-<triple>.commit` — not on mtime, because
`git submodule update` rewrites every file's mtime while leaving the code
identical, which would rebuild a 200k-line C++ tree on every checkout.

At runtime `llama_server.rs` resolves three candidates in order: the engine the
user installed and selected in Settings → Runtime (`~/.zoc-studio/engines/<id>/`,
whose directory is also put on the child's library path), then the binary beside
the app executable (the bundled sidecar; Tauri strips the triple on install),
then `llama-server` on `PATH`. A selection whose file has been deleted falls
through rather than failing the spawn. Which path was taken is logged, reported
in `llamacpp_status` as `binary_source`, and appears in the in-app log tail, so a
spawn failure names the reason.

**The engine registry** (`engine_registry.rs`, `engine_install.rs`) is how a
build other than the bundled one gets there: `ggml-org/llama.cpp`'s release API
is the manifest, GitHub's per-asset `sha256` digest is what the download is
verified against, and an asset without one is refused rather than installed
unchecked. Nothing is fetched until the user asks — the list is a button, not a
page load — and the request goes through the same `net_guard` gate as the model
catalog.

**Acceleration:** Metal is enabled on macOS (`GGML_METAL`, kernels embedded);
every other platform builds CPU-only *by default*, and a CPU-only build makes
the picker's VRAM control a no-op — llama.cpp warns `no usable GPU found` and
ignores `-ngl`, so the weights land in system memory. Installing an accelerated
build from the registry is the other way out of that, and Settings → Runtime
draws both readings side by side. Opt in per build machine
with `ZOC_LLAMACPP_GPU=vulkan|cuda|hip` (plus
`ZOC_LLAMACPP_GPU_TARGETS=gfx1101` to build one HIP architecture instead of
every one the toolchain knows). Not the default because such a binary links its
GPU loader at process start and then refuses to run at all on a machine without
it — worse than no offload, so a release for other people stays `off`. The
flavour is part of the staleness key, so switching rebuilds rather than reusing
the CPU binary. Builds are portable by default —
`GGML_NATIVE=OFF`, because upstream's standalone default of `-march=native`
produces a binary that SIGILLs on any user CPU lacking those instructions. For
a faster local-only build, set `ZOC_LLAMACPP_NATIVE=1`.

**Toolchain:** CMake is required; Ninja is optional (CMake falls back to
Make/MSBuild, just slower). `make doctor` reports both plus the pinned commit.

## Model catalog (Hugging Face)

`model_catalog.rs` backs Settings → Models → Browse catalog: search Hugging
Face for GGUF repos, download a quantization, and register it as an ordinary
local model. It is the only part of the app that talks to Hugging Face.

**Off by default.** `catalog_enabled` in `~/.zoc-studio/desktop.json` ships
`false`, and every network-touching command refuses with `{"kind":"disabled"}`
before a URL is constructed — so a user who never enables it makes no requests
to huggingface.co. The switch is on the Installed tab.

Downloads land in `~/.zoc-studio/models/<owner>__<repo>/<filename>`, streamed to
a `.part` file and renamed only after the size check passes, so an interrupted
download can never be mistaken for a usable model. A `.part.json` sidecar beside
it records the expected total and the `ETag`/`Last-Modified` the server sent,
which is what makes resume safe: the `Range` response's validators are compared
against the sidecar's before a byte is appended, and a mismatch discards the
prefix and restarts from zero rather than splicing two different files together.
A `200` answer to a ranged request restarts too — a server that ignores `Range`
sends the whole body, and appending that would duplicate the prefix. Two
downloads stream at a time; the rest queue.

Deletion (`model_catalog_delete_weights`) is confined to that models root by
canonicalizing both paths and comparing prefixes, after resolving symlinks —
a model registered by hand from elsewhere on disk is only forgotten, never
deleted. A file `llama-server` currently holds open is refused; disconnect it
first.

Fit badges are estimates from file size against total RAM/VRAM, not a trial
load. When hardware can't be measured, no badge renders rather than a guess.

Gated repos are listed and marked, with the download action disabled: v1 sends
no auth token, so a gated download would 401 after the user waited for it.

### Bumping the llama.cpp version

```sh
git submodule update --remote vendor/llama.cpp   # or: checkout a tag inside it
cd vendor/llama.cpp && git checkout b<NNNNN> && cd -
git add vendor/llama.cpp                          # stages the new gitlink only
make dev                                          # commit changed -> rebuilds
```

The commit is the only thing that changes in the diff — one line. Review the
upstream range before staging it, then verify `make dev` produces a working
`llama-server` and the app reaches `Ready` before committing. Check upstream's
release notes for CMake option renames; the flags live in
`scripts/build_llamacpp.py`.
