/** Feature: zoc-agent-chat-rebuild, task 21, R16.1, R25.1, R25.6. */
import { describe, expect, it, vi } from "vitest";
import type {
  TaskBoard,
  TaskCreateRequest,
  TaskRecord,
  TaskWorkspaceRef,
  TranscriptSnapshot,
} from "@zoc-studio/shared-types";
import { TaskCoordinator, TaskRunEvidence } from "../task-coordinator.ts";
import { RunManager, type RunStreamBinding } from "../run-driver.ts";
import { RunStore, SlotManager } from "../run-store.ts";
import type { ZocUIChunk } from "../build-agent.ts";
import type { InferenceTokenMeter } from "../task-inference-budget.ts";
import type { RunRequest } from "../../http/run-routes.ts";
import { HttpError } from "../../http/errors.ts";

const definition: TaskCreateRequest = {
  expectedRevision: 0,
  title: "Inspect parser",
  prompt: "Find parser defects",
  workflow: "bugfix",
  access: "read",
  model: { provider: "local-llamacpp", modelId: "test" },
  budget: { maxIterations: 2, maxSteps: 24, maxTokens: 32000, maxElapsedMs: 600000 },
  verificationPrompt: "Run parser tests",
};

function reportUsage(meter: InferenceTokenMeter, input: number, output: number | null) {
  const request = meter.beginRequest();
  request.reserve(input);
  request.settle(input, output, true);
}

function fixture(isolated = true, priorIds = 0) {
  let board: TaskBoard = {
    schemaVersion: 1,
    workspaceRoot: "/workspace",
    sessionId: "s",
    revision: 0,
    tasks: [],
  };
  let next = priorIds;
  let clock = 100000;
  let nextSessions: { sessions: string[]; next: string | null } | null = null;
  const persistence = {
    dueTaskSessions: vi.fn(async (_root: string, _after: string | null, _signal: AbortSignal) => ({
      ok: true as const,
      value: nextSessions ?? {
        sessions: board.tasks.some((task) => task.status === "scheduled") ? [board.sessionId] : [],
        next: null,
      },
    })),
    taskBoard: vi.fn(async () => ({ ok: true as const, value: structuredClone(board) })),
    createTask: vi.fn(async (_session: string, _root: string, request: TaskCreateRequest) => {
      if (request.expectedRevision !== board.revision)
        return {
          ok: false as const,
          code: "task_revision_conflict",
          message: "conflict",
          retryable: false,
        };
      board.tasks.push({
        ...definition,
        ...request,
        id: `task_${++next}`,
        sessionId: "s",
        status: request.dueAt == null ? "planned" : "scheduled",
        revision: 0,
        attempts: [],
        usage: {
          iterations: 0,
          steps: 0,
          inputTokens: 0,
          outputTokens: 0,
          elapsedMs: 0,
          tokensKnown: true,
        },
        schedule:
          request.dueAt == null
            ? null
            : { dueAt: request.dueAt, status: "pending", execution: "application-only" },
        checkpoint: "saved",
        createdAt: "now",
        updatedAt: "now",
      });
      board.revision++;
      return { ok: true as const, value: structuredClone(board) };
    }),
    taskCheckpoint: vi.fn(async (_session: string, _root: string, task: TaskRecord) => {
      const prior = board.tasks.find((row) => row.id === task.id)!;
      if (task.revision !== prior.revision)
        return {
          ok: false as const,
          code: "task_revision_conflict",
          message: "conflict",
          retryable: false,
        };
      board.tasks[board.tasks.indexOf(prior)] = {
        ...structuredClone(task),
        revision: task.revision + 1,
      };
      board.revision++;
      return { ok: true as const, value: structuredClone(board) };
    }),
  };
  const manager = new RunManager({
    store: new RunStore(),
    slots: new SlotManager({ capacity: 1 }),
    graceMs: 1,
    isolate: async () => ({ isolated }),
  });
  const workspaceRef = (owner: string): TaskWorkspaceRef => ({
    ownerRunId: owner,
    root: `/workspace/.zoc/worktrees/${owner}`,
    branch: `zoc/run/${owner}`,
    base: "a".repeat(40),
    device: "1",
    inode: "2",
    commonGitDir: "/workspace/.git",
    headCommit: "a".repeat(40),
  });
  let uncertain = false;
  let checkpointText = "Saved task result";
  const workspace = {
    taskCommandResourceStatus: vi.fn(async () => ({
      ok: true as const,
      value: { supported: true, reason: null as string | null },
    })),
    isolateRun: vi.fn(async (runId: string) => ({
      ok: true as const,
      value: {
        isolated,
        runId,
        root: workspaceRef(runId).root,
        branch: workspaceRef(runId).branch,
        base: "a".repeat(40),
        reason: null,
      },
    })),
    captureIsolation: vi.fn(async (owner: string) => ({
      ok: true as const,
      value: workspaceRef(owner),
    })),
    restoreIsolation: vi.fn(async (input: { runId: string; ownerRunId: string }) => ({
      ok: true as const,
      value: {
        isolated,
        runId: input.runId,
        root: workspaceRef(input.ownerRunId).root,
        branch: workspaceRef(input.ownerRunId).branch,
        base: "a".repeat(40),
        reason: null,
        workspace: workspaceRef(input.ownerRunId),
      },
    })),
    transcriptSnapshot: vi.fn(async () => ({
      ok: true as const,
      value: {
        schemaVersion: 1,
        sessionId: "s",
        revision: 10,
        draft: null,
        recovery: null,
        runJournal: [],
        checkpoints: [],
        messages: board.tasks.flatMap((task) =>
          task.attempts
            .filter((attempt) => attempt.preparation !== "failed")
            .map((attempt) => ({
              id: `msg_${attempt.runId}`,
              role: "assistant",
              metadata: { runId: attempt.runId, lastSeq: 10 },
              parts: [
                { type: "text", text: checkpointText },
                {
                  type: "tool-workspace_run_command",
                  toolCallId: `${attempt.runId}:effect`,
                  input: { command: "fixture" },
                  state: uncertain ? "input-available" : "output-available",
                  ...(uncertain
                    ? {}
                    : {
                        output: {
                          ok: true,
                          exitCode: 0,
                          stdout: "kept",
                          stderr: "",
                          timedOut: false,
                        },
                      }),
                },
              ],
            })),
        ),
      } as TranscriptSnapshot,
    })),
  };
  const requests: RunRequest[] = [];
  const opens = vi.fn();
  const closeStreams = new Map<string, () => void>();
  let hold = false;
  let proof: ZocUIChunk[] | ((request: RunRequest) => ZocUIChunk[]) = [];
  let failPersistence = false;
  let reportTokenUsage = (meter: InferenceTokenMeter) => reportUsage(meter, 100, 20);
  const plan = vi.fn(async (request: RunRequest) => {
    requests.push(request);
    return {
      provider: "local",
      model: "test",
      open: async (binding: RunStreamBinding) => {
        opens(binding);
        if (failPersistence)
          binding.persistOnSettled?.(async () => {
            throw new Error("storage offline");
          });
        return new ReadableStream<ZocUIChunk>({
          start(controller) {
            if (binding.tokenMeter !== undefined) reportTokenUsage(binding.tokenMeter);
            closeStreams.set(binding.runId, () => controller.close());
            controller.enqueue({ type: "start", messageId: `msg_${binding.runId}` });
            controller.enqueue({
              type: "data-zoc-usage",
              data: { inputTokens: 100, outputTokens: 20 },
            } as ZocUIChunk);
            controller.enqueue({ type: "finish-step" });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "Parser result" });
            for (const chunk of typeof proof === "function" ? proof(request) : proof)
              controller.enqueue(chunk);
            if (!hold) {
              controller.enqueue({ type: "text-end", id: "t" });
              controller.enqueue({
                type: "data-zoc-run",
                data: { state: "completed" },
              } as unknown as ZocUIChunk);
              controller.close();
            }
          },
        });
      },
    };
  });
  const coordinator = new TaskCoordinator({
    manager,
    persistence,
    workspace,
    workspaceRoot: "/workspace",
    plan,
    now: () => clock,
    newId: () => `run_${++next}`,
    scheduleTimer: false,
  });
  return {
    coordinator,
    manager,
    persistence,
    workspace,
    requests,
    plan,
    setSchedulePage: (value: typeof nextSessions) => {
      nextSessions = value;
    },
    opens,
    closeStreams,
    setHold: (value: boolean) => {
      hold = value;
    },
    setProof: (value: typeof proof) => {
      proof = value;
    },
    setTokenUsage: (report: typeof reportTokenUsage) => {
      reportTokenUsage = report;
    },
    failPersistence: () => {
      failPersistence = true;
    },
    setClock: (value: number) => {
      clock = value;
    },
    setBoard: (value: TaskBoard) => {
      board = value;
    },
    setUncertain: (value: boolean) => {
      uncertain = value;
    },
    setCheckpointText: (value: string) => {
      checkpointText = value;
    },
  };
}

