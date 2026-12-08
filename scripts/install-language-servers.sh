#!/bin/sh
# Install the Monaco LSP language-server binaries from a single
# source-of-truth table that maps each Server_Binary to the command that
# installs it:
#
#   pyright-langserver         -> uv pip install pyright==<pinned>
#   typescript-language-server -> npm install -g typescript-language-server@<pinned> typescript@<pinned>
#   rust-analyzer              -> rustup component add rust-analyzer
#                                 (or the pinned prebuilt release binary)
#
# The table below is the one place these mappings live; the install logic and
# the failure summary both derive from it, and `make doctor` reports the same
# commands. A Server_Binary is therefore only ever handled or reported when its
# install command is known (Requirement 8.6).
#
# **Versions are not in this file** (P3 item 20). Every `<pinned>` above comes from
# `scripts/prebuilts.json` via `scripts/install_manifest.py`, because this script is
# not the only consumer: `make doctor` prints the same commands and
# `verify_language_servers.py` checks the two agree. Before the manifest these were
# three different ways of saying "whatever is current today", so two machines set up
# a week apart got different language servers.

set -e

# Repo root, so the manifest is found whatever directory this was invoked from.

# Repo root. `$0` when this is run as a script; `git` when it is *sourced* (a test
# doing `. ./scripts/install-language-servers.sh` sees `$0` as the shell, and a
# manifest path resolved from that points outside the repo).
LSP_REPO=$(CDPATH= cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd)
if [ ! -f "$LSP_REPO/scripts/install_manifest.py" ]; then
  LSP_REPO=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
fi

# One pinned spec out of the manifest.
lsp_pinned() {
  python3 "$LSP_REPO/scripts/install_manifest.py" "$@"
}

# Resolve every pinned spec once, and refuse to continue without them.
#
# Read here rather than inside the table's own substitutions: an `exit` inside a
# command substitution only ends that subshell, so a broken manifest would have
# printed an empty spec and let `uv pip install` resolve to latest — the exact
# failure the manifest exists to prevent.
lsp_init_pins() {
  [ -n "${LSP_PINS_READY:-}" ] && return 0
  LSP_PYRIGHT_SPEC=$(lsp_pinned --pypi-spec pyright) || LSP_PYRIGHT_SPEC=""
  LSP_TSLS_SPEC=$(lsp_pinned --npm-spec typescript-language-server) || LSP_TSLS_SPEC=""
  LSP_TS_SPEC=$(lsp_pinned --npm-spec typescript) || LSP_TS_SPEC=""
  if [ -z "$LSP_PYRIGHT_SPEC" ] || [ -z "$LSP_TSLS_SPEC" ] || [ -z "$LSP_TS_SPEC" ]; then
    echo "!! could not read pinned versions from scripts/prebuilts.json" >&2
    echo "   Refusing to install unpinned language servers (P3 item 20)." >&2
    exit 1
  fi
  LSP_PINS_READY=1
}

# ── Source of truth: "Server_Binary|install command", one row per server ─────
# `make doctor` prints the identical install command when a binary is missing,
# so the two never drift.
#
# The heredoc delimiter is deliberately *unquoted*: the specs expand when the table
# is printed, so the command a user is shown is the exact command that runs.
lsp_server_table() {
  lsp_init_pins
  cat <<TABLE
pyright-langserver|uv pip install $LSP_PYRIGHT_SPEC
typescript-language-server|npm install -g $LSP_TSLS_SPEC $LSP_TS_SPEC
rust-analyzer|rustup component add rust-analyzer
TABLE
}

# The Server_Binary names, in table order.
lsp_server_binaries() {
  lsp_server_table | cut -d'|' -f1
}

# Print the install command for a Server_Binary; exit non-zero when the binary
# is absent from the table (its install command is unknown, so it is not
# handled — Requirement 8.6).
lsp_install_command() {
  lsp_server_table | awk -F'|' -v want="$1" '
    $1 == want { sub(/^[^|]*\|/, ""); print; found = 1 }
    END { exit !found }
  '
}

# ── Install helpers ──────────────────────────────────────────────────────────

# True when a binary is already resolvable on PATH.
lsp_have() {
  command -v "$1" >/dev/null 2>&1
}

# Directory for downloaded binaries (rust-analyzer prebuilt fallback): prefer an
# existing cargo bin dir, else ~/.local/bin.
lsp_bin_dir() {
  if [ -n "${CARGO_HOME:-}" ] && [ -d "$CARGO_HOME/bin" ]; then
    printf '%s\n' "$CARGO_HOME/bin"
  elif [ -d "$HOME/.cargo/bin" ]; then
    printf '%s\n' "$HOME/.cargo/bin"
  else
    printf '%s\n' "$HOME/.local/bin"
  fi
}

