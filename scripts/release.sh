#!/usr/bin/env bash
# Reproducible release: frontend -> sidecar -> hotpath -> Tauri bundle -> dist/
#
# Modes:
#   (default)       FULL release. Requires the Tauri CLI + a build host that
#                   can produce at least one native installer. Fails hard
#                   otherwise — a "release" with no installers is a bug.
#   --source-only   SOURCE-only build. Stamps versions and builds frontend +
#                   Rust crates so the tree is buildable, but skips sidecar
#                   bundling and Tauri bundling. Used inside CI matrices where
#                   per-OS installers are produced separately and merged later,
#                   or to validate the source tree on a host that can't bundle.
#   --update-qualification  Tagged Linux build for installed signed update trials.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

MODE="full"
for arg in "$@"; do
  case "$arg" in
    --source-only) MODE="source-only" ;;
    --update-qualification) MODE="update-qualification" ;;
    *) echo "!! Unknown arg: $arg" >&2; exit 2 ;;
  esac
done

VERSION="$(cat VERSION | tr -d '[:space:]')"
DESKTOP_OUTPUT="target/release"
INSTALLER_OUTPUT="dist/installers"
PROFILE_ARGS=()
if [ "$MODE" = "update-qualification" ]; then
  DESKTOP_OUTPUT="target/update-qualification/release"
  INSTALLER_OUTPUT="dist/update-qualification"
  PROFILE_ARGS=(--update-qualification)
fi
if [ "${ZOC_RELEASE_REQUIRE_TAGGED_SOURCE:-0}" = "1" ] || [ "$MODE" = "update-qualification" ]; then
  python3 scripts/release_manifest.py --check-source
fi
echo "==> Zoc AI release ${VERSION} (mode: ${MODE})"
if [ "$MODE" != "source-only" ] && [ "$(uname -s)" != "Linux" ]; then
  echo "!! The integrated release qualifies Linux first; use --source-only on this host." >&2
  exit 1
fi

# 0. Stamp version everywhere.
echo "==> Stamping version manifests"
python3 scripts/stamp_version.py
if [ "${ZOC_RELEASE_REQUIRE_TAGGED_SOURCE:-0}" = "1" ] || [ "$MODE" = "update-qualification" ]; then
  python3 scripts/release_manifest.py --check-source
fi
if [ "$MODE" = "update-qualification" ]; then
  TAURI_CONFIG="$(python3 scripts/release_manifest.py --tauri-overlay "${PROFILE_ARGS[@]}")"
fi

# 1. Frontend.
echo "==> Building frontend"
pnpm install --frozen-lockfile
pnpm --filter @zoc-studio/frontend build
python3 scripts/check_bundle.py

# 2. Rust hot-path crate -> bundled into Tauri as a second externalBin.
echo "==> Building hotpath crate (release)"
cargo build --release --locked -p zoc-studio-hotpath

echo "==> Staging hotpath binary for Tauri externalBin"
TRIPLE="${ZOC_STUDIO_TARGET_TRIPLE:-$(rustc -vV | awk '/^host:/ {print $2}')}"
HP_SUFFIX=""
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) HP_SUFFIX=".exe" ;;
esac
HP_SRC="target/release/zoc-studio-hotpath${HP_SUFFIX}"
HP_DST="apps/desktop/binaries/zoc-studio-hotpath-${TRIPLE}${HP_SUFFIX}"
if [ ! -f "$HP_SRC" ]; then
  echo "!! Expected hotpath binary at $HP_SRC but it is missing." >&2
  exit 1
fi
mkdir -p apps/desktop/binaries
cp -f "$HP_SRC" "$HP_DST"
chmod +x "$HP_DST" || true
echo "==> Hotpath staged at $HP_DST"

if [ "$MODE" = "source-only" ]; then
  echo "==> --source-only: skipping sidecar bundle, Tauri bundle, and artifact collection."
  echo "==> Source tree is stamped and frontend/hotpath are built."
  exit 0
fi

# 3. FastAPI sidecar -> single-file executable.
echo "==> Bundling agent sidecar"
PYINSTALLER_VERSION="$(python3 scripts/install_manifest.py --version pyinstaller)"
if ! uv run --package zocai-gateway --with "pyinstaller==$PYINSTALLER_VERSION" python3 scripts/bundle_sidecar.py --target python; then
  echo "!! Sidecar bundling failed; cannot continue with Tauri build." >&2
  exit 1
fi

