/**
 * Workspace-client rules discovery — zoc-agent-chat-rebuild R30.1, R6.3, R6.6.
 *
 * Feature: zoc-agent-chat-rebuild, R30.1, R6.3, R6.6.
 *
 * Task 9.4's transport half. Three things are pinned: the request is a GET with
 * no body (the Python route takes no arguments and a POST would mean inventing
 * one), a transport failure is reported rather than thrown (R6.6, so a
 * restarting Workspace_Services degrades a Run to "no rules" instead of ending
 * it), and the client satisfies `RulesDiscoveryClient` structurally — which is
 * what lets `discoverRulesVia` adapt it without `agent/` importing `tools/`.
 */

import { describe, expect, it, vi } from "vitest";

import { taskCommandRunner, WorkspaceClient } from "../workspace-client.ts";
import { discoverRulesVia, type RulesDiscoveryClient } from "../../agent/system-instructions.ts";

function clientWith(fetchImpl: typeof fetch): WorkspaceClient {
  return new WorkspaceClient({
    bridgeUrl: "http://127.0.0.1:9/bridge",
    servicesUrl: "http://127.0.0.1:9",
    token: "token-0123456789",
    fetchImpl,
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

it("makes a bounded, authenticated readiness query to the desktop bridge", async () => {
  const fetchImpl = vi.fn(async () => json({ resident_models: [] }));
  const client = clientWith(fetchImpl);
  await expect(client.readyLocalModels()).resolves.toEqual({
    ok: true,
    value: { resident_models: [] },
  });
  expect(fetchImpl).toHaveBeenCalledWith(
    "http://127.0.0.1:9/bridge/models/ready",
    expect.objectContaining({
      method: "POST",
      body: "{}",
      headers: expect.objectContaining({ authorization: "Bearer token-0123456789" }),
      signal: expect.any(AbortSignal),
    }),
  );
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(client.readyLocalModels(cancelled.signal)).resolves.toMatchObject({
    ok: false,
    code: "run_cancelled",
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("serializes bounded commands and never sends another command after kernel refusal", async () => {
  const blocked = {
    ok: false,
    code: "task_command_resource_limit",
    message: "The command reached the task's memory limit.",
  };
  let finish!: (response: Response) => void;
  const fetchImpl = vi.fn(
    (_url: string, _init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const budget = { taskId: "task-1", limits: { cpuPercent: 50, memoryMiB: 128, maxProcesses: 16 } };
  const controller = new AbortController();
  const run = taskCommandRunner(
    clientWith(fetchImpl as typeof fetch),
    budget,
    "/repo",
    controller.signal,
  );
  const first = run({ command: "make", runId: "run-1" });
  const next = run({ command: "pytest", runId: "run-1" });
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
  expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
    command: "make",
    run_id: "run-1",
    require_isolation: true,
    expected_workspace_root: "/repo",
    task_resources: budget,
  });
  finish(json(blocked, 409));
  await expect(first).resolves.toMatchObject(blocked);
  await expect(next).resolves.toMatchObject(blocked);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  controller.abort();
  await expect(run({ command: "make" })).rejects.toMatchObject({ name: "AbortError" });
});

it("discovers due schedules using the scoped paginated Workspace Services route", async () => {
  const first = "00000000-0000-0000-0000-000000000001";
  const next = "00000000-0000-0000-0000-000000000002";
  const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
    json({ sessions: [next], next }),
  );
  const client = clientWith(fetchImpl as typeof fetch);
  const signal = new AbortController().signal;
  await expect(client.dueTaskSessions("/a b", first, signal)).resolves.toMatchObject({
    ok: true,
    value: { sessions: [next], next },
  });
  expect(fetchImpl).toHaveBeenCalledWith(
    `http://127.0.0.1:9/v1/tasks/due-sessions?expectedWorkspaceRoot=%2Fa+b&after=${first}`,
    expect.objectContaining({ method: "GET", signal }),
  );
  fetchImpl.mockResolvedValueOnce(json({ sessions: [first], next: first }));
  await expect(client.dueTaskSessions("/a b", first, signal)).resolves.toMatchObject({ ok: false });
  fetchImpl.mockResolvedValueOnce(
    json({ detail: { code: "task_scope_mismatch", message: "The workspace changed." } }, 409),
  );
  await expect(client.dueTaskSessions("/a b", null, signal)).resolves.toEqual({
    ok: false,
    code: "task_scope_mismatch",
    message: "The workspace changed.",
    retryable: false,
  });
});

it("captures a retained workspace and restores it under a fresh native run identity", async () => {
  const workspace = {
    ownerRunId: "old",
    root: "/workspace/.zoc/worktrees/old",
    branch: "zoc/run/old",
    base: "a".repeat(40),
    device: "1",
    inode: "2",
    commonGitDir: "/workspace/.git",
    headCommit: "a".repeat(40),
  };
  const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) =>
    json(
      url.endsWith("capture-isolation")
        ? workspace
        : { isolated: true, runId: "new", root: workspace.root, workspace },
    ),
  );
  const client = clientWith(fetchImpl as typeof fetch);
  await client.captureIsolation("old", "/workspace", workspace);
  await client.restoreIsolation({
    runId: "new",
    ownerRunId: "old",
    previousRunId: "previous",
    checkpointRunId: "source",
    readOnly: false,
    expectedWorkspaceRoot: "/workspace",
    expectedWorkspace: workspace,
  });
  expect(JSON.parse(fetchImpl.mock.calls[0]![1]!.body as string)).toEqual({
    run_id: "old",
    expected_workspace_root: "/workspace",
    expected_workspace: workspace,
  });
  expect(JSON.parse(fetchImpl.mock.calls[1]![1]!.body as string)).toEqual({
    run_id: "new",
    owner_run_id: "old",
    previous_run_id: "previous",
    checkpoint_run_id: "source",
    read_only: false,
    expected_workspace_root: "/workspace",
    expected_workspace: workspace,
  });
  await client.isolateRun("first", "/workspace");
  expect(JSON.parse(fetchImpl.mock.calls[2]![1]!.body as string)).toEqual({
    run_id: "first",
    expected_workspace_root: "/workspace",
  });
});

describe("command cancellation", () => {
  it("aborts the native HTTP request and reports cancellation as terminal", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Stopped", "AbortError")),
            { once: true },
          );
        }),
    );
    const pending = clientWith(fetchImpl as typeof fetch).runCommand({
      command: "sleep",
      args: ["20"],
      signal: controller.signal,
    });
    expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, code: "run_cancelled", retryable: false });
  });

  it("does not start a command after its run was stopped", async () => {
    const fetchImpl = vi.fn(async () => json({}));
    const signal = AbortSignal.abort();
    const result = await clientWith(fetchImpl as typeof fetch).runCommand({
      command: "touch",
      signal,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, code: "run_cancelled", retryable: false });
  });
});

