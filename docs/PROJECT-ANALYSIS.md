# Zoc AI project analysis

Reviewed 11 November 2026, against the current working tree.

This document records the initial assessment before implementation. The subsequent fixes and current verification results are tracked in [IMPLEMENTATION-STATUS.md](IMPLEMENTATION-STATUS.md); findings below are historical evidence, not a list of still-open bugs.

## Overall assessment

Zoc AI is a substantial local-first coding desktop application. It combines a React editor and chat interface, a Rust/Tauri desktop core, llama.cpp inference, Python workspace services, and a newer TypeScript agent runtime. The project has extensive unit and property tests, shared contracts, native process supervision, and explicit permission and network policies.

I would treat this checkout as an application in active migration, with release blockers. The most important problems are gaps between the mounted UI and the newer runtime, inconsistent enforcement across execution paths, filesystem rollback confinement, and timeout behavior. Several existing quality gates also fail. Adding more features before resolving these boundaries would increase the cost of the migration.

This was a read-only source review with existing checks and bounded reproductions. Application source was not changed. The analysis covers first-party architecture, major flows, security, reliability, frontend behavior, tests, packaging, and documentation. It is not an exhaustive audit of upstream llama.cpp or every dependency.

## What is actually in the project

- **apps/frontend:** React 18, TypeScript, Vite, Tailwind 3, Zustand, Monaco, xterm, Radix primitives, and shared composer/Markdown components. The current screens include onboarding, Overview, WorkingPage, AgentChat, ReviewDiff, Activity, and a settings modal.
- **apps/desktop:** Tauri v2/Rust. Owns workspace selection, Python and Node sidecars, secrets, authenticated runtime bridge, model residency, engine/model downloads, hardware fit, checkpoint application/rollback, terminal/filesystem integration, LAN sharing, and shutdown.
- **services/gateway:** FastAPI/Pydantic Python service. Despite its name, it still executes the current UI's agent runs, in addition to serving indexing, context, sessions, transcripts, diary, MCP, and other workspace services.
- **apps/agent-runtime:** Node/TypeScript service built around AI SDK's ToolLoopAgent. Implements providers, tool execution, rules/skills, hooks, permissions, approvals, plans, transcript recovery, compaction, streaming, and bounded run queues.
- **crates/hotpath:** Rust indexing/search, PTY, filesystem watching, patch transactions, and checkpoints. **crates/hardware-probe** handles machine/hardware inventory.
- **packages/shared-types:** Python Pydantic contracts and generated TypeScript types. Schema drift checking currently passes.
- **python/zocai_evolution:** Verified trajectory capture and gated distillation scaffold. The default bus is in-memory; the distiller is explicitly a stub. Real training and weight feedback are not implemented product capabilities.
- **python/zocai_migration:** Build-gated migration/deletion policy and CLI. This package is outside the root uv workspace and its tests are outside the root pytest testpaths.
- **services/mcp_servers:** Bundled documentation, web search, and Git-history MCP tools.
- **scripts/.github:** Development staging, schema/policy gates, packaging, pinned engine/prebuilt tooling, and release publishing.
- **server/index.js:** An older web development backend that still exists and is still launched by a setup script. It implements a separate, weaker API and agent loop.
- **vendor/llama.cpp:** Upstream inference engine source. This review checked its integration rather than auditing the upstream implementation.

The canonical VERSION and current manifests report **0.0.1**. The README's claim of 0.0.2 and its `services/agent` architecture are stale.

### Current process and chat flow

```mermaid
flowchart TD
    Desktop["Tauri desktop core"] --> UI["React webview"]
    Desktop --> Python["Python gateway / workspace services"]
    Desktop --> Node["TypeScript agent runtime"]
    Desktop --> Llama["llama.cpp local model server"]
    UI -->|"Current chat: /v1/agent/*"| Python
    Python --> Pipeline["ModeRouter → FSM / ReAct pipeline"]
    Pipeline --> Provider["Local or cloud model"]
    Pipeline --> Workspace["Workspace files, tools, checks, diary"]
    Node -->|"/v1/runs"| ToolLoop["AI SDK tool loop, permissions, compaction"]
    ToolLoop --> Bridge["Authenticated Rust workspace bridge"]
    Node -->|"History, MCP, index"| Python
    NewTransport["ZocChatTransport: no production UI caller"] -.-> Node
```

