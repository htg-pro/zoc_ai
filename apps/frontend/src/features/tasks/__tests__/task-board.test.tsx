/** Feature: zoc-agent-chat-rebuild, R16.4, R16.5 — explicit checkpoint review and coding continuation. */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type {
  TaskBoard as Board,
  TaskContinuationEligibility,
  TaskRecord,
} from "@zoc-studio/shared-types";
import type { ServiceVerification } from "@/features/capabilities";

const api = vi.hoisted(() => ({
  readTaskBoard: vi.fn(),
  readTaskCommandResourceStatus: vi.fn(),
  createTask: vi.fn(),
  actOnTask: vi.fn(),
  readRuntimeCapabilities: vi.fn(),
}));
vi.mock("../task-client", () => api);
vi.mock("@/features/capabilities/client", () => ({
  readRuntimeCapabilities: api.readRuntimeCapabilities,
}));
import { TaskBoard } from "../TaskBoard";
import { patchWorkingPage, readWorkingPage } from "@/screens/working-page-store";
import { resetAgentChat } from "@/screens/agent-chat-store";

const task = (status: TaskRecord["status"] = "planned"): TaskRecord => ({
  id: "task-1",
  sessionId: "session-1",
  title: "Repair retry handling",
  prompt: "Fix retries",
  workflow: "bugfix",
  access: "write",
  model: { provider: "local-llamacpp", modelId: "local" },
  budget: { maxIterations: 2, maxSteps: 24, maxTokens: 32000, maxElapsedMs: 600000 },
  verificationPrompt: "Run tests",
  status,
  revision: 3,
  attempts: [],
  usage: {
    iterations: 0,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
    tokensKnown: true,
  },
  checkpoint: "Saved checkpoint",
  createdAt: "2026-11-22T00:00:00Z",
  updatedAt: "2026-11-22T00:00:00Z",
});
const board = (item = task()): Board => ({
  schemaVersion: 1,
  workspaceRoot: "/repo",
  sessionId: "session-1",
  revision: 8,
  tasks: [item],
});
const capabilities: ServiceVerification = {
  status: "ready",
  verifiedBy: "task-test",
  supportedActions: [
    "tasks.create",
    "tasks.run",
    "tasks.resume",
    "tasks.continue",
    "tasks.pause",
    "tasks.cancel",
    "tasks.complete",
  ],
};
const CHECKPOINT_A = `sha256:${"a".repeat(64)}`;
const CHECKPOINT_B = `sha256:${"b".repeat(64)}`;
function continuable(status: TaskRecord["status"] = "interrupted"): TaskRecord {
  const item = task(status);
  item.usage.iterations = 1;
  item.budget.maxIterations = 1;
  item.attempts = [
    {
      runId: "prior-run",
      parentRunId: item.id,
      phase: "execute",
      state: "interrupted",
      startedAt: item.createdAt,
      endedAt: item.updatedAt,
      usage: { ...item.usage },
      summary: "Partial coding result",
      verification: "unverified",
      verificationReceipts: [],
    },
  ];
  item.continuation = {
    available: true,
    code: "ready",
    reason: "Continue in the saved working tree with the remaining budget.",
    requiresAcknowledgement: false,
    checkpoint: {
      runId: "prior-run",
      assistantMessageId: "assistant-prior-run",
      lastSeq: 8,
      transcriptRevision: 4,
      partsHash: CHECKPOINT_A,
      effects: [],
      uncertainEffects: [],
    },
    workspace: {
      ownerRunId: "prior-run",
      root: "/repo-worktree",
      branch: "codex/task",
      base: "main",
      device: "1",
      inode: "2",
      commonGitDir: "/repo/.git",
      headCommit: "head",
    },
  } satisfies TaskContinuationEligibility;
  return item;
}
function uncertain(): TaskRecord {
  const item = continuable();
  item.continuation = {
    ...item.continuation!,
    code: "effects-uncertain",
    reason: "The prior command may have completed. Inspect its checkpoint before continuing.",
    requiresAcknowledgement: true,
    checkpoint: {
      ...item.continuation!.checkpoint!,
      uncertainEffects: [
        {
          toolCallId: "unknown-command",
          toolName: "workspace_run_command",
          partIndex: 2,
          inputHash: "input-a",
          state: "uncertain",
        },
      ],
    },
  };
  return item;
}
beforeEach(() => {
  vi.clearAllMocks();
  resetAgentChat();
  patchWorkingPage({
    workspaceRoot: "/repo",
    startedSessionId: "session-1",
    startedSessionWorkspaceRoot: "/repo",
    model: { provider: "llamacpp", model: "local", label: "Local", baseUrl: null },
    llamaStatus: {
      running: true,
      state: "ready",
      loaded_model_id: "local",
      loaded_model_path: null,
      base_url: "http://127.0.0.1:18080",
      port: 18080,
      host: "127.0.0.1",
      n_gpu_layers: 0,
      n_ctx: 4096,
      n_threads: 4,
      n_batch: 128,
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
      repeat_penalty: 1.1,
      max_tokens: 512,
      flash_attn: false,
      last_error: null,
    },
  });
  api.readTaskBoard.mockResolvedValue(board());
  api.readTaskCommandResourceStatus.mockReset();
  api.readTaskCommandResourceStatus.mockResolvedValue({ supported: true, reason: null });
  api.actOnTask.mockResolvedValue(board());
  api.createTask.mockResolvedValue(board());
  api.readRuntimeCapabilities.mockReset();
  api.readRuntimeCapabilities.mockResolvedValue(capabilities);
});

