"""Launch the actual gateway with the local browser filesystem extension."""

from __future__ import annotations

import sys

import uvicorn

from zocai_gateway.dev_app import DEV_GATEWAY_PORT, create_dev_app, resolve_dev_workspace
from zocai_gateway.scripts.launch import silence_polled_access_logs
from zocai_gateway.settings import GatewaySettings

HELP_TEXT = """Zoc Studio local browser development gateway

Serves the real FastAPI gateway and confined /api/fs routes at
http://127.0.0.1:3001. Use pnpm dev:web to also run the frontend at
http://127.0.0.1:1420 and manage both processes together.

The workspace is fixed when the process starts:
  ZOC_STUDIO_WORKSPACE  explicit developer-selected directory (default cwd)

The development gateway always binds 127.0.0.1:3001.
"""


def main() -> int:
    if any(arg in {"-h", "--help"} for arg in sys.argv[1:]):
        print(HELP_TEXT, end="")
        return 0
    if sys.argv[1:]:
        print("Use --help for browser development gateway options", file=sys.stderr)
        return 2
    settings = GatewaySettings.from_env().model_copy(
        update={"host": "127.0.0.1", "port": DEV_GATEWAY_PORT, "auth_token": None}
    )
    root = resolve_dev_workspace()
    print(f"Browser development workspace: {root}", flush=True)
    app = create_dev_app(root, settings=settings, lazy_index=True)
    silence_polled_access_logs()
    uvicorn.run(app, host="127.0.0.1", port=DEV_GATEWAY_PORT, proxy_headers=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