describe("WorkspaceClient.discoverRules", () => {
  it("GETs the session rules route with no body", async () => {
    const fetchImpl = vi.fn(async () => json({ active: false, documents: [] }));
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).discoverRules(
      "sess/one",
    );

    expect(outcome.ok).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    // The session id is a path segment, so it is encoded.
    expect(url).toBe("http://127.0.0.1:9/v1/sessions/sess%2Fone/rules");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.headers).not.toHaveProperty("content-type");
  });

  it("normalizes documents, defaulting a missing error to null", async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        active: true,
        sources: [".zoc/rules/style.md"],
        rules: "prefer clarity",
        documents: [
          { path: ".zoc/rules/style.md", content: "prefer clarity", error: null },
          { path: ".zoc/rules/binary.md", content: null, error: "not UTF-8" },
          { path: "AGENTS.md", content: "run the tests" },
        ],
      }),
    );

    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).discoverRules("s1");
    expect(outcome).toEqual({
      ok: true,
      value: [
        { path: ".zoc/rules/style.md", content: "prefer clarity", error: null },
        { path: ".zoc/rules/binary.md", content: null, error: "not UTF-8" },
        { path: "AGENTS.md", content: "run the tests", error: null },
      ],
    });
  });

  it("treats a response with no documents as no rules", async () => {
    const fetchImpl = vi.fn(async () => json({ active: false, sources: [], rules: "" }));
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).discoverRules("s1");
    expect(outcome).toEqual({ ok: true, value: [] });
  });

  it("reports an unreachable service as retryable rather than throwing (R6.6)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).discoverRules("s1");

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.retryable).toBe(true);
  });

  it("reports a 404 as not retryable — an unknown session stays unknown", async () => {
    const fetchImpl = vi.fn(async () => json({ detail: "unknown session: s1" }, 404));
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).discoverRules("s1");

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.retryable).toBe(false);
  });

  it("reports a missing services URL without a network call", async () => {
    const fetchImpl = vi.fn();
    const client = new WorkspaceClient({
      bridgeUrl: "http://127.0.0.1:9/bridge",
      servicesUrl: null,
      token: "token-0123456789",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const outcome = await client.discoverRules("s1");
    expect(outcome.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("is accepted by the assembler's discovery port by shape alone", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ documents: [{ path: "AGENTS.md", content: "run the tests", error: null }] }),
    );
    // The structural assignment *is* the assertion: `agent/` declares the port,
    // `tools/` implements it, and neither imports the other's concrete type.
    const port: RulesDiscoveryClient = clientWith(fetchImpl as unknown as typeof fetch);

    expect(await discoverRulesVia(port)("s1")).toEqual([
      { path: "AGENTS.md", content: "run the tests", error: null },
    ]);
  });
});