it("shows the kernel availability reason and saves chosen command limits for writing tasks", async () => {
  api.readTaskCommandResourceStatus.mockResolvedValueOnce({
    supported: false,
    reason: "The desktop has no delegated cgroup.",
  });
  const view = render(<TaskBoard />);
  const selectWrite = async () => {
    fireEvent.keyDown(await screen.findByRole("combobox", { name: "Access" }), {
      key: "Enter",
    });
    const option = await screen.findByRole("option", { name: "Implement in a worktree" });
    await act(async () => fireEvent.click(option));
  };
  await selectWrite();
  expect(await screen.findByText("The desktop has no delegated cgroup.")).toBeInTheDocument();
  expect(
    screen.getByRole("checkbox", { name: "Limit command CPU, memory, and processes" }),
  ).toBeDisabled();
  view.unmount();
  render(<TaskBoard />);
  await selectWrite();
  const toggle = screen.getByRole("checkbox", { name: "Limit command CPU, memory, and processes" });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "Use separate planning, research, implementation, and review runs",
    }),
  );
  fireEvent.change(screen.getByRole("spinbutton", { name: "CPU (%)" }), {
    target: { value: "50" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
    target: { value: "Resource test" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Objective" }), {
    target: { value: "Check parser coverage" },
  });
  const save = screen.getByRole("button", { name: "Save task" });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.createTask).toHaveBeenCalledWith(
      "session-1",
      "/repo",
      expect.objectContaining({
        access: "write",
        staged: true,
        budget: expect.objectContaining({
          commandResources: { cpuPercent: 50, memoryMiB: 2048, maxProcesses: 64 },
        }),
      }),
    ),
  );
});

it("requires an explicit start and sends the revision of the selected task", async () => {
  render(<TaskBoard />);
  const start = await screen.findByRole("button", { name: "Start task" });
  await waitFor(() => expect(start).toBeEnabled());
  expect(api.actOnTask).not.toHaveBeenCalled();
  fireEvent.click(start);
  await waitFor(() =>
    expect(api.actOnTask).toHaveBeenCalledWith("session-1", "/repo", "task-1", {
      expectedRevision: 3,
      action: "start",
    }),
  );
});