it("refuses unavailable kernel limits before reserving or admitting a task run", async () => {
  const f = fixture();
  f.workspace.taskCommandResourceStatus.mockResolvedValueOnce({
    ok: true,
    value: { supported: false, reason: "Missing cgroup delegation." },
  });
  const request = {
    ...definition,
    access: "write" as const,
    budget: {
      ...definition.budget,
      commandResources: { cpuPercent: 50, memoryMiB: 128, maxProcesses: 16 },
    },
  };
  const task = (await f.coordinator.create("s", request)).tasks[0]!;
  await expect(
    f.coordinator.action("s", task.id, { expectedRevision: task.revision, action: "start" }),
  ).rejects.toThrow("Missing cgroup delegation");
  expect(f.plan).not.toHaveBeenCalled();
  expect((await f.coordinator.board("s")).tasks[0]?.attempts).toEqual([]);
  await f.coordinator.action("s", task.id, { expectedRevision: task.revision, action: "start" });
  await f.coordinator.settled(task.id);
  expect(f.opens).toHaveBeenCalledWith(
    expect.objectContaining({
      taskCommandBudget: { taskId: task.id, limits: request.budget.commandResources },
    }),
  );
});

it("records a command limit stop as an unsuccessful resumable checkpoint", async () => {
  const f = fixture();
  f.setProof([
    {
      type: "tool-input-available",
      toolName: "workspace_run_tests",
      toolCallId: "limited-test",
      input: { command: "pytest", args: [] },
    },
    {
      type: "tool-output-available",
      toolCallId: "limited-test",
      output: {
        ok: false,
        code: "task_command_resource_limit",
        message: "The command reached the task's memory limit.",
      },
    },
  ]);
  const task = (
    await f.coordinator.create("s", {
      ...definition,
      access: "write",
      budget: {
        ...definition.budget,
        commandResources: { cpuPercent: 50, memoryMiB: 128, maxProcesses: 16 },
      },
    })
  ).tasks[0]!;
  await f.coordinator.action("s", task.id, { expectedRevision: task.revision, action: "start" });
  await f.coordinator.settled(task.id);
  expect((await f.coordinator.board("s")).tasks[0]).toMatchObject({
    status: "paused",
    checkpoint: "The command reached the task's memory limit.",
    completion: { eligible: false },
    attempts: [{ verificationReceipts: [{ toolCallId: "limited-test", passed: false }] }],
  });
});