/**
 * The path here is the whole point of these tests.
 *
 * 9.9 records that the design specified the benchmark proxy against
 * `BenchmarkStore.history`'s *signature* and never confirmed an HTTP route, and that
 * assuming a path was the one way the task could ship broken. The route was located
 * before the client was written — `GET /v1/model-benchmarks?modelId=<id>` in
 * `zocai_gateway/app.py`, with the query parameter aliased to `modelId` — and this is
 * where that verification stops being a note in a task file.
 */
describe("WorkspaceClient.benchmarkHistory", () => {
  it("GETs the verified Gateway route with modelId as a query parameter", async () => {
    const fetchImpl = vi.fn(async () => json({ modelId: "qwen2.5-coder", runs: [] }));
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).benchmarkHistory(
      "qwen2.5-coder:7b",
    );

    expect(outcome.ok).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    // A model id contains `:` and `/`, so it is encoded rather than interpolated raw.
    expect(url).toBe("http://127.0.0.1:9/v1/model-benchmarks?modelId=qwen2.5-coder%3A7b");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("keeps only the three fields the picker reads, defaulting a missing rate to null", async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        modelId: "m1",
        runs: [
          {
            id: "b2",
            createdAt: "2026-07-30T00:00:00Z",
            averageTokensPerSecond: 24.5,
            prompts: [],
          },
          { id: "b1", createdAt: "2026-07-29T00:00:00Z" },
        ],
      }),
    );
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).benchmarkHistory("m1");

    expect(outcome).toEqual({
      ok: true,
      value: {
        modelId: "m1",
        runs: [
          { id: "b2", createdAt: "2026-07-30T00:00:00Z", averageTokensPerSecond: 24.5 },
          { id: "b1", createdAt: "2026-07-29T00:00:00Z", averageTokensPerSecond: null },
        ],
      },
    });
  });

  it("reads an unmeasured model as an empty history, not as a failure", async () => {
    // `BenchmarkStore.history` answers 200 with no runs for a model it has never seen,
    // which is what lets R13.12's no-figure case be told apart from a service that
    // could not answer.
    const fetchImpl = vi.fn(async () => json({ modelId: "never-run", runs: [] }));
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).benchmarkHistory(
      "never-run",
    );

    expect(outcome).toEqual({ ok: true, value: { modelId: "never-run", runs: [] } });
  });

  it("reports a transport failure rather than throwing (R6.6)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).benchmarkHistory("m1");

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("workspace_unavailable");
      expect(outcome.retryable).toBe(true);
    }
  });
});

/**
 * Apply and rollback — zoc-agent-chat-rebuild R10.5, R10.6, R10.7, R10.15, task 18.7.
 *
 * The bridge answers in snake_case and these two results are the only multi-word ones on this
 * client, so they are mapped rather than cast. The cast was the original code, and it failed
 * silently in the one field that matters most: `checkpoint_id` read as `checkpointId` is
 * `undefined`, so an apply that *was* checkpointed reported that it was not — and the plan card
 * renders that as "this cannot be rolled back here".
 */