it("shows interrupted checkpoints and never resumes automatically", async () => {
  api.readTaskBoard.mockResolvedValue(board(task("interrupted")));
  render(<TaskBoard />);
  expect(await screen.findByText("Saved checkpoint")).toBeInTheDocument();
  const resume = screen.getByRole("button", { name: "Review checkpoint" });
  await waitFor(() => expect(resume).toBeEnabled());
  expect(api.actOnTask).not.toHaveBeenCalled();
  fireEvent.click(resume);
  await waitFor(() =>
    expect(api.actOnTask).toHaveBeenCalledWith("session-1", "/repo", "task-1", {
      expectedRevision: 3,
      action: "resume",
    }),
  );
});

it.each([
  ["planned", "Start task"],
  ["interrupted", "Review checkpoint"],
  ["interrupted", "Continue coding"],
] as const)(
  "blocks a %s task until its saved model is resident, regardless of composer selection",
  async (state, label) => {
    const prior = readWorkingPage().llamaStatus!;
    patchWorkingPage({
      model: { provider: "openai", model: "cloud", label: "Cloud", baseUrl: null },
      llamaStatus: { ...prior, running: false, state: "error", base_url: null },
    });
    api.readTaskBoard.mockResolvedValue(
      board(label === "Continue coding" ? continuable(state) : task(state)),
    );
    render(<TaskBoard />);
    const button = await screen.findByRole("button", { name: label });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", expect.stringContaining("saved model (local)"));
    fireEvent.click(button);
    expect(api.actOnTask).not.toHaveBeenCalled();
    act(() => patchWorkingPage({ llamaStatus: prior }));
    await waitFor(() => expect(button).toBeEnabled());
    expect(api.actOnTask).not.toHaveBeenCalled();
  },
);

it("retains storage conflicts and does not retry effects silently", async () => {
  api.actOnTask.mockRejectedValue(new Error("Task revision conflict"));
  render(<TaskBoard />);
  const start = await screen.findByRole("button", { name: "Start task" });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  expect(await screen.findByRole("alert")).toHaveTextContent("Task revision conflict");
  expect(api.actOnTask).toHaveBeenCalledOnce();
});

