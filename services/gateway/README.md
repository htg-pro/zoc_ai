# `zocai-gateway`

FastAPI sidecar for Zoc Studio's transcripts, documents, retrieval, project memory,
and MCP hosting. The application factory is `zocai_gateway.app:create_app`.
The TypeScript Agent Runtime owns production AI execution, tools, permissions,
budgets, and run lifecycle. Python's retained inference routes forward through a
compatibility adapter; an unavailable Node runtime produces an explicit error.

## Run locally

From the repository root, with the uv workspace dependencies installed:

```sh
uv run python -m zocai_gateway.scripts.launch
```

The launcher defaults to `127.0.0.1` and an OS-assigned port, then prints
`ZOC_STUDIO_AGENT_PORT=<port>` after startup. `ZOC_STUDIO_GATEWAY_HOST` and
`ZOC_STUDIO_GATEWAY_PORT` override the bind address. The active workspace comes
from the desktop configuration, with `ZOC_STUDIO_WORKSPACE` as a fallback.
Production compatibility requests must match the canonical runtime's workspace
discovery descriptor.

For browser development, `pnpm dev:web` starts the frontend and the development
gateway on `127.0.0.1:3001`. That gateway adds confined `/api/fs` routes and checks
the client address, Host, and Origin before processing requests.

## Chat and workspace services

- Mounted chat uses the Node runtime's `/v1/runs` admission and versioned,
  sequenced structured transport. `POST /v1/agent/run` is a compatibility route
  for older clients and returns their stable `runId` plus the bound `canonicalRunId`.
- `GET /v1/agent/events?runId=...` projects canonical events into the legacy SSE
  format. Reconnect/replay follows the saved canonical binding; it does not start
  another execution engine.
- `POST /v1/agent/decision` submits approval, continuation, or review decisions.
  `POST /v1/agent/interject` queues steering for the agent's next tool step.
- `POST /v1/agent/runs/{runId}/cancel` stops one run. Replay, diary, and run-history
  endpoints support feed recovery and activity history.
- `/v1/sessions` and session message routes persist conversations. Session history
  is bounded and checked against the run's workspace; failed turns are not saved
  as successful assistant answers.
- Workspace indexing/context, MCP hosting, terminals, and hardware telemetry use
  this application. Inline inference forwards to Node. Language servers launch
  through the native desktop isolation bridge; the former Python launch route
  reports unavailable. Benchmark history remains readable, but production
  standalone benchmark execution is unavailable; use canonical inference receipts.

Compatibility run requests select `provider`, `model`, and `baseUrl`, with a stable
`runId` required for safe retries. Configure provider credentials in the native
vault; production compatibility requests reject inline API keys. The adapter binds
requests to the canonical runtime's workspace and run identity. Canonical local
admission requires the resident model's native
inference-verification evidence, then rechecks it after queueing. A health response
alone does not qualify a model. Python inference implementations remain injected
test seams. Local inference stays on the qualified loopback endpoint; cloud models
and external access require explicit consent through the canonical permission path.

## Security and authentication

Loopback bindings (`127.0.0.1`, `::1`, or `localhost`) admit control and telemetry
requests without any authentication. This is a known, intentional security
constraint: other processes on the same computer can reach these routes. A
loopback binding is not client isolation. The separately authenticated Node
runtime and native bridge enforce their own admission and permission boundaries.

A non-loopback binding requires `ZOC_STUDIO_GATEWAY_TOKEN`; the launcher refuses
to start without it. Protected routes reject missing or invalid credentials with
HTTP 401 before running the handler. Clients can send either
`Authorization: Bearer <token>` or `X-Zoc-Studio-Token: <token>`; comparison is
constant time. Gateway admission tokens and model provider API keys are separate.

## Validation

```sh
uv run pytest services/gateway/tests
```

Provider transport tests use injected HTTP responses. Socket and launcher
integration tests require an environment that permits local network sockets;
passing unit tests alone does not establish live provider connectivity.