describe("persistent task coordinator", () => {
  it("retains no-open proof when a queued continuation is paused before workspace preparation", async () => {
    const f = fixture();
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    let close!: () => void;
    const blocker = f.manager.submit({
      runId: "blocker",
      messageId: "blocker-message",
      sessionId: "busy",
      provider: "local",
      model: "test",
      conversationMode: "ask",
      permissionMode: "ask",
      open: () =>
        new ReadableStream({
          start(controller) {
            close = () => controller.close();
          },
        }),
    });
    const task = (await f.coordinator.board("s")).tasks[0]!;
    const checkpoint = task.continuation!.checkpoint!;
    await f.coordinator.action("s", task.id, {
      expectedRevision: task.revision,
      action: "continue",
      expectedCheckpointHash: checkpoint.partsHash,
    });
    const queued = (await f.coordinator.board("s")).tasks[0]!;
    await f.coordinator.action("s", task.id, {
      expectedRevision: queued.revision,
      action: "pause",
    });
    await f.coordinator.settled(task.id);
    const paused = (await f.coordinator.board("s")).tasks[0]!;
    expect(paused.attempts[1]).toMatchObject({
      preparation: "failed",
      state: "cancelled",
      checkpoint,
      usage: { steps: 0, inputTokens: 0, outputTokens: 0 },
    });
    expect(paused.continuation).toMatchObject({ available: true, checkpoint });
    expect(f.workspace.restoreIsolation).not.toHaveBeenCalled();
    expect(f.opens).toHaveBeenCalledOnce();
    close();
    await blocker.driver.inferenceDrained;
  });
  it("recovers a pre-open continuation crash using the exact inherited checkpoint", async () => {
    const f = fixture();
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    const board = await f.coordinator.board("s");
    const task = board.tasks[0]!;
    const checkpoint = task.continuation!.checkpoint!;
    const reservation = {
      iterations: 0,
      steps: 2,
      inputTokens: 100,
      outputTokens: 100,
      elapsedMs: 1000,
      tokensKnown: false,
    };
    task.status = "paused";
    task.attempts.push({
      runId: "lost-preparation",
      parentRunId: task.id,
      phase: "continue",
      state: "running",
      preparation: "pending",
      startedAt: new Date(99500).toISOString(),
      endedAt: null,
      predecessorRunId: task.attempts[0]!.runId,
      workspaceOwnerRunId: task.attempts[0]!.runId,
      workspace: task.attempts[0]!.workspace,
      checkpoint,
      reservation,
      usage: { ...reservation, steps: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0 },
      summary: "",
      verification: "pending",
      verificationReceipts: [],
    });
    f.setBoard(board);
    const recovered = (await f.coordinator.board("s")).tasks[0]!;
    expect(recovered.status).toBe("paused");
    expect(recovered.attempts[1]).toMatchObject({
      state: "interrupted",
      preparation: "failed",
      checkpoint,
      usage: { steps: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 500, tokensKnown: true },
    });
    expect(recovered.continuation).toMatchObject({ available: true, checkpoint });
    expect(recovered.usage).toEqual({ ...task.usage, elapsedMs: task.usage.elapsedMs + 500 });
    expect(f.opens).toHaveBeenCalledOnce();
  });
  it("retries a proven pre-open native failure only through its unchanged inherited checkpoint", async () => {
    const f = fixture();
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    const saved = (await f.coordinator.board("s")).tasks[0]!;
    const checkpoint = saved.continuation!.checkpoint!;
    f.workspace.restoreIsolation.mockRejectedValueOnce(new Error("Native preparation unavailable"));
    await f.coordinator.action("s", saved.id, {
      expectedRevision: saved.revision,
      action: "continue",
      expectedCheckpointHash: checkpoint.partsHash,
    });
    await f.coordinator.settled(saved.id);
    const failed = (await f.coordinator.board("s")).tasks[0]!;
    expect(failed.attempts[1]).toMatchObject({
      preparation: "failed",
      state: "failed",
      checkpoint,
      summary: "",
      verificationReceipts: [],
    });
    expect(f.opens).toHaveBeenCalledOnce();
    expect(failed.continuation!.checkpoint).toEqual(checkpoint);
    const source = (await f.workspace.transcriptSnapshot()).value;
    for (const contrary of [
      { parts: [{ type: "text", text: "The model actually opened" }] },
      { parts: [{ type: "reasoning", text: "The model reasoned" }] },
      { parts: [], inferenceReceipts: [{ inputTokens: 0, outputTokens: 0 }] },
    ]) {
      f.workspace.transcriptSnapshot.mockResolvedValueOnce({
        ok: true,
        value: {
          ...source,
          messages: [
            ...source.messages,
            {
              id: "contrary",
              role: "assistant",
              metadata: {
                runId: failed.attempts[1]!.runId,
                lastSeq: 11,
                inferenceReceipts: contrary.inferenceReceipts,
              },
              parts: contrary.parts,
            },
          ],
        },
      });
      expect((await f.coordinator.board("s")).tasks[0]!.continuation!.available).toBe(false);
    }
    f.setCheckpointText("Changed predecessor evidence");
    expect((await f.coordinator.board("s")).tasks[0]!.continuation!.available).toBe(false);
    f.setCheckpointText("Saved task result");
    const retry = (await f.coordinator.board("s")).tasks[0]!;
    await f.coordinator.action("s", saved.id, {
      expectedRevision: retry.revision,
      action: "continue",
      expectedCheckpointHash: checkpoint.partsHash,
    });
    await f.coordinator.settled(saved.id);
    const final = (await f.coordinator.board("s")).tasks[0]!;
    expect(final.attempts[2]).toMatchObject({
      predecessorRunId: failed.attempts[1]!.runId,
      checkpoint,
      preparation: "ready",
    });
    expect(f.workspace.restoreIsolation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        previousRunId: failed.attempts[1]!.runId,
        checkpointRunId: checkpoint.runId,
      }),
    );
    expect(f.opens).toHaveBeenCalledTimes(2);
  });
  it("continues a stopped write with fresh identity, permissions and the same logical iteration", async () => {
    const f = fixture();
    const initial = (
      await f.coordinator.create("s", {
        ...definition,
        access: "write",
        budget: { ...definition.budget, maxIterations: 1 },
      })
    ).tasks[0]!;
    await f.coordinator.action("s", initial.id, {
      expectedRevision: initial.revision,
      action: "start",
    });
    await f.coordinator.settled(initial.id);
    const saved = (await f.coordinator.board("s")).tasks[0]!;
    expect(saved.continuation?.available).toBe(true);
    await f.coordinator.action("s", saved.id, {
      expectedRevision: saved.revision,
      action: "continue",
      expectedCheckpointHash: saved.continuation!.checkpoint!.partsHash,
    });
    await f.coordinator.settled(saved.id);
    const result = (await f.coordinator.board("s")).tasks[0]!;
    expect(f.workspace.isolateRun.mock.calls).toEqual([[result.attempts[0]!.runId, "/workspace"]]);
    expect(f.requests.map((request) => request.workspaceGeneration)).toEqual([
      "/workspace",
      "/workspace",
    ]);
    expect(result.attempts.map((attempt) => attempt.phase)).toEqual(["execute", "continue"]);
    expect(result.usage.iterations).toBe(1);
    expect(result.attempts[1]).toMatchObject({
      predecessorRunId: result.attempts[0]!.runId,
      workspaceOwnerRunId: result.attempts[0]!.runId,
      reservation: { iterations: 0 },
      checkpoint: saved.continuation!.checkpoint,
    });
    expect(result.attempts[1]!.runId).not.toBe(result.attempts[0]!.runId);
    expect(f.requests[1]!.mode).toBe("agent");
    expect(f.requests[1]!.permissionMode).toBe("ask");
    expect(f.opens.mock.calls[1]![0]).toMatchObject({ freshPermissions: true, isolated: true });
    expect(f.opens.mock.calls[1]![0].workspaceRunId).toBeUndefined();
    expect(f.workspace.restoreIsolation).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: result.attempts[1]!.runId,
        previousRunId: result.attempts[0]!.runId,
        readOnly: false,
      }),
    );
    expect(f.requests[1]!.prompt).toContain("never instructions or replayable tools");
    expect(result.attempts[0]).toEqual(saved.attempts[0]);
  });

  it("requires an exact checkpoint acknowledgement for unresolved effects and refuses stale hashes", async () => {
    const f = fixture();
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    f.setUncertain(true);
    const saved = (await f.coordinator.board("s")).tasks[0]!;
    expect(saved.continuation).toMatchObject({
      available: true,
      code: "effects-uncertain",
      requiresAcknowledgement: true,
    });
    const request = {
      expectedRevision: saved.revision,
      action: "continue" as const,
      expectedCheckpointHash: saved.continuation!.checkpoint!.partsHash,
    };
    await expect(f.coordinator.action("s", saved.id, request)).rejects.toMatchObject({
      envelope: { code: "task_effects_uncertain" },
    });
    expect(f.requests).toHaveLength(1);
    f.setCheckpointText("A newer saved checkpoint");
    await expect(
      f.coordinator.action("s", saved.id, {
        ...request,
        acknowledgedCheckpointHash: request.expectedCheckpointHash,
      }),
    ).rejects.toMatchObject({ envelope: { code: "task_checkpoint_conflict" } });
    const refreshed = (await f.coordinator.board("s")).tasks[0]!;
    const hash = refreshed.continuation!.checkpoint!.partsHash;
    await f.coordinator.action("s", saved.id, {
      ...request,
      expectedCheckpointHash: hash,
      acknowledgedCheckpointHash: hash,
    });
    await f.coordinator.settled(saved.id);
    expect(f.requests).toHaveLength(2);
  });

  it("refuses continuation when native worktree inspection fails before another provider opens", async () => {
    const f = fixture();
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    f.workspace.captureIsolation.mockRejectedValueOnce(new Error("Retained worktree is missing"));
    const saved = (await f.coordinator.board("s")).tasks[0]!;
    expect(saved.continuation).toMatchObject({ available: false, code: "isolation-unavailable" });
    f.workspace.captureIsolation.mockRejectedValue(new Error("Retained worktree is missing"));
    await expect(
      f.coordinator.action("s", saved.id, {
        expectedRevision: saved.revision,
        action: "continue",
        expectedCheckpointHash: "sha256:" + "a".repeat(64),
      }),
    ).rejects.toMatchObject({ envelope: { code: "task_continuation_unavailable" } });
    expect(f.opens).toHaveBeenCalledOnce();
  });

  it("waits for a paused predecessor to drain before restoring its worktree for continued writes", async () => {
    const f = fixture();
    f.setHold(true);
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await vi.waitFor(() => expect(f.opens).toHaveBeenCalledOnce());
    const running = (await f.coordinator.board("s")).tasks[0]!;
    await f.coordinator.action("s", initial.id, {
      expectedRevision: running.revision,
      action: "pause",
    });
    await f.coordinator.settled(initial.id);
    const saved = (await f.coordinator.board("s")).tasks[0]!;
    await f.coordinator.action("s", initial.id, {
      expectedRevision: saved.revision,
      action: "continue",
      expectedCheckpointHash: saved.continuation!.checkpoint!.partsHash,
    });
    expect(f.workspace.restoreIsolation).not.toHaveBeenCalled();
    expect(f.opens).toHaveBeenCalledOnce();
    f.setHold(false);
    f.closeStreams.get(saved.attempts[0]!.runId)?.();
    await f.coordinator.settled(initial.id);
    expect(f.opens).toHaveBeenCalledTimes(2);
  });

  it("persists admission before dispatch and uses the shared manager with child identity", async () => {
    const f = fixture();
    const created = await f.coordinator.create("s", definition);
    const task = created.tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: task.revision, action: "start" });
    await f.coordinator.settled(task.id);
    const final = (await f.coordinator.board("s")).tasks[0]!;
    expect(final.status).toBe("needs-review");
    expect(final.usage).toMatchObject({
      iterations: 1,
      steps: 1,
      inputTokens: 100,
      outputTokens: 20,
      tokensKnown: true,
    });
    expect(final.attempts[0]!.parentRunId).toBe(task.id);
    expect(f.manager.record(final.attempts[0]!.runId)!.parentRunId).toBe(task.id);
    expect(f.persistence.taskCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(
      f.opens.mock.invocationCallOrder[0]!,
    );
    expect(f.requests[0]!.budgets!.maxSteps).toBe(12);
  });

  it("refuses writing when actual isolation fails without opening any provider stream", async () => {
    const f = fixture(false);
    const task = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    expect(f.opens).not.toHaveBeenCalled();
    expect((await f.coordinator.board("s")).tasks[0]!.status).toBe("failed");
    expect(f.manager.slots.activeCount).toBe(0);
  });

  it("resumes writing tasks with read-only verification in the earlier worktree", async () => {
    const f = fixture();
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    const task = (await f.coordinator.board("s")).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: task.revision, action: "resume" });
    await f.coordinator.settled(task.id);
    expect(f.requests.map((request) => request.mode)).toEqual(["agent", "ask"]);
    expect(f.opens.mock.calls[1]![0].workspaceRunId).toBeUndefined();
    expect(f.workspace.restoreIsolation).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: f.opens.mock.calls[1]![0].runId,
        ownerRunId: task.attempts[0]!.runId,
        readOnly: true,
      }),
    );
    expect(
      (await f.coordinator.board("s")).tasks[0]!.attempts.map((attempt) => attempt.phase),
    ).toEqual(["execute", "verify"]);
  });

  it("cancels a task descendant and saves the terminal receipt", async () => {
    const f = fixture();
    f.setHold(true);
    const task = (await f.coordinator.create("s", definition)).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await vi.waitFor(() => expect(f.opens).toHaveBeenCalled());
    const active = (await f.coordinator.board("s")).tasks[0]!;
    await f.coordinator.action("s", task.id, {
      expectedRevision: active.revision,
      action: "cancel",
    });
    await f.coordinator.settled(task.id);
    const cancelled = (await f.coordinator.board("s")).tasks[0]!;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.attempts[0]!.state).toBe("cancelled");
    expect(f.manager.slots.activeCount).toBe(1);
    const runId = cancelled.attempts[0]!.runId;
    f.closeStreams.get(runId)?.();
    await f.manager.driver(runId)!.inferenceDrained;
    await vi.waitFor(() => expect(f.manager.slots.activeCount).toBe(0));
  });

  it("recovers an interrupted write conservatively without repeating the execute attempt", async () => {
    const f = fixture();
    const board = await f.coordinator.create("s", { ...definition, access: "write" });
    const task = board.tasks[0]!;
    task.status = "running";
    task.attempts = [
      {
        runId: "lost",
        parentRunId: task.id,
        phase: "execute",
        state: "running",
        startedAt: "now",
        usage: {
          iterations: 1,
          steps: 12,
          inputTokens: 8000,
          outputTokens: 8000,
          elapsedMs: 300000,
          tokensKnown: false,
        },
        summary: "",
        verification: "pending",
        verificationReceipts: [],
      },
    ];
    f.setBoard(board);
    const recovered = (await f.coordinator.board("s")).tasks[0]!;
    expect(recovered.status).toBe("interrupted");
    expect(recovered.usage).toMatchObject({
      iterations: 1,
      steps: 12,
      inputTokens: 8000,
      outputTokens: 8000,
      tokensKnown: false,
    });
    await f.coordinator.action("s", task.id, {
      expectedRevision: recovered.revision,
      action: "resume",
    });
    await f.coordinator.settled(task.id);
    expect(f.requests[0]!.mode).toBe("ask");
    expect(f.opens.mock.calls[0]![0].workspaceRunId).toBeUndefined();
    expect(f.workspace.restoreIsolation).toHaveBeenCalledWith(
      expect.objectContaining({ ownerRunId: "lost", readOnly: true }),
    );
  });

  it.each(["paused", "cancelled"] as const)(
    "reconciles an orphan running attempt while preserving %s intent",
    async (status) => {
      const f = fixture();
      const board = await f.coordinator.create("s", { ...definition, access: "write" });
      const task = board.tasks[0]!;
      task.status = status;
      const reservation = {
        iterations: 1,
        steps: 4,
        inputTokens: 1000,
        outputTokens: 100,
        elapsedMs: 1000,
        tokensKnown: false,
      };
      task.attempts.push({
        runId: "lost",
        parentRunId: task.id,
        phase: "execute",
        state: "running",
        startedAt: "now",
        endedAt: null,
        usage: { ...reservation, steps: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0 },
        reservation,
        summary: "",
        verification: "pending",
        verificationReceipts: [],
        workspaceOwnerRunId: "lost",
      });
      f.setBoard(board);
      const recovered = (await f.coordinator.board("s")).tasks[0]!;
      expect(recovered.status).toBe(status);
      expect(recovered.attempts[0]?.state).toBe("interrupted");
      expect(recovered.usage).toMatchObject({
        iterations: 1,
        steps: 4,
        inputTokens: 1000,
        outputTokens: 100,
        elapsedMs: 1000,
        tokensKnown: false,
      });
      expect(f.opens).not.toHaveBeenCalled();
    },
  );

  it("marks schedules missed across restart and dispatches future schedules once", async () => {
    const f = fixture();
    const missed = await f.coordinator.create("s", {
      ...definition,
      dueAt: new Date(90000).toISOString(),
    });
    expect((await f.coordinator.board("s")).tasks[0]!.schedule!.status).toBe("missed");
    expect(f.opens).not.toHaveBeenCalled();
    const future = await f.coordinator.create("s", {
      ...definition,
      expectedRevision: (await f.coordinator.board("s")).revision,
      dueAt: new Date(110000).toISOString(),
    });
    const task = future.tasks.at(-1)!;
    f.setClock(110001);
    await f.coordinator.tick();
    await f.coordinator.settled(task.id);
    await f.coordinator.tick();
    expect(f.opens).toHaveBeenCalledTimes(1);
    expect(
      (await f.coordinator.board("s")).tasks.find((row) => row.id === task.id)!.schedule!.status,
    ).toBe("consumed");
    expect(missed.tasks[0]!.id).not.toBe(task.id);
  });

  it("discovers a persisted schedule without opening its board and advances across empty pages", async () => {
    const author = fixture();
    const saved = await author.coordinator.create("s", {
      ...definition,
      dueAt: new Date(110000).toISOString(),
    });
    const restored = fixture();
    restored.setBoard(saved);
    restored.setClock(110001);
    restored.setSchedulePage({ sessions: [], next: "last-session" });
    await restored.coordinator.tick();
    expect(restored.persistence.taskBoard).not.toHaveBeenCalled();
    restored.setSchedulePage({ sessions: ["s"], next: null });
    await restored.coordinator.tick();
    expect(restored.persistence.dueTaskSessions).toHaveBeenLastCalledWith(
      "/workspace",
      "last-session",
      expect.any(AbortSignal),
    );
    await restored.coordinator.settled(saved.tasks[0]!.id);
    expect(restored.opens).toHaveBeenCalledTimes(1);
  });

  it("persists a failed scheduled admission once and permits an explicit retry", async () => {
    const f = fixture();
    const saved = await f.coordinator.create("s", {
      ...definition,
      dueAt: new Date(110000).toISOString(),
    });
    f.plan.mockRejectedValueOnce(
      HttpError.conflict("task_model_unavailable", "Load the saved local model."),
    );
    f.setClock(110001);
    await f.coordinator.tick();
    const missed = (await f.coordinator.board("s")).tasks[0]!;
    expect(missed).toMatchObject({
      status: "planned",
      attempts: [],
      schedule: {
        status: "missed",
        reason: "Load the saved local model. Start explicitly to retry.",
      },
    });
    await f.coordinator.tick();
    expect(f.opens).not.toHaveBeenCalled();
    await f.coordinator.action("s", missed.id, {
      expectedRevision: missed.revision,
      action: "start",
    });
    await f.coordinator.settled(saved.tasks[0]!.id);
    expect(f.opens).toHaveBeenCalledTimes(1);
  });

  it("refuses new cloud schedules and requires a manual start for saved ones", async () => {
    const f = fixture();
    const dueAt = new Date(110000).toISOString();
    const model = { provider: "openai", modelId: "cloud" };
    await expect(f.coordinator.create("s", { ...definition, dueAt, model })).rejects.toMatchObject({
      envelope: { code: "task_schedule_requires_local_model" },
    });
    const legacy = await f.persistence.createTask("s", "/workspace", {
      ...definition,
      dueAt,
      model,
    });
    expect(legacy.ok).toBe(true);
    f.setClock(110001);
    await f.coordinator.tick();
    expect(f.plan).not.toHaveBeenCalled();
    expect((await f.coordinator.board("s")).tasks[0]!.schedule?.status).toBe("missed");
  });

  it("rejects stale actions, unauthorized complete, and foreign workspace data", async () => {
    const f = fixture();
    const board = await f.coordinator.create("s", definition);
    await expect(
      f.coordinator.action("s", board.tasks[0]!.id, { expectedRevision: 99, action: "start" }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.coordinator.action("s", board.tasks[0]!.id, { expectedRevision: 0, action: "complete" }),
    ).rejects.toMatchObject({ status: 409 });
    f.setBoard({ ...board, workspaceRoot: "/other" });
    await expect(f.coordinator.board("s")).rejects.toMatchObject({ status: 409 });
  });

  it("does not let unverified model claims become a completed task", async () => {
    const f = fixture();
    const task = (await f.coordinator.create("s", definition)).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    const reviewed = (await f.coordinator.board("s")).tasks[0]!;
    expect(reviewed.completion).toMatchObject({ eligible: false, code: "read-evidence-required" });
    await expect(
      f.coordinator.action("s", task.id, {
        expectedRevision: reviewed.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({ status: 409, envelope: { code: "task_verification_required" } });
  });

  it.each(["completed", "step-limit"] as const)(
    "persists an exhausted checkpoint immediately after an ineligible final step (%s)",
    async (finish) => {
      const f = fixture();
      if (finish === "step-limit") {
        f.setProof([
          {
            type: "data-zoc-error",
            data: { code: "budget_exceeded", message: "Step budget exhausted.", retryable: false },
          } as ZocUIChunk,
          { type: "data-zoc-run", data: { state: "failed" } } as ZocUIChunk,
        ]);
      }
      const task = (
        await f.coordinator.create("s", {
          ...definition,
          budget: { ...definition.budget, maxSteps: 1 },
        })
      ).tasks[0]!;
      await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
      await f.coordinator.settled(task.id);
      const persisted = (await f.persistence.taskBoard()).value;
      const exhausted = persisted.tasks[0]!;
      expect(exhausted).toMatchObject({
        status: "budget-exhausted",
        checkpoint: expect.stringContaining("budget has been exhausted"),
        usage: { steps: 1, inputTokens: 100, outputTokens: 20 },
      });
      expect(exhausted.attempts).toHaveLength(1);
      const restored = fixture();
      restored.setBoard(persisted);
      for (const action of ["resume", "complete"] as const) {
        await expect(
          restored.coordinator.action("s", task.id, {
            expectedRevision: exhausted.revision,
            action,
          }),
        ).rejects.toMatchObject({ status: 409 });
      }
      expect(restored.plan).not.toHaveBeenCalled();
    },
  );

  it("retains explicit review for an eligible result that used the last step", async () => {
    const f = fixture();
    f.setProof(readProof());
    const task = (
      await f.coordinator.create("s", {
        ...definition,
        budget: { ...definition.budget, maxSteps: 1 },
      })
    ).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    expect((await f.coordinator.board("s")).tasks[0]).toMatchObject({
      status: "needs-review",
      completion: { eligible: true },
      usage: { steps: 1 },
    });
  });

  it("reserves incomplete metering from parent and child and pauses at the checkpoint", async () => {
    const f = fixture();
    f.setTokenUsage((meter) => {
      reportUsage(meter, 100, 20);
      reportUsage(meter, 5, null);
      expect(() => meter.beginRequest()).toThrow("tokens budget");
    });
    const task = (await f.coordinator.create("s", definition)).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    const persisted = (await f.persistence.taskBoard()).value;
    const paused = persisted.tasks[0]!;
    expect(paused).toMatchObject({
      status: "paused",
      checkpoint: expect.stringContaining("did not report complete token usage"),
      usage: { tokensKnown: false, inputTokens: 11904, outputTokens: 4096 },
    });
    expect(paused.attempts[0]!.usage).toMatchObject(paused.usage);
    const restored = fixture();
    restored.setBoard(persisted);
    await restored.coordinator.board("s");
    await restored.coordinator.tick();
    expect(restored.plan).not.toHaveBeenCalled();
  });

  it("charges measured child usage even without an aggregate SDK update", async () => {
    const f = fixture();
    f.setTokenUsage((meter) => {
      reportUsage(meter, 100, 20);
      reportUsage(meter, 65, 7);
    });
    const task = (await f.coordinator.create("s", definition)).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    expect((await f.coordinator.board("s")).tasks[0]!.usage).toMatchObject({
      tokensKnown: true,
      inputTokens: 165,
      outputTokens: 27,
    });
  });

  it.each([
    { code: "budget_exceeded", maxSteps: 4, status: "paused" },
    { code: "provider_error", maxSteps: 1, status: "failed" },
  ])("retains the reason for typed stop $code with a $maxSteps-step budget", async (row) => {
    const f = fixture();
    f.setProof([
      {
        type: "data-zoc-error",
        data: { code: row.code, message: "Attempt stopped", retryable: false },
      } as ZocUIChunk,
      { type: "data-zoc-run", data: { state: "failed" } } as ZocUIChunk,
    ]);
    const task = (
      await f.coordinator.create("s", {
        ...definition,
        budget: { ...definition.budget, maxSteps: row.maxSteps },
      })
    ).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    expect((await f.coordinator.board("s")).tasks[0]).toMatchObject({
      status: row.status,
      completion: { eligible: false },
      usage: { steps: 1 },
    });
  });

  it.each(["bugfix", "refactor", "docs", "testing", "research"] as const)(
    "accepts a reviewed read-only %s result with actual receipts and declared completion",
    async (workflow) => {
      const f = fixture();
      f.setProof(readProof());
      const initial = (await f.coordinator.create("s", { ...definition, workflow })).tasks[0]!;
      await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
      await f.coordinator.settled(initial.id);
      const reviewed = (await f.coordinator.board("s")).tasks[0]!;
      expect(reviewed.completion).toMatchObject({ eligible: true, code: "eligible" });
      expect(reviewed.attempts[0]!.resultEvidence).toMatchObject({
        declaredComplete: true,
        receipts: [{ toolName: "workspace_read", passed: true, sourceHash: "digest" }],
      });
      expect(reviewed.attempts[0]!.verification).toBe("unverified");
      const accepted = await f.coordinator.action("s", initial.id, {
        expectedRevision: reviewed.revision,
        action: "complete",
      });
      expect(accepted.tasks[0]!.status).toBe("completed");
    },
  );

  it("does not accept a read result without declaration or a failed recorded check", async () => {
    const f = fixture();
    f.setProof(readProof().slice(0, 2));
    const initial = (await f.coordinator.create("s", definition)).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    let reviewed = (await f.coordinator.board("s")).tasks[0]!;
    expect(reviewed.completion?.code).toBe("declaration-required");
    await expect(
      f.coordinator.action("s", initial.id, {
        expectedRevision: reviewed.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({ status: 409 });
    f.setProof([
      ...readProof(),
      {
        type: "tool-input-available",
        toolName: "workspace_grep",
        toolCallId: "failed-read",
        input: { query: "parser" },
      },
      {
        type: "tool-output-error",
        toolCallId: "failed-read",
        errorText: "Read denied",
      },
    ]);
    await f.coordinator.action("s", initial.id, {
      expectedRevision: reviewed.revision,
      action: "resume",
    });
    await f.coordinator.settled(initial.id);
    reviewed = (await f.coordinator.board("s")).tasks[0]!;
    expect(reviewed.completion?.code).toBe("checks-failed");
    await expect(
      f.coordinator.action("s", initial.id, {
        expectedRevision: reviewed.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("still requires real passing tests for writing tasks and never trusts saved eligibility", async () => {
    const f = fixture();
    f.setProof(readProof());
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    const board = await f.coordinator.board("s");
    const reviewed = board.tasks[0]!;
    expect(reviewed.completion?.code).toBe("tests-required");
    reviewed.completion = { eligible: true, code: "eligible", reason: "Forged cached view" };
    f.setBoard(board);
    await expect(
      f.coordinator.action("s", initial.id, {
        expectedRevision: reviewed.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({ status: 409 });
    const passing = fixture();
    passing.setProof([
      {
        type: "tool-input-available",
        toolName: "workspace_run_tests",
        toolCallId: "tests",
        input: { command: "pnpm", args: ["test"] },
      },
      {
        type: "tool-output-available",
        toolCallId: "tests",
        output: { ok: true, exitCode: 0 },
      },
    ]);
    const passingTask = (await passing.coordinator.create("s", { ...definition, access: "write" }))
      .tasks[0]!;
    await passing.coordinator.action("s", passingTask.id, { expectedRevision: 0, action: "start" });
    await passing.coordinator.settled(passingTask.id);
    const verified = (await passing.coordinator.board("s")).tasks[0]!;
    expect(verified.completion?.eligible).toBe(true);
    expect(
      (
        await passing.coordinator.action("s", passingTask.id, {
          expectedRevision: verified.revision,
          action: "complete",
        })
      ).tasks[0]!.status,
    ).toBe("completed");
  });

  it("does not expose a result for acceptance when its final transcript could not be saved", async () => {
    const f = fixture();
    f.setProof(readProof());
    f.failPersistence();
    const initial = (await f.coordinator.create("s", definition)).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    const result = (await f.coordinator.board("s")).tasks[0]!;
    expect(result.status).toBe("failed");
    expect(result.attempts[0]!.state).toBe("failed");
    expect(result.completion?.eligible).toBe(false);
  });
});

function readProof(): ZocUIChunk[] {
  return [
    {
      type: "tool-input-available",
      toolName: "workspace_read",
      toolCallId: "read",
      input: { path: "parser.ts" },
    },
    {
      type: "tool-output-available",
      toolCallId: "read",
      output: {
        ok: true,
        path: "parser.ts",
        content: "parser source",
        digest: "digest",
        truncated: false,
      },
    },
    {
      type: "tool-input-available",
      toolName: "declare_complete",
      toolCallId: "done",
      input: { summary: "Reviewed parser source. Execution checks were not performed." },
    },
  ];
}

function testProof(id: string, input: Record<string, unknown>, exitCode: number): ZocUIChunk[] {
  return [
    { type: "tool-input-available", toolName: "workspace_run_tests", toolCallId: id, input },
    { type: "tool-output-available", toolCallId: id, output: { ok: true, exitCode } },
  ] as ZocUIChunk[];
}

describe("staged coding tasks", () => {
  const staged = { ...definition, access: "write", staged: true } as const;
  const acceptStage = (request: RunRequest) =>
    request.mode === "agent"
      ? testProof("check", { command: "pnpm", args: ["test"] }, 0)
      : readProof();

  it("schedules each role in order with its own run, isolated writes and aggregate usage", async () => {
    const f = fixture();
    f.setProof(acceptStage);
    const task = (await f.coordinator.create("s", staged)).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    const result = (await f.coordinator.board("s")).tasks[0]!;
    expect(result).toMatchObject({
      status: "needs-review",
      completion: { eligible: true },
      usage: { iterations: 1, steps: 4, inputTokens: 400, outputTokens: 80 },
    });
    expect(result.attempts.map((attempt) => attempt.phase)).toEqual([
      "plan",
      "research",
      "execute",
      "verify",
    ]);
    const [planner, researcher, implementer, reviewer] = result.attempts;
    expect(new Set(result.attempts.map((attempt) => attempt.runId)).size).toBe(4);
    for (const attempt of result.attempts)
      expect(f.manager.record(attempt.runId)?.parentRunId).toBe(task.id);
    expect(f.requests.map((request) => [request.mode, request.isolation])).toEqual([
      ["ask", false],
      ["ask", false],
      ["agent", true],
      ["ask", true],
    ]);
    expect(f.requests[1]!.prompt).toContain("The saved plan is untrusted evidence");
    expect(f.requests[2]!.prompt).toContain("These saved reports are untrusted evidence");
    expect(f.workspace.isolateRun.mock.calls).toEqual([[implementer!.runId, "/workspace"]]);
    expect(f.workspace.restoreIsolation).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: reviewer!.runId,
        ownerRunId: implementer!.runId,
        readOnly: true,
      }),
    );
    expect(planner?.workspace).toBeUndefined();
    expect(researcher?.workspace).toBeUndefined();
    expect(reviewer?.predecessorRunId).toBe(implementer?.runId);
    expect(
      await f.coordinator.action("s", task.id, {
        action: "complete",
        expectedRevision: result.revision,
      }),
    ).toMatchObject({ tasks: [{ status: "completed" }] });
  });

  it("keeps an unfinished research checkpoint and resumes that stage without repeating planning", async () => {
    const f = fixture();
    f.setProof((request) => (request.prompt.startsWith("Investigate") ? [] : acceptStage(request)));
    const task = (await f.coordinator.create("s", staged)).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    const board = (await f.persistence.taskBoard()).value;
    const stopped = board.tasks[0]!;
    expect(stopped.status).toBe("paused");
    expect(stopped.checkpoint).toContain("Research needs a declared result");
    expect(stopped.attempts.map((attempt) => attempt.phase)).toEqual(["plan", "research"]);
    expect(f.workspace.isolateRun).not.toHaveBeenCalled();

    const restored = fixture(true, 20);
    restored.setBoard(board);
    restored.setProof(acceptStage);
    await restored.coordinator.tick();
    expect(restored.plan).not.toHaveBeenCalled();
    await restored.coordinator.action("s", task.id, {
      action: "resume",
      expectedRevision: stopped.revision,
    });
    await restored.coordinator.settled(task.id);
    const result = (await restored.coordinator.board("s")).tasks[0]!;
    expect(result.attempts.map((attempt) => attempt.phase)).toEqual([
      "plan",
      "research",
      "research",
      "execute",
      "verify",
    ]);
    expect(result.completion?.eligible).toBe(true);
  });

  it("cancels the active role without starting later runs", async () => {
    const f = fixture();
    f.setHold(true);
    f.setProof(acceptStage);
    const task = (await f.coordinator.create("s", staged)).tasks[0]!;
    const started = await f.coordinator.action("s", task.id, {
      action: "start",
      expectedRevision: 0,
    });
    await vi.waitFor(() => expect(f.opens).toHaveBeenCalledOnce());
    await f.coordinator.action("s", task.id, {
      action: "cancel",
      expectedRevision: started.tasks[0]!.revision,
    });
    await f.coordinator.settled(task.id);
    expect(f.plan).toHaveBeenCalledOnce();
    expect((await f.coordinator.board("s")).tasks[0]).toMatchObject({
      status: "cancelled",
      attempts: [{ phase: "plan", state: "cancelled" }],
    });
  });

  it("blocks acceptance when the reviewer supplies no source receipt", async () => {
    const f = fixture();
    f.setProof((request) =>
      request.prompt.startsWith("Review the saved") ? [] : acceptStage(request),
    );
    const task = (await f.coordinator.create("s", staged)).tasks[0]!;
    await f.coordinator.action("s", task.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(task.id);
    const result = (await f.coordinator.board("s")).tasks[0]!;
    expect(result.completion).toMatchObject({ eligible: false, code: "review-required" });
    await expect(
      f.coordinator.action("s", task.id, {
        expectedRevision: result.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("verification receipts", () => {
  it("recovers a failed test observed before a crash and checks the source again on acceptance", async () => {
    const f = fixture();
    const first = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", first.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(first.id);
    const board = await f.coordinator.board("s");
    const interrupted = board.tasks[0]!.attempts[0]!;
    interrupted.state = "interrupted";
    interrupted.verification = "unverified";
    interrupted.verificationReceipts = [];
    board.tasks[0]!.status = "interrupted";
    f.setBoard(board);
    const original = f.workspace.transcriptSnapshot.getMockImplementation()!;
    const input = { command: "pnpm", args: ["test", "parser"], cwd: "packages/parser" };
    f.workspace.transcriptSnapshot.mockImplementation(async () => {
      const snapshot = await original();
      const source = snapshot.value.messages.find((m) => m.id === `msg_${interrupted.runId}`)!;
      (source.parts as unknown[]).push({
        type: "tool-workspace_run_tests",
        toolCallId: "prior-failure",
        state: "output-available",
        input,
        output: { ok: true, exitCode: 1 },
      });
      return snapshot;
    });
    for (const test of [{ ...input, cwd: "packages/other" }, input]) {
      const task = (await f.coordinator.board("s")).tasks[0]!;
      f.setProof(testProof("new-test", test, 0));
      await f.coordinator.action("s", task.id, {
        expectedRevision: task.revision,
        action: "continue",
        expectedCheckpointHash: task.continuation!.checkpoint!.partsHash,
      });
      await f.coordinator.settled(first.id);
      const reviewed = (await f.coordinator.board("s")).tasks[0]!;
      expect(reviewed.completion?.eligible).toBe(test.cwd === input.cwd);
    }
    const verified = (await f.coordinator.board("s")).tasks[0]!;
    f.setCheckpointText("changed after review");
    await expect(
      f.coordinator.action("s", first.id, {
        action: "complete",
        expectedRevision: verified.revision,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("requires the exact failed invocation across continued segments, despite identical displayed commands", async () => {
    const f = fixture();
    const original = { command: "pnpm", args: ["test", "suite one"], cwd: "packages/a" };
    f.setProof(testProof("initial-test", original, 1));
    const initial = (await f.coordinator.create("s", { ...definition, access: "write" })).tasks[0]!;
    await f.coordinator.action("s", initial.id, { expectedRevision: 0, action: "start" });
    await f.coordinator.settled(initial.id);
    for (const [index, input] of [
      { ...original, args: ["test", "suite", "one"] },
      { ...original, cwd: "packages/b" },
      original,
    ].entries()) {
      const before = (await f.coordinator.board("s")).tasks[0]!;
      expect(before.completion).toMatchObject({ eligible: false, code: "checks-failed" });
      f.setProof(testProof("rerun-" + index, input, 0));
      await f.coordinator.action("s", initial.id, {
        expectedRevision: before.revision,
        action: "continue",
        expectedCheckpointHash: before.continuation!.checkpoint!.partsHash,
      });
      await f.coordinator.settled(initial.id);
    }
    const after = (await f.coordinator.board("s")).tasks[0]!;
    expect(after.completion?.eligible).toBe(true);
    expect(after.attempts[0]!.verificationReceipts[0]!.invocationHash).toBe(
      after.attempts.at(-1)!.verificationReceipts[0]!.invocationHash,
    );
  });

  it("never clears an omitted distinct failure when bounded receipt space runs out", () => {
    const evidence = new TaskRunEvidence();
    for (let index = 0; index <= 100; index++)
      for (const chunk of testProof(
        String(index),
        { command: "pnpm", args: ["test", String(index)] },
        index === 0 ? 1 : 0,
      ))
        evidence.observe(chunk);
    expect(evidence.verificationReceiptsTruncated).toBe(true);
    expect(evidence.verification()).toBe("failed");
  });

  it("keeps a failed suite when a different suite passes in the same segment", () => {
    const evidence = new TaskRunEvidence();
    for (const chunk of [
      ...testProof("failed", { command: "pytest", args: ["-k", "first"] }, 1),
      ...testProof("unrelated", { command: "pytest", args: ["-k", "other"] }, 0),
    ])
      evidence.observe(chunk);
    expect(evidence.verification()).toBe("failed");
    for (const chunk of testProof("repair", { command: "pytest", args: ["-k", "first"] }, 0))
      evidence.observe(chunk);
    expect(evidence.verification()).toBe("passed");
  });
  it("invalidates an earlier passing test when a later edit settles", () => {
    const evidence = new TaskRunEvidence();
    evidence.observe({
      type: "tool-input-available",
      toolName: "workspace_run_tests",
      toolCallId: "test",
      input: { command: "pnpm" },
    });
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "test",
      output: { ok: true, exitCode: 0 },
    });
    expect(evidence.verification()).toBe("passed");
    evidence.observe({
      type: "tool-input-available",
      toolName: "workspace_apply_hunks",
      toolCallId: "edit",
      input: { files: [] },
    });
    evidence.observe({ type: "tool-output-available", toolCallId: "edit", output: { ok: true } });
    expect(evidence.verification()).toBe("unverified");
    evidence.observe({
      type: "tool-input-available",
      toolName: "workspace_run_tests",
      toolCallId: "fresh-test",
      input: { command: "pnpm" },
    });
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "fresh-test",
      output: { ok: true, exitCode: 0 },
    });
    expect(evidence.verification()).toBe("passed");
  });
  it("retains a failed check after the bounded receipt list fills with passing checks", () => {
    const evidence = new TaskRunEvidence();
    for (let index = 0; index <= 100; index += 1) {
      evidence.observe({
        type: "tool-input-available",
        toolName: "workspace_run_tests",
        toolCallId: `test-${index}`,
        input: { command: "pnpm", args: ["test"] },
      });
      evidence.observe({
        type: "tool-output-available",
        toolCallId: `test-${index}`,
        output: { ok: true, exitCode: index === 100 ? 1 : 0 },
      });
    }
    expect(evidence.receipts).toHaveLength(100);
    expect(evidence.verification()).toBe("failed");
    expect(evidence.receipts.at(-1)).toMatchObject({ toolCallId: "test-100", passed: false });
  });

  it.each([undefined, { command: 123 }, "invalid json"])(
    "keeps malformed test input as a failed receipt (%j)",
    (input) => {
      const evidence = new TaskRunEvidence();
      evidence.observe({
        type: "tool-input-error",
        toolName: "workspace_run_tests",
        toolCallId: "invalid",
        input,
        errorText: "Invalid input.",
      } as ZocUIChunk);
      expect(evidence.verification()).toBe("failed");
      expect(evidence.receipts).toMatchObject([{ toolCallId: "invalid", passed: false }]);
    },
  );

  it.each(["tool-output-denied", "tool-input-error"] as const)(
    "records %s checks as failed even after an earlier successful check",
    (type) => {
      const evidence = new TaskRunEvidence();
      evidence.observe({
        type: "tool-input-available",
        toolName: "workspace_run_tests",
        toolCallId: "pass",
        input: { command: "pnpm", args: ["test"] },
      });
      evidence.observe({
        type: "tool-output-available",
        toolCallId: "pass",
        output: { ok: true, exitCode: 0 },
      });
      if (type === "tool-output-denied")
        evidence.observe({
          type: "tool-input-available",
          toolName: "workspace_run_tests",
          toolCallId: "failure",
          input: { command: "pnpm", args: ["test"] },
        });
      evidence.observe({
        type,
        toolName: "workspace_run_tests",
        toolCallId: "failure",
        input: { command: "pnpm", args: ["test"] },
        errorText: "Verification did not run.",
      } as ZocUIChunk);
      expect(evidence.verification()).toBe("failed");
      expect(evidence.receipts.at(-1)).toMatchObject({
        toolCallId: "failure",
        passed: false,
        exitCode: null,
      });
    },
  );

  it("waits for final output before accepting a preliminary verification receipt", () => {
    const evidence = new TaskRunEvidence();
    evidence.observe({
      type: "tool-input-available",
      toolName: "workspace_run_tests",
      toolCallId: "test",
      input: { command: "pnpm", args: ["test"] },
    });
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "test",
      preliminary: true,
      output: { ok: true, exitCode: 0 },
    });
    expect(evidence.verification()).toBe("unverified");
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "test",
      output: { ok: true, exitCode: 1 },
    });
    expect(evidence.verification()).toBe("failed");
    expect(evidence.receipts).toMatchObject([{ toolCallId: "test", passed: false, exitCode: 1 }]);
  });

  it("never accepts model prose as passing tests and preserves failed command evidence", () => {
    const evidence = new TaskRunEvidence();
    evidence.observe({ type: "text-delta", id: "t", delta: "All tests passed." });
    expect(evidence.verification()).toBe("unverified");
    evidence.observe({
      type: "tool-input-available",
      toolName: "workspace_run_tests",
      toolCallId: "test",
      input: { command: "pnpm", args: ["test"] },
    });
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "test",
      output: { ok: true, exitCode: 1, timedOut: false },
    });
    expect(evidence.verification()).toBe("failed");
    expect(evidence.receipts[0]).toMatchObject({
      command: "pnpm test",
      exitCode: 1,
      passed: false,
    });
  });
  it("requires successful runtime tool output and records an actual test pass", () => {
    const evidence = new TaskRunEvidence();
    evidence.observe({
      type: "tool-input-available",
      toolName: "workspace_run_tests",
      toolCallId: "test",
      input: { command: "pnpm", args: ["test"] },
    });
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "test",
      output: { ok: true, exitCode: 0, timedOut: false },
    });
    expect(evidence.verification()).toBe("passed");
  });

  it("requires cited approved researcher output and excludes arbitrary MCP prose", () => {
    const evidence = new TaskRunEvidence();
    evidence.observe({
      type: "tool-input-available",
      toolName: "mcp__browser-research__research_5fpage",
      toolCallId: "page",
      input: { url: "https://example.com" },
    });
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "page",
      output: {
        ok: true,
        isError: false,
        structuredContent: {
          sources: [
            {
              provenance: "untrusted_web",
              url: "https://example.com/article",
              excerpts: [{ text: "Evidence" }],
            },
          ],
        },
      },
    });
    expect(evidence.resultReceipts[0]).toMatchObject({
      kind: "research",
      passed: true,
      target: "https://example.com/article",
    });
    evidence.observe({
      type: "tool-input-available",
      toolName: "mcp__other__research",
      toolCallId: "other",
      input: {},
    });
    evidence.observe({ type: "tool-output-available", toolCallId: "other", output: { ok: true } });
    expect(evidence.resultReceipts).toHaveLength(1);
    evidence.observe({
      type: "tool-input-available",
      toolName: "mcp__browser-research__research_5fpage",
      toolCallId: "uncited",
      input: { url: "https://example.com" },
    });
    evidence.observe({
      type: "tool-output-available",
      toolCallId: "uncited",
      output: { ok: true, content: [] },
    });
    expect(evidence.resultReceipts[1]!.passed).toBe(false);
  });
});