# Run a table install command. The base tool (first word, e.g. uv/npm) must be
# on PATH; if it is not, report it and the exact command instead of failing hard.
lsp_run_install() {
  _binary="$1"
  _cmd="$2"
  _tool=${_cmd%% *}
  if ! lsp_have "$_tool"; then
    echo "!! Skipping $_binary: required tool '$_tool' is not on PATH" >&2
    echo "   Install '$_tool', then run: $_cmd" >&2
    return 1
  fi
  echo "==> $_cmd"
  # Deliberate word-splitting: table commands are simple, unquoted tokens.
  # shellcheck disable=SC2086
  $_cmd
}

# The platform → artifact mapping used to be a `uname` case ladder here. It lives in
# `scripts/prebuilts.json`'s `targets` table now (P3 item 20), so the version, the URL
# and the expected digest are decided in one place instead of three.

# Download the pinned rust-analyzer release binary (verify + gunzip + chmod +x) into a
# PATH directory — the "downloaded binary" arm of Requirement 8.1.
lsp_download_rust_analyzer() {
  _url=$(python3 "$LSP_REPO/scripts/install_manifest.py" --url rust-analyzer) || {
    echo "!! No pinned rust-analyzer for $(uname -s) $(uname -m); install it via rustup" >&2
    return 1
  }
  _dir=$(lsp_bin_dir)
  _tmp=$(mktemp -d)
  echo "==> Downloading rust-analyzer $(lsp_pinned --version rust-analyzer)"
  if lsp_have curl; then
    curl -fsSL "$_url" -o "$_tmp/rust-analyzer.gz"
  elif lsp_have wget; then
    wget -qO "$_tmp/rust-analyzer.gz" "$_url"
  else
    echo "!! Need curl or wget to download rust-analyzer" >&2
    rm -rf "$_tmp"
    return 1
  fi
  # Checked before it is unpacked: a digest mismatch must not become an installed
  # binary. When the manifest pins no digest this says the download was unverified
  # rather than staying quiet about it.
  if ! python3 "$LSP_REPO/scripts/install_manifest.py" --verify rust-analyzer "$_tmp/rust-analyzer.gz"; then
    rm -rf "$_tmp"
    return 1
  fi
  gunzip "$_tmp/rust-analyzer.gz"
  chmod +x "$_tmp/rust-analyzer"
  mkdir -p "$_dir"
  mv "$_tmp/rust-analyzer" "$_dir/rust-analyzer"
  rm -rf "$_tmp"
  echo "✓ Installed rust-analyzer to $_dir/rust-analyzer"
  case ":$PATH:" in
    *":$_dir:"*) ;;
    *) echo "!! $_dir is not on PATH; add it so rust-analyzer is found" >&2 ;;
  esac
}

# rust-analyzer: prefer `rustup component add`, else fall back to the prebuilt
# release binary (Requirement 8.1: "cargo/rustup or a downloaded binary").
lsp_install_rust_analyzer() {
  if lsp_have rustup; then
    echo "==> rustup component add rust-analyzer"
    if rustup component add rust-analyzer >/dev/null 2>&1 && lsp_have rust-analyzer; then
      echo "✓ Installed rust-analyzer via rustup"
      return 0
    fi
    echo "!! rustup did not expose rust-analyzer on PATH; downloading prebuilt binary" >&2
  fi
  lsp_download_rust_analyzer
}

# Install a single Server_Binary if it is not already present. Only binaries in
# the table (whose install command is known) are handled (Requirement 8.6).
lsp_install_one() {
  _binary="$1"
  _cmd=$(lsp_install_command "$_binary") || {
    echo "!! No known install command for '$_binary'; skipping" >&2
    return 1
  }
  if lsp_have "$_binary"; then
    echo "✓ $_binary already installed ($(command -v "$_binary"))"
    return 0
  fi
  case "$_binary" in
    rust-analyzer) lsp_install_rust_analyzer ;;
    *) lsp_run_install "$_binary" "$_cmd" ;;
  esac
}

# ── Install every language server in the table ───────────────────────────────
main() {
  echo "==> Installing Monaco LSP language servers"
  _failed=""
  for _binary in $(lsp_server_binaries); do
    if ! lsp_install_one "$_binary"; then
      _failed="$_failed $_binary"
    fi
  done
  echo ""
  if [ -n "$_failed" ]; then
    echo "!! Some language servers were not installed:" >&2
    for _binary in $_failed; do
      echo "   - $_binary : $(lsp_install_command "$_binary")" >&2
    done
    return 1
  fi
  echo "✓ All Monaco LSP language servers are installed"
}

# Sourcing this file must not install anything.
#
# `verify_language_servers.py` sources it to render the install table — the table is
# the source of truth and reading it should be free of side effects. Without this
# guard that read *ran the installer*, which is a foot-gun for any tool that wants to
# ask "what would you install?".
if [ -z "${LSP_SOURCED:-}" ]; then
  main "$@"
fi
