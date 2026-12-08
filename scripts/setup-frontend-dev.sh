#!/usr/bin/env bash
# Run the real local gateway and pnpm-managed Vite frontend as one lifecycle.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec python3 "$SCRIPT_DIR/dev_web.py" "$@"