it("keeps a newer task state when a manual refresh response arrives late", async () => {
  render(<TaskBoard />);
  const start = await screen.findByRole("button", { name: "Start task" });
  await waitFor(() => expect(start).toBeEnabled());
  let finish!: (value: Board) => void;
  api.readTaskBoard.mockReturnValueOnce(
    new Promise<Board>((resolve) => {
      finish = resolve;
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh tasks" }));
  api.actOnTask.mockResolvedValueOnce({ ...board(task("running")), revision: 9 });
  fireEvent.click(start);
  await screen.findByRole("button", { name: "Pause task" });
  await act(async () => finish(board()));
  expect(screen.getByRole("button", { name: "Pause task" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Start task" })).not.toBeInTheDocument();
});

it("keeps a newer task operation error when a manual refresh response arrives late", async () => {
  render(<TaskBoard />);
  const start = await screen.findByRole("button", { name: "Start task" });
  await waitFor(() => expect(start).toBeEnabled());
  let finish!: (value: Board) => void;
  api.readTaskBoard.mockReturnValueOnce(
    new Promise<Board>((resolve) => {
      finish = resolve;
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh tasks" }));
  api.actOnTask.mockRejectedValueOnce(new Error("Task revision conflict"));
  fireEvent.click(start);
  await screen.findByRole("alert");
  await act(async () => finish(board()));
  expect(screen.getByRole("alert")).toHaveTextContent("Task revision conflict");
  expect(api.actOnTask).toHaveBeenCalledOnce();
});

it("cannot replace the new session board with a delayed previous-session response", async () => {
  let finish!: (value: Board) => void;
  api.readTaskBoard.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  render(<TaskBoard />);
  api.readTaskBoard.mockResolvedValue({ ...board(), sessionId: "new-session", tasks: [] });
  act(() =>
    patchWorkingPage({ startedSessionId: "new-session", startedSessionWorkspaceRoot: "/repo" }),
  );
  await screen.findByText("No tasks in this session yet.");
  await act(async () => {
    finish(board());
  });
  expect(screen.queryByText("Repair retry handling")).not.toBeInTheDocument();
});

it("keeps missed local schedules visible", async () => {
  const item = task("scheduled");
  item.schedule = {
    execution: "application-only",
    status: "missed",
    dueAt: "2026-11-22T00:00:00Z",
    reason: "The application was unavailable.",
  };
  api.readTaskBoard.mockResolvedValue(board(item));
  render(<TaskBoard />);
  expect(await screen.findByText(/Schedule: missed/)).toHaveTextContent(
    "application was unavailable",
  );
  expect(api.actOnTask).not.toHaveBeenCalled();
});

it("offers local dates and requires cloud tasks to start explicitly", async () => {
  render(<TaskBoard />);
  const schedule = await screen.findByLabelText("Local schedule (optional)");
  expect(schedule).toBeEnabled();
  fireEvent.change(schedule, { target: { value: "2099-12-01T12:30" } });
  act(() =>
    patchWorkingPage({
      model: { provider: "openai", model: "cloud", label: "Cloud", baseUrl: null },
    }),
  );
  expect(schedule).toBeDisabled();
  expect(schedule).toHaveValue("");
  expect(screen.getByText(/Cloud tasks start explicitly/)).toBeInTheDocument();
});

it("does not save a selected local model against another resident model's endpoint", async () => {
  patchWorkingPage({
    model: {
      provider: "llamacpp",
      model: "not-loaded",
      label: "Another local model",
      baseUrl: null,
    },
  });
  render(<TaskBoard />);
  expect(await screen.findByRole("button", { name: "Save task" })).toBeDisabled();
  expect(screen.getByText(/Load the selected local model/)).toBeInTheDocument();
  expect(api.createTask).not.toHaveBeenCalled();
});

it("requires real passing test receipts for reviewed completion", async () => {
  const item = task("needs-review");
  item.completion = {
    eligible: false,
    code: "tests-required",
    reason: "Required tests have no passing receipt.",
  };
  api.readTaskBoard.mockResolvedValue(board(item));
  render(<TaskBoard />);
  expect(await screen.findByRole("button", { name: "Confirm reviewed result" })).toBeDisabled();
  expect(screen.getByText("Required tests have no passing receipt.")).toBeInTheDocument();
  expect(api.actOnTask).not.toHaveBeenCalled();
});

it("uses the executing service’s completion policy for a reviewed read-only result", async () => {
  const item = task("needs-review");
  item.access = "read";
  item.completion = {
    eligible: true,
    code: "eligible",
    reason: "Actual read evidence is ready for review.",
  };
  api.readTaskBoard.mockResolvedValue(board(item));
  render(<TaskBoard />);
  const confirm = await screen.findByRole("button", { name: "Confirm reviewed result" });
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(api.actOnTask).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(api.actOnTask).toHaveBeenCalledWith("session-1", "/repo", "task-1", {
      expectedRevision: 3,
      action: "complete",
    }),
  );
});

it("does not offer an impossible resume after budget exhaustion", async () => {
  api.readTaskBoard.mockResolvedValue(board(task("budget-exhausted")));
  render(<TaskBoard />);
  expect(await screen.findByText(/Budget exhausted\. Review/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Review checkpoint" })).not.toBeInTheDocument();
});

it.each(["continue", "resume"] as const)(
  "sends an explicit %s action with its own checkpoint semantics",
  async (kind) => {
    api.readTaskBoard.mockResolvedValue(board(continuable()));
    render(<TaskBoard />);
    const coding = await screen.findByRole("button", { name: "Continue coding" });
    const review = screen.getByRole("button", { name: "Review checkpoint" });
    await waitFor(() => expect(coding).toBeEnabled());
    expect(review).toBeEnabled();
    expect(api.actOnTask).not.toHaveBeenCalled();
    fireEvent.click(kind === "continue" ? coding : review);
    await waitFor(() =>
      expect(api.actOnTask).toHaveBeenCalledWith("session-1", "/repo", "task-1", {
        expectedRevision: 3,
        action: kind,
        ...(kind === "continue" ? { expectedCheckpointHash: CHECKPOINT_A } : {}),
      }),
    );
    expect(api.actOnTask).toHaveBeenCalledOnce();
  },
);

it("requires checkpoint-specific uncertainty acknowledgement without granting tools", async () => {
  api.readTaskBoard.mockResolvedValue(board(uncertain()));
  render(<TaskBoard />);
  const coding = await screen.findByRole("button", { name: "Continue coding" });
  const acknowledge = screen.getByRole("checkbox", {
    name: /I reviewed this checkpoint and its uncertain effects/,
  });
  expect(coding).toBeDisabled();
  fireEvent.click(coding);
  expect(api.actOnTask).not.toHaveBeenCalled();
  expect(screen.getByText("unknown-command")).toBeInTheDocument();
  fireEvent.click(acknowledge);
  expect(coding).toBeEnabled();
  expect(api.actOnTask).not.toHaveBeenCalled();
  fireEvent.click(coding);
  fireEvent.click(coding);
  await waitFor(() =>
    expect(api.actOnTask).toHaveBeenCalledWith("session-1", "/repo", "task-1", {
      expectedRevision: 3,
      action: "continue",
      expectedCheckpointHash: CHECKPOINT_A,
      acknowledgedCheckpointHash: CHECKPOINT_A,
    }),
  );
  expect(api.actOnTask).toHaveBeenCalledOnce();
});

it.each(["hash", "revision"] as const)(
  "invalidates acknowledgement when the displayed checkpoint %s changes",
  async (changed) => {
    const initial = uncertain();
    api.readTaskBoard.mockResolvedValue(board(initial));
    render(<TaskBoard />);
    await screen.findByRole("button", { name: "Continue coding" });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Continue coding" })).toBeEnabled();
    const next = uncertain();
    if (changed === "hash") next.continuation!.checkpoint!.partsHash = CHECKPOINT_B;
    else next.revision = 4;
    api.readTaskBoard.mockResolvedValueOnce({ ...board(next), revision: 9 });
    fireEvent.click(screen.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(screen.getByRole("checkbox")).not.toBeChecked());
    expect(screen.getByRole("button", { name: "Continue coding" })).toBeDisabled();
    expect(api.actOnTask).not.toHaveBeenCalled();
  },
);

it("never lets acknowledgement override unavailable native continuation", async () => {
  const item = uncertain();
  item.continuation = {
    ...item.continuation!,
    available: false,
    code: "isolation-unavailable",
    reason: "Native isolation could not restore the saved worktree.",
  };
  api.readTaskBoard.mockResolvedValue(board(item));
  render(<TaskBoard />);
  const coding = await screen.findByRole("button", { name: "Continue coding" });
  expect(coding).toBeDisabled();
  expect(coding).toHaveAttribute("title", "Native isolation could not restore the saved worktree.");
  expect(screen.getByRole("checkbox")).toBeDisabled();
  fireEvent.click(coding);
  expect(api.actOnTask).not.toHaveBeenCalled();
});

it("keeps transcript inspection available while model and runtime actions are unavailable", async () => {
  const item = continuable();
  const open = vi.fn();
  api.readTaskBoard.mockResolvedValue(board(item));
  api.readRuntimeCapabilities.mockResolvedValue({
    status: "unavailable",
    reason: "Runtime offline",
  });
  patchWorkingPage({ llamaStatus: null });
  render(<TaskBoard onOpenSession={open} />);
  const inspect = await screen.findByRole("button", { name: "Open transcript" });
  expect(inspect).toBeEnabled();
  expect(screen.getByRole("button", { name: "Continue coding" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Review checkpoint" })).toBeDisabled();
  fireEvent.click(inspect);
  expect(open).toHaveBeenCalledWith("session-1", "prior-run");
  expect(api.actOnTask).not.toHaveBeenCalled();
});

it("refreshes runtime continuation support without starting a task automatically", async () => {
  api.readTaskBoard.mockResolvedValue(board(continuable()));
  api.readRuntimeCapabilities.mockResolvedValueOnce({
    ...capabilities,
    supportedActions:
      capabilities.status === "ready"
        ? capabilities.supportedActions.filter((id) => id !== "tasks.continue")
        : [],
  });
  render(<TaskBoard />);
  const coding = await screen.findByRole("button", { name: "Continue coding" });
  expect(coding).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh tasks" }));
  await waitFor(() => expect(coding).toBeEnabled());
  expect(api.readRuntimeCapabilities).toHaveBeenCalledTimes(2);
  expect(api.actOnTask).not.toHaveBeenCalled();
});

it("retains the task board and disables continuation when capability refresh fails", async () => {
  api.readTaskBoard.mockResolvedValue(board(continuable()));
  render(<TaskBoard />);
  const coding = await screen.findByRole("button", { name: "Continue coding" });
  await waitFor(() => expect(coding).toBeEnabled());
  api.readRuntimeCapabilities.mockRejectedValueOnce(new Error("Runtime disconnected"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh tasks" }));
  await waitFor(() => expect(coding).toBeDisabled());
  expect(screen.getByText("Repair retry handling")).toBeInTheDocument();
  expect(coding).toHaveAttribute("title", "Runtime capabilities could not be refreshed.");
  expect(api.actOnTask).not.toHaveBeenCalled();
});

it.each(["ready", "unavailable"] as const)(
  "keeps the refreshed %s capability verdict when the initial response arrives late",
  async (latest) => {
    let finish!: (value: ServiceVerification) => void;
    api.readRuntimeCapabilities.mockReturnValueOnce(
      new Promise<ServiceVerification>((resolve) => {
        finish = resolve;
      }),
    );
    api.readRuntimeCapabilities.mockResolvedValueOnce(
      latest === "ready"
        ? capabilities
        : { status: "unavailable", reason: "The restarted runtime is unavailable." },
    );
    api.readTaskBoard.mockResolvedValue(board(continuable()));
    render(<TaskBoard />);
    const coding = await screen.findByRole("button", { name: "Continue coding" });
    const refresh = screen.getByRole("button", { name: "Refresh tasks" });
    await waitFor(() => expect(refresh).toBeEnabled());
    fireEvent.click(refresh);
    await waitFor(() => expect(api.readRuntimeCapabilities).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(refresh).toBeEnabled());
    await act(async () =>
      finish(
        latest === "ready"
          ? { status: "unavailable", reason: "Old runtime capability error" }
          : capabilities,
      ),
    );
    if (latest === "ready") expect(coding).toBeEnabled();
    else {
      expect(coding).toBeDisabled();
      expect(coding).toHaveAttribute("title", "The restarted runtime is unavailable.");
    }
    expect(api.actOnTask).not.toHaveBeenCalled();
  },
);

it("keeps a continuation checkpoint failure visible without retry or review fallback", async () => {
  api.readTaskBoard.mockResolvedValue(board(continuable()));
  api.actOnTask.mockRejectedValueOnce(
    new Error("The checkpoint changed. Refresh before continuing."),
  );
  render(<TaskBoard />);
  const coding = await screen.findByRole("button", { name: "Continue coding" });
  await waitFor(() => expect(coding).toBeEnabled());
  fireEvent.click(coding);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The checkpoint changed. Refresh before continuing.",
  );
  expect(api.actOnTask).toHaveBeenCalledOnce();
  expect(api.actOnTask.mock.calls[0]![3].action).toBe("continue");
});