The distinction between those chat paths is material. The current mounted `AgentChat` uses `/v1/agent/run`, events, decisions, cancellation, and interjection on the Python service. The new `ZocChatTransport` contains `/v1/runs` logic, but no production code constructs it. The TypeScript service is supervised and implements substantial functionality; that does not establish that the current chat UI uses that functionality.

Sources: [AgentChat](../apps/frontend/src/screens/AgentChat.tsx), [active chat actions](../apps/frontend/src/screens/agent-chat-actions.ts), [new transport](../apps/frontend/src/features/chat/wire/zoc-transport.ts#L270), [runtime composition](../apps/agent-runtime/src/composition.ts), [desktop composition](../apps/desktop/src/lib.rs).

### Scale and maintainability

A filesystem inventory found approximately **152,000 lines in source-classified files** and **89,000 lines in separate test-classified files**, including comments, across the first-party areas above. Rust inline tests are counted with their source files, so these are not pure production-code measurements. The separate gateway tests were included; vendor, dependencies, caches, build outputs, and graph outputs were excluded.

Large files worth splitting along behavior boundaries include:

- `apps/frontend/src/lib/store.ts`: 5,215 lines.
- `apps/desktop/src/model_catalog.rs`: 3,941 lines.
- `apps/desktop/src/llama_server.rs`: 3,416 lines.
- `services/gateway/src/zocai_gateway/run_pipeline.py`: 3,306 lines.
- `services/gateway/src/zocai_gateway/app.py`: 2,869 lines.
- `apps/desktop/src/runtime_bridge.rs`: 2,570 lines.

File length alone is not a defect. Here it increases the difficulty of tracking ownership across old and new stores, runtimes, and permission systems. The screen/action/store separation in the newer frontend and the per-run composition in the TypeScript runtime provide useful patterns to extend.

## Prioritized findings

P1 means resolve before relying on the affected behavior in a production release. P2 means a functional or maintainability problem that should follow in the stabilization work. Conditional findings state the required entry point or trigger.

### 1. P1 — Checkpoint rollback can write outside the workspace

Rollback validates that a recorded path is lexically relative, then uses `root.join(path)` without checking the current symlink topology. After a checkpoint is created, replacing a parent directory with a symlink can redirect rollback into another directory.

A temporary-directory reproduction using the actual hotpath crate captured `src/a`, replaced `src` with a symlink to a separate directory, then observed rollback overwrite that directory's `a` file. The native `workspace_rollback` command calls this store directly; the runtime bridge uses the same store. This establishes a rollback confinement defect, independent of whether the current UI exposes every receipt control.

**Action:** Confine every restore/delete destination against a trusted checkpoint root, including existing ancestors and symlinks, before staging the transaction. Preserve atomicity on refusal and test changed parent-directory topology.

Evidence: [rollback](../crates/hotpath/src/checkpoint.rs#L372), [native command](../apps/desktop/src/patch.rs#L395).

### 2. P1 — Workspace MCP commands start before a trust decision

Production enables MCP startup and reads a workspace's `.zoc/mcp.json`. Enabled stdio definitions are started during application startup and workspace rebind. Eligibility checks whether the server is enabled and uses stdio; no workspace trust/permission gate protects the initial subprocess launch. Later tool-call approval cannot prevent startup side effects. The child also inherits the gateway's environment.

A mock-session reproduction observed an arbitrary command from a temporary workspace configuration start without an approval decision. No arbitrary subprocess was executed during the review.

**Action:** Require a workspace trust decision before launching repository-defined commands, bind approval to the command/configuration, and minimize inherited environment variables.

Evidence: [production launch](../services/gateway/src/zocai_gateway/scripts/launch.py#L259), [MCP host startup](../services/gateway/src/zocai_gateway/context/mcp_host/host.py#L133), [eligibility](../services/gateway/src/zocai_gateway/context/mcp_host/mcp_config.py#L197).

### 3. P1 — Python inference bypasses enforced offline mode

The active Python inference helpers send provider HTTP requests without consulting the live offline policy. Native network tools and the newer TypeScript runtime have offline checks, but they do not guard this Python path.

With `ZOC_OFFLINE=1`, a mocked provider call still reached the transport for a remote chat-completions URL and returned the mocked answer. No external request was sent.

**Action:** Apply the live offline policy at Python run admission and immediately before each outbound inference request, while allowing intended local inference destinations. Cover streaming, retries, and provider discovery consistently.

Evidence: [HTTP inference](../services/gateway/src/zocai_gateway/model_runtime.py#L1250), [streaming inference](../services/gateway/src/zocai_gateway/model_runtime.py#L1286), [shared offline policy](../services/gateway/src/zocai_gateway/net_guard.py#L115).

### 4. P1 — Python run timeout does not stop its worker

`asyncio.wait_for(asyncio.to_thread(execute_run, ...))` times out the awaiting task, not the running thread. The handler marks failure and closes the stream without setting the worker's cooperative cancellation flag. The pipeline's side-effect boundaries consult that flag.

A bounded ASGI reproduction with a delayed injected worker confirmed a failed/closed run with `is_cancelled=False`; the worker wrote a temporary marker afterward. This exercised the real route's worker seam, rather than a real provider or edit pipeline. The implementation consequently permits continued work after the user is told the run failed.

**Action:** Set cancellation on timeout, propagate it into provider/tool operations, and keep execution ownership/concurrency accounting until the worker actually settles. Verify that no new side effects start after cancellation.

Evidence: [timeout handling](../services/gateway/src/zocai_gateway/app.py#L2600), [cancellation check](../services/gateway/src/zocai_gateway/run_pipeline.py#L2314).

### 5. P1 — Bundled documentation MCP bypasses URL restrictions

`fetch_docs` accepts arbitrary URLs, follows redirects, and reads the response body without the native URL guard, private-address rejection, workspace network allowlist, or response-size cap. It is automatically approved in the bundled MCP configuration. The generic permission adapter identifies network actions only for the exact name `fetch_url`.

A mocked request to a link-local metadata address reached the documentation tool's HTTP transport and returned success. No metadata service was contacted. When this MCP server is enabled and reachable, a model-supplied URL can reach private services that the native network tool would refuse.

**Action:** Share destination, redirect, and response-limit enforcement across native and MCP network tools. Represent network capability as metadata rather than one hardcoded tool name.

Evidence: [docs fetch](../services/mcp_servers/docs.py#L81), [docs handler](../services/mcp_servers/docs.py#L169), [MCP default approval](../services/gateway/src/zocai_gateway/context/mcp_host/mcp_config.py#L243), [permission classification](../services/gateway/src/zocai_gateway/permissions.py#L210).

### 6. P1, conditional — Older development server exposes a weaker filesystem/command boundary

`scripts/setup-frontend-dev.sh` still starts `server/index.js`. This server binds `0.0.0.0`, allows wildcard CORS, and exposes filesystem mutation without authentication. Its `safePath` uses a string prefix, accepting sibling paths with the same prefix and not resolving symlinks. Its command allowlist checks the beginning of a command before passing the full string to `execSync`.

A sandboxed JavaScript probe confirmed a sibling-directory path was accepted and a command beginning with an allowed prefix plus an additional command was handed to the shell function. The shell function was stubbed; no injected command executed. This concerns the old development server when launched, not the primary Tauri sidecar's admission policy.

**Action:** Retire this server and repoint its setup script to the real workspace service, or give it equivalent loopback/authentication/confinement controls and avoid shell-string execution. The Vite comment claiming this file was deleted is incorrect.

Evidence: [setup entry point](../scripts/setup-frontend-dev.sh#L145), [path check](../server/index.js#L76), [shell execution](../server/index.js#L235), [listener](../server/index.js#L842).

### 7. P1 — Chat can keep rendering at animation-frame cadence while idle

`AgentChat` derives fresh `TurnView` objects on each render and passes them into `useFrameCoalesced` with an element-identity comparison. A scheduled state commit produces fresh objects again, schedules another frame, and repeats. The hook still runs when the completed transcript selects the uncoalesced output.

A bounded React/jsdom probe using the real hook reproduced **14 renders and 13 scheduled frames in 200 ms** after one otherwise unchanged rerender. This proves the hook interaction; it is not a desktop CPU or frame-time benchmark.

**Action:** Coalesce stable source data before deriving views, or memoize the derived views with correct dependencies. Add a settled-transcript render-count regression check.

Evidence: [caller](../apps/frontend/src/screens/AgentChat.tsx#L954), [fresh objects](../apps/frontend/src/screens/agent-chat-store.ts#L478), [identity comparison and scheduling](../apps/frontend/src/features/chat/commit-discipline.ts#L38).

### 8. P1 — Workspace switching bypasses settings isolation

The current WorkingPage action calls the raw workspace bridge, ignores its boolean failure result, and publishes the picked root. It does not flush pending workspace settings or reload the new workspace's scope. The older store implementation contains that sequence, showing it is a known requirement.

Previous workspace overrides can remain effective, a pending write can land under the newly selected root, and a failed native switch can leave the displayed root inconsistent with the desktop core. This is a current-source call-path finding.

**Action:** Use one workspace-switch coordinator that flushes the old scope, requires native success, reloads effective settings, and updates dependent stores together.

Evidence: [current switch](../apps/frontend/src/screens/working-page-actions.ts#L216), [bridge failure result](../apps/frontend/src/lib/tauri-bridge.ts#L976), [existing scope handling](../apps/frontend/src/lib/store.ts#L1496).

### 9. P2 — Active chat runs omit prior conversational turns

The Python run request has no session/history field and ignores extra fields. Its pipeline starts fresh memory with the system instruction and current prompt. The durable session-message endpoint exists but this run path does not read it. Project memory and reopening a diary are separate mechanisms and do not supply the conversation's previous turns.

**Action:** Connect the mounted UI to the history-aware runtime after parity verification, or add a stable session identifier and transcript loading to the Python path. Test a follow-up whose answer requires facts only present in an earlier turn.

Evidence: [request contract](../services/gateway/src/zocai_gateway/mode_router.py#L120), [memory initialization](../services/gateway/src/zocai_gateway/run_pipeline.py#L2461), [provider message assembly](../services/gateway/src/zocai_gateway/model_runtime.py#L827).

### 10. P2 — An unloaded local model blocks selected cloud models

`useMissingModel` returns the first configured local model whenever no local model is resident. WorkingPage and AgentChat use that condition to disable sending, independently of the selected provider. A configured but unloaded GGUF can therefore prevent an otherwise ready cloud request.

**Action:** Derive readiness from the selected model/provider and its actual dependencies.

Evidence: [predicate](../apps/frontend/src/shell/runtime.ts#L617), [submission gate](../apps/frontend/src/screens/AgentChat.tsx#L1289).

### 11. P2 — Sidebar history uses the live-run path

The sidebar calls `enterAgentChat` for every diary row, including settled runs whose replay stream has been forgotten. `reopenAgentChat` already exists to load the durable diary and is used by Activity. Old runs opened from the sidebar can show only the prompt and a failed connection.

**Action:** Route settled runs through diary recovery and use live subscriptions only for active runs.

Evidence: [sidebar action](../apps/frontend/src/App.tsx#L263), [durable recovery](../apps/frontend/src/screens/agent-chat-actions.ts#L114).

### 12. P2 — Model/provider changes do not refresh composer choices

`loadWorkingPage` snapshots the model and provider registries, then watches only llama status. The app invokes it on startup/onboarding changes; settings registry edits do not refresh the composer list.

**Action:** Subscribe to registry changes or explicitly invalidate/reload model choices after settings mutations.

Evidence: [snapshot](../apps/frontend/src/screens/working-page-actions.ts#L188), [loader lifetime](../apps/frontend/src/App.tsx#L207).

### 13. P2, TypeScript path — Workspace-services endpoint can become stale

The Node runtime receives the Python service URL once in its startup environment. If Python is not ready, this can be `127.0.0.1:0`; if Python restarts independently, the running Node process retains its old URL. Repeating requests to a fixed failed URL does not rediscover the service.

**Action:** Resolve the current workspace-services endpoint through a live bridge/state file, or restart dependent runtime clients after Python endpoint changes.

Evidence: [URL capture](../apps/desktop/src/sidecar.rs#L1125), [immutable client option](../apps/agent-runtime/src/tools/workspace-client.ts#L51).

### 14. P2, runtime bridge — Command deadlines do not bound descendant processes

The bridge kills only the direct child on timeout and then joins stdout/stderr reader threads without a deadline. Shell descendants can keep those pipes open. Extracting the actual wait function and running a harmless temporary probe with a 50 ms timeout returned after about **2,001 ms**, because the descendant continued holding the descriptors.

**Action:** Manage process groups/job objects, terminate descendants, and bound output draining. Also limit captured output size.

Evidence: [timeout and joins](../apps/desktop/src/runtime_bridge.rs#L1451).

## Verification and quality gates

### Checks that passed

- Frontend typecheck, **2,625 tests across 193 files**, and lint with six warnings.
- Frontend production build and its bundle guard. Entry bundle **604.3 kB of a 620.0 kB budget**, about 97%; **189.72 kB gzip**. Fifteen required modules are split into lazy chunks; 43 JavaScript chunks were emitted.
- Agent-runtime typecheck and **607 unit tests across 42 files**.
- Desktop Rust tests: **411 passed, two ignored**. These tests do not establish a packaged desktop end-to-end result.
- Hotpath **40 tests** and hardware-probe **nine tests**, using offline Cargo dependencies.
- **208 focused gateway tests** across permissions, network/offline policy, modes, MCP, state/indexing, and pipeline behavior.
- Shared TypeScript typecheck/lint and Python-to-TypeScript schema drift check.
- Dependency-policy, lint-suppression-policy, and traceability command checks. The traceability command reports 190 guarded files.
- Auxiliary Python suite with an explicit migration-source PYTHONPATH: **239 passed, two failed**, out of 241 collected.

### Checks that failed or could not complete

- **Auxiliary failure:** `scripts/tests/test_traceability.py:95` requires more than 200 guarded files; the refactored tree has 190. The standalone traceability command passes, so the test and command disagree about coverage expectations.
- **Auxiliary failure:** The migration Python build check reports two type errors in `run_history.py:211`. The list narrowing leaves values typed as `object`, incompatible with `max` and `int | None`.
- **Python lint:** `ruff check .` reports five issues: unsorted schema `__all__`, unsorted `__slots__`, one unused noqa, one test import-order violation, and one mutable class default in a test.
- **Canonical Python typecheck:** Checking gateway plus the shared Python package encounters a missing generator import in a test and a NumPy stub syntax/target-version mismatch. An alternate source-focused invocation also exposes the run-history errors and three unused type-ignore diagnostics. These are not a clean Python typecheck result.
- **Frontend performance suite:** `test:perf` exits with “No test files found.” Its config includes `*.perf.test.*`, but none exist. The remaining fixture references a missing entry module. The ordinary unit test suite does not replace these performance checks.
- **Gateway full suite:** 1,248 tests collected, then the Starlette/AnyIO TestClient portal hung on a health test. A minimal FastAPI app without repository code reproduced the hang in this environment. It is a verification limitation, not an established gateway regression.
- **Runtime HTTP integration:** Loopback listeners were refused with `EPERM` in this sandbox. The fixtures then timed out. An attempted localhost-only escalation could not run because automatic approval review failed with HTTP 503 (approval service unavailable). The suite was stopped; it is unverified, not green, and the observed fixture failures are not established product regressions.

No real cloud-provider inference, GGUF load, GPU performance measurement, signed installer build, packaged desktop launch, or end-to-end UI session was performed. The network reproductions used mocks. Filesystem effects were confined to temporary fixtures.

### CI and release concerns

The only visible GitHub workflow builds/smoke-tests llama-server on three OSes and publishes previously committed Linux packages. It runs on tags/manual dispatch, not pull requests, and does not run the application test/typecheck/lint suite.

The local `make check` includes Python/JS/Rust gates, but `pnpm check` has a different scope and omits Python tests and the full JS test command. Root pytest also does not collect the evolution/migration suites by default. A clean-looking check can consequently omit meaningful verification.

The release script falls back from frozen-lockfile installation to a regular install. This can change dependency resolution during a release instead of failing reproducibly. Auto-update is intentionally inactive with an empty signing public key. The source-only release path builds a narrower set of components than a complete installer.

**Action:** Add a PR workflow with explicit component checks, unify documented gate semantics, include the supporting Python packages deliberately, and require lockfile consistency in release builds. Exercise one packaged-app smoke scenario after sidecar staging.

Sources: [workflow](../.github/workflows/release.yml#L1), [root gates](../package.json), [Makefile](../Makefile), [testpaths](../pyproject.toml#L35), [release install](../scripts/release.sh#L35).

## Additional observations

- **TypeScript sandbox policy:** The permission gate marks all execute actions as sandboxable, and sandboxed mode automatically allows them. The Rust bridge confines the command's working directory but starts it as an ordinary user process, without a filesystem/process sandbox. A policy-level probe allowed a Python command capable of writing outside the workspace while reporting an isolated sandbox; the command was not executed. Treat this as a high-priority policy gap in the parallel TypeScript subsystem before connecting it to the UI. Either implement real process isolation or require approval and accurately describe the available confinement. Sources: [action classification](../apps/agent-runtime/src/permissions/gate.ts#L219), [sandbox policy](../apps/agent-runtime/src/permissions/engine.ts#L195), [command execution](../apps/desktop/src/runtime_bridge.rs#L1398).
- **Runtime test selection:** The package's unit and integration commands omit `src/http/__tests__/run-routes.policy.test.ts`. Include it explicitly so running the advertised test command exercises the policy-route contract.
- **Contrast:** Small enabled UI labels use `text-text-3`, but the token test classifies it as “large text.” Its ratio on the main surface is approximately 3.79:1, below the 4.5:1 normal-text threshold. Text around 10.5–11.5 px does not qualify for the large-text exception. Correct the semantics of the guard and the affected enabled labels.
- **Bundle headroom:** The measured entry is near its existing budget. This is an observed size, not evidence of slow loading. Preserve lazy boundaries and restore actual performance measurement before adding heavy entry dependencies.
- **Documentation:** Root, gateway, shared-types, and evolution READMEs understate or misdescribe current behavior. Some linked developer documentation does not exist. Source comments also contain completed-task assertions that no longer match the working tree.
- **Migration ownership:** Two run contracts, permission systems, transcript mechanisms, and multiple frontend stores remain. Name the authoritative path for each feature and require parity/integration evidence before retiring alternatives.
- **Graph navigation:** Graphify was used first, as requested. The graph contains 62,546 nodes and 155,843 links; 42,245 nodes have vendor sources. No wiki index exists. Broad queries were truncated and mixed upstream/older vocabulary, so findings were checked against current source rather than treating graph relationships as runtime proof.
- **Working tree:** Before this report, status showed 117 modified entries, 426 deleted entries, and 136 untracked entries, with directories collapsed by Git. These are entry counts, not untracked-file counts. The analysis applies to this in-progress working tree, not a clean tagged release.

## Recommended stabilization sequence

1. **Close the security boundaries:** symlink-safe rollback; trust-gated MCP startup; consistent offline/URL enforcement; retire or harden the old development server.
2. **Make termination reliable:** cancel Python workers on timeout and bound native descendant-process shutdown/output collection.
3. **Repair the mounted experience:** stable chat rendering, atomic workspace switching, selected-provider readiness, durable sidebar history, and registry refresh.
4. **Choose and connect the run architecture:** make a deliberate migration decision for `/v1/agent/*` versus `/v1/runs`; verify history, approvals, tool calls, cancellation, compaction, and persistence through the actual UI.
5. **Restore release gates:** fix existing lint/typecheck/test failures, restore performance coverage, add PR CI and packaged-app smoke validation, then refresh documentation.

The existing test and native infrastructure make stabilization feasible. The highest-return work is making the actual user path obey the guarantees that the individual subsystems already intend to provide.

## Report artifacts

The written report is saved in the workspace. A typechecked `.canvas.tsx` companion is saved in the thread visualization directory. Registering it in the app’s managed canvas directory was not executed: automatic approval review returned HTTP 503. The review service failure is not a determination that the file write is unsafe.