# The prepare hook is skipped below, so release must explicitly rebuild the Node runtime too.
echo "==> Bundling agent runtime"
if ! python3 scripts/bundle_sidecar.py --target runtime; then
  echo "!! Agent runtime bundling failed; cannot continue with Tauri build." >&2
  exit 1
fi

# 3b. llama.cpp engine -> the fourth externalBin (Model_Catalog R11.1, R13.3).
# Must run before Tauri: its bundler resolves every externalBin up front and
# aborts with "resource path ... doesn't exist" if the engine is missing. The
# script is freshness-aware (keyed on the pinned submodule commit), so this is
# a no-op rebuild when the engine is already current.
echo "==> Building llama-server from the vendored submodule"
if ! python3 scripts/build_llamacpp.py; then
  cat >&2 <<EOF
!! Building the vendored llama.cpp engine failed.
!! A full release REQUIRES the engine: without it the app ships unable to run
!! any model. Install CMake + a C++ toolchain (see \`make doctor\`), or run
!! \`git submodule update --init\` if vendor/llama.cpp is empty.
EOF
  exit 1
fi
ENGINE_SRC="apps/desktop/binaries/llama-server-${TRIPLE}${HP_SUFFIX}"
if [ ! -f "$ENGINE_SRC" ]; then
  echo "!! Expected the engine at $ENGINE_SRC but it is missing." >&2
  exit 1
fi

# 4. Tauri bundle (per-OS installers). FAIL HARD if the CLI is missing or
# the build does not produce any installer artifacts — a release without
# installers is a bug, not a soft warning.
echo "==> Building Tauri bundles"
if ! (command -v cargo-tauri >/dev/null 2>&1 \
      || pnpm --filter @zoc-studio/desktop exec tauri --version >/dev/null 2>&1); then
  cat >&2 <<EOF
!! Tauri CLI is not available in this environment.
!! A full release REQUIRES the Tauri CLI and a supported build host.
!! Install with: pnpm --filter @zoc-studio/desktop add -D @tauri-apps/cli
!! Or rerun with: bash scripts/release.sh --source-only
EOF
  exit 1
fi
# Remove native bundles from earlier versions before Tauri runs; otherwise the
# collector below would copy stale installers into the current release.
echo "==> Removing stale native bundle outputs"
rm -rf "$DESKTOP_OUTPUT/bundle"

# We just built the frontend, hotpath, gateway, runtime, and engine above, so tell Tauri's
# beforeBuildCommand (scripts/prepare_tauri_build.sh) to skip — otherwise it
# would redo the slow sidecar bundle a second time.
TAURI_ARGS=(--bundles deb,rpm)
if [ "$MODE" = "full" ]; then
  TAURI_CONFIG="$(python3 scripts/release_manifest.py --tauri-overlay)"
fi
if [ -n "$TAURI_CONFIG" ]; then
  TAURI_ARGS+=(--config "$TAURI_CONFIG")
fi
if [ "$MODE" = "update-qualification" ]; then
  CARGO_TARGET_DIR="$ROOT/target/update-qualification" ZOC_STUDIO_SKIP_PREPARE=1 \
    pnpm --filter @zoc-studio/desktop build "${TAURI_ARGS[@]}" --features signed-update-qualification
else
  ZOC_STUDIO_SKIP_PREPARE=1 pnpm --filter @zoc-studio/desktop build "${TAURI_ARGS[@]}"
fi

# 5. Collect artifacts into dist/.
echo "==> Preparing $INSTALLER_OUTPUT/"
rm -rf "$INSTALLER_OUTPUT"
mkdir -p "$INSTALLER_OUTPUT"
# Tauri v2 emits bundles under target/release/bundle/<format>/...
# Linux package formats produced by this release: .deb, .rpm, and .tar.gz
# (the .tar.gz is generated by the post-build step below).
if [ -d "$DESKTOP_OUTPUT/bundle" ]; then
  echo "==> Collecting Tauri bundles into dist/installers/"
  # File-shaped installers.
  while IFS= read -r -d '' f; do
    cp -a "$f" "$INSTALLER_OUTPUT/"
  done < <(find "$DESKTOP_OUTPUT/bundle" -type f \
    \( -name '*.deb' -o -name '*.rpm' \
       -o -name '*.msi' -o -name '*.exe' -o -name '*.dmg' \) -print0)
  # macOS .app is a directory; copy the whole bundle.
  while IFS= read -r -d '' d; do
    cp -aR "$d" "$INSTALLER_OUTPUT/"
  done < <(find "$DESKTOP_OUTPUT/bundle" -type d -name '*.app' -prune -print0)
fi
# hotpath CLI binary
if [ "$MODE" = "full" ] && [ -f target/release/zoc-studio-hotpath ]; then
  cp target/release/zoc-studio-hotpath dist/ || true
elif [ "$MODE" = "full" ] && [ -f target/release/zoc-studio-hotpath.exe ]; then
  cp target/release/zoc-studio-hotpath.exe dist/ || true
fi

# 5b. Linux: build a portable .tar.gz from the release binaries. Tauri v2 has
# no built-in tar.gz target, so we pack the desktop binary plus every
# externalBin into a single archive that runs without a package manager.
#
# The externalBin list is READ FROM tauri.conf.json rather than written out
# here. It used to be three hand-copied blocks, and when the llama.cpp engine
# became the fourth entry this step was not updated — so the tarball shipped an
# app with no engine to start, while the .deb/.rpm bundles (built by Tauri
# itself, from the same list) were fine. A missing entry fails at runtime with
# "No such file or directory" the moment the app reaches for it, which no
# build-time check here would have caught.
if [ "$(uname -s)" = "Linux" ] && [ -f "$DESKTOP_OUTPUT/zoc-studio" ]; then
  TARBALL="$INSTALLER_OUTPUT/zoc-studio-${VERSION}-linux-x86_64.tar.gz"
  STAGE="$(mktemp -d)"
  trap 'rm -rf -- "$STAGE"' EXIT
  PKG_DIR="${STAGE}/zoc-studio-${VERSION}"
  mkdir -p "${PKG_DIR}/bin"
  cp -a "$DESKTOP_OUTPUT/zoc-studio" "${PKG_DIR}/bin/"
  while IFS= read -r name; do
    BIN_SRC=""
    if [ -f "apps/desktop/binaries/${name}-${TRIPLE}${HP_SUFFIX}" ]; then
      BIN_SRC="apps/desktop/binaries/${name}-${TRIPLE}${HP_SUFFIX}"
    fi
    if [ -z "$BIN_SRC" ]; then
      echo "!! ${name} is an externalBin in tauri.conf.json but is missing from both" >&2
      echo "!! target/release/${name}${HP_SUFFIX} and" >&2
      echo "!! apps/desktop/binaries/${name}-${TRIPLE}${HP_SUFFIX}." >&2
      exit 1
    fi
    cp -a "$BIN_SRC" "${PKG_DIR}/bin/${name}${HP_SUFFIX}"
    chmod +x "${PKG_DIR}/bin/${name}${HP_SUFFIX}" 2>/dev/null || true
  done < <(python3 -c "
import json
with open('apps/desktop/tauri.conf.json', encoding='utf-8') as handle:
    conf = json.load(handle)
for entry in conf['bundle']['externalBin']:
    print(entry.rsplit('/', 1)[-1])
")
  chmod +x "${PKG_DIR}/bin/zoc-studio" 2>/dev/null || true
  # Each executable is already present under bin/. Do not duplicate the staged
  # externalBin directory: it doubles the compressed payload and can exceed
  # Git hosting's per-file size limit without adding runtime functionality.
  for doc in README.md VERSION LICENSE CHANGELOG.md; do
    [ -f "$doc" ] && cp -a "$doc" "${PKG_DIR}/" || true
  done
  tar -C "${STAGE}" -czf "${TARBALL}" "zoc-studio-${VERSION}"
  rm -rf "${STAGE}"
  trap - EXIT
  echo "==> Linux .tar.gz: ${TARBALL}"
fi

shopt -s nullglob
installers=("$INSTALLER_OUTPUT"/*)
shopt -u nullglob
if [ "${#installers[@]}" -eq 0 ]; then
  echo "!! Tauri build completed but produced NO installers in $INSTALLER_OUTPUT/." >&2
  echo "!! Check $DESKTOP_OUTPUT/bundle/ and the bundle target list in tauri.conf.json." >&2
  exit 1
fi

echo "==> Release artifacts written to $INSTALLER_OUTPUT/"
python3 scripts/release_manifest.py "${PROFILE_ARGS[@]}"
if [ "$MODE" = "update-qualification" ]; then
  python3 scripts/verify_linux_packages.py --out "$INSTALLER_OUTPUT" --update-qualification
fi
ls -la "$INSTALLER_OUTPUT/" || true