describe("WorkspaceClient.applyHunks and .rollback", () => {
  it("maps the bridge's snake_case apply response onto the declared shape", async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        plan_id: "plan_1",
        checkpoint_id: "ckpt_17_0001",
        applied: [
          { path: "src/a.ts", action: "modify", created: false, deleted: false, bytes_written: 42 },
          { path: "src/b.ts", action: "delete", created: false, deleted: true, bytes_written: 0 },
        ],
      }),
    );
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).applyHunks({
      planId: "plan_1",
      runId: "run_1",
      files: [{ path: "src/a.ts", action: "modify", unifiedDiff: "@@ -1 +1 @@\n-a\n+b\n" }],
    });

    expect(outcome).toEqual({
      ok: true,
      value: {
        planId: "plan_1",
        checkpointId: "ckpt_17_0001",
        provenance: null,
        applied: [
          { path: "src/a.ts", action: "modify", created: false, deleted: false, bytesWritten: 42 },
          { path: "src/b.ts", action: "delete", created: false, deleted: true, bytesWritten: 0 },
        ],
      },
    });

    // R10.5's "identifying the Run" is only true if the run id is on the wire.
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      plan_id: "plan_1",
      run_id: "run_1",
      model_id: "",
      conversation_mode: "",
      prompt_hash: "",
      timestamp: "",
      transcript_uri: "",
    });
  });

  it("reports an absent checkpoint as null rather than as undefined", async () => {
    const fetchImpl = vi.fn(async () => json({ plan_id: "plan_1", applied: [] }));
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).applyHunks({
      planId: "plan_1",
      files: [{ path: "src/a.ts", action: "delete" }],
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.checkpointId).toBeNull();
  });

  it("maps a rollback report, keeping files and paths apart (R10.7)", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ checkpoint_id: "ckpt_17_0001", restored_files: 4, restored_paths: 5 }),
    );
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).rollback("ckpt_17_0001");

    // Four files across five paths: the rename is one file that touched two of them.
    expect(outcome).toEqual({
      ok: true,
      value: { checkpointId: "ckpt_17_0001", restoredFiles: 4, restoredPaths: 5 },
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/bridge/workspace/rollback");
    expect(JSON.parse(String(init.body))).toEqual({ checkpoint_id: "ckpt_17_0001" });
  });

  it("reports an unknown checkpoint as a non-retryable refusal", async () => {
    // A 404 will be a 404 again, so offering the surface a retry would be a control that fails
    // identically every time (R6.6's distinction between "could not answer" and "answered no").
    const fetchImpl = vi.fn(async () =>
      json({ code: "no_such_checkpoint", message: "no such checkpoint" }, 404),
    );
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).rollback("ckpt_gone");

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("no_such_checkpoint");
      expect(outcome.retryable).toBe(false);
    }
  });
});

/**
 * `run_id` on the wire — zoc-agent-chat-rebuild UR9.1, UR9.6, task 11.4.
 *
 * Isolation is enforced in Desktop_Core: the bridge resolves every path through the
 * Run's bound worktree and falls back to the main checkout when the Run has no
 * binding. That fallback is why these are wire assertions rather than behaviour ones
 * — drop `run_id` from the body and nothing fails anywhere. The bridge answers
 * normally, having read and written the main checkout, and an isolated Run silently
 * stops being isolated. Only the request itself can catch that.
 */
describe("WorkspaceClient run attribution", () => {
  it("sends run_id on a read so the bridge resolves the Run's own worktree", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ path: "src/a.ts", content: "x", truncated: false, digest: "sha256:0" }),
    );
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).read(
      "src/a.ts",
      "run_1",
    );

    expect(outcome.ok).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/bridge/workspace/read");
    expect(JSON.parse(String(init.body))).toEqual({ path: "src/a.ts", run_id: "run_1" });
  });

  it("sends an empty run_id when the caller has no Run, not an absent field", async () => {
    // `#[serde(default)]` on the Rust side accepts both, but an empty string is the
    // one value `root_for_run` treats as unbound by construction: `validate_run_id`
    // rejects it, so it can never name a binding.
    const fetchImpl = vi.fn(async () =>
      json({ path: "src/a.ts", content: "x", truncated: false, digest: "sha256:0" }),
    );
    await clientWith(fetchImpl as unknown as typeof fetch).read("src/a.ts");

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ path: "src/a.ts", run_id: "" });
  });

  it("sends run_id on a command so it runs in the Run's worktree, not the checkout", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ exit_code: 0, stdout: "", stderr: "", timed_out: false }),
    );
    await clientWith(fetchImpl as unknown as typeof fetch).runCommand({
      command: "pnpm",
      args: ["test"],
      runId: "run_2",
    });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/bridge/workspace/run-command");
    // `cwd: null` is what makes this matter: with no cwd the bridge defaults to the
    // root it resolved for the Run, so `run_id` alone decides where the command runs.
    expect(JSON.parse(String(init.body))).toMatchObject({ cwd: null, run_id: "run_2" });
  });

  it("reads a degraded isolation as a success carrying the reason (UR9.6)", async () => {
    // The bridge answers 200 for a workspace it could not isolate, and the distinction
    // is load-bearing: mapped to a failure here, `RunManager.begin` would log an internal
    // error and the user would never see the sentence explaining why their Run is sharing
    // the checkout.
    const fetchImpl = vi.fn(async () =>
      json({
        runId: "run_3",
        root: "/w",
        branch: null,
        base: null,
        isolated: false,
        reason: "This workspace is not a git repository.",
      }),
    );
    const outcome = await clientWith(fetchImpl as unknown as typeof fetch).isolateRun("run_3");

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.isolated).toBe(false);
      expect(outcome.value.reason).toBe("This workspace is not a git repository.");
      expect(outcome.value.branch).toBeNull();
    }
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/bridge/workspace/isolate");
    expect(JSON.parse(String(init.body))).toEqual({ run_id: "run_3" });
  });
});
