/** Feature: zoc-agent-chat-rebuild, R16.4, R16.5 — explicit checkpoint review and bounded coding continuation. */
import { useEffect, useRef, useState } from "react";
import type {
  TaskActionRequest,
  TaskAttempt,
  TaskBoard as Board,
  TaskCommandResources,
  TaskCreateRequest,
  TaskRecord,
} from "@zoc-studio/shared-types";
import { readRuntimeCapabilities } from "@/features/capabilities/client";
import { Select } from "@/components/ui/Select";
import type { CapabilityActionId, ServiceVerification } from "@/features/capabilities";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import { wireProviderId } from "@/lib/providers";
import { selectedModelAvailability } from "@/lib/model-availability";
import { useAgentChat } from "@/screens/agent-chat-store";
import { patchWorkingPage, readWorkingPage, useWorkingPage } from "@/screens/working-page-store";
import { actOnTask, createTask, readTaskBoard, readTaskCommandResourceStatus } from "./task-client";

const BUTTON =
  "rounded-md border border-border-1 px-3 py-1.5 text-[12px] text-text-1 hover:bg-bg-2 focus-visible:outline focus-visible:outline-accent disabled:opacity-50";
const INPUT =
  "w-full rounded-md border border-border-1 bg-bg-1 px-2 py-1.5 text-[12px] text-text-1 focus-visible:outline focus-visible:outline-accent";
const DEFAULT_BUDGET = { maxIterations: 2, maxSteps: 24, maxTokens: 32000, maxElapsedMs: 600000 };
const DEFAULT_COMMAND_RESOURCES = { cpuPercent: 100, memoryMiB: 2048, maxProcesses: 64 };
const WORKFLOWS: Record<TaskCreateRequest["workflow"], { label: string; verification: string }> = {
  bugfix: {
    label: "Bug fix",
    verification:
      "Run the focused regression tests and report their real results, including any failures.",
  },
  refactor: {
    label: "Refactor",
    verification:
      "Run the repository's relevant type checks and tests and inspect the diff for behavior changes.",
  },
  docs: {
    label: "Documentation",
    verification:
      "Check changed links, examples, and documented commands against the repository sources.",
  },
  testing: {
    label: "Testing",
    verification:
      "Run the tests you added and report exit codes and failures from actual command receipts.",
  },
  research: {
    label: "Cited research",
    verification:
      "Verify each conclusion against captured source passages and retain its citations.",
  },
};
const ACTION_IDS: Record<TaskActionRequest["action"], CapabilityActionId> = {
  start: "tasks.run",
  resume: "tasks.resume",
  continue: "tasks.continue",
  pause: "tasks.pause",
  cancel: "tasks.cancel",
  complete: "tasks.complete",
};
const STAGE_LABELS: Record<TaskAttempt["phase"], string> = {
  plan: "Planner",
  research: "Researcher",
  execute: "Implementer",
  continue: "Implementer (continued)",
  verify: "Reviewer",
};

function checkpointAcknowledgementKey(task: TaskRecord): string {
  return `${task.sessionId}:${task.id}:${task.revision}:${task.continuation?.checkpoint?.partsHash ?? ""}`;
}

function requiresCheckpointAcknowledgement(task: TaskRecord): boolean {
  return !!(
    task.continuation?.requiresAcknowledgement ||
    task.continuation?.checkpoint?.uncertainEffects.length
  );
}

export function TaskBoard({
  onOpenSession,
}: {
  onOpenSession?: (id: string, runId?: string) => void;
}) {
  const page = useWorkingPage();
  const chat = useAgentChat();
  const root = page.workspaceRoot;
  const sessionId =
    (page.startedSessionWorkspaceRoot === root ? page.startedSessionId : null) ??
    (chat.workspaceRoot === root ? chat.sessionId : null);
  const [board, setBoard] = useState<Board | null>(null);
  const [service, setService] = useState<ServiceVerification | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [acknowledgements, setAcknowledgements] = useState<Record<string, string>>({});
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [workflow, setWorkflow] = useState<TaskCreateRequest["workflow"]>("bugfix");
  const [access, setAccess] = useState<TaskCreateRequest["access"]>("read");
  const [staged, setStaged] = useState(false);
  const [verification, setVerification] = useState(WORKFLOWS.bugfix.verification);
  const [budget, setBudget] = useState(DEFAULT_BUDGET);
  const [limitCommands, setLimitCommands] = useState(false);
  const [commandResources, setCommandResources] =
    useState<TaskCommandResources>(DEFAULT_COMMAND_RESOURCES);
  const [resourceStatus, setResourceStatus] = useState<{
    supported: boolean;
    reason: string | null;
  } | null>(null);
  const [due, setDue] = useState("");
  const generation = useRef(0);
  const capabilityRequests = useRef(0);
  const operations = useRef(0);
  const inFlight = useRef(false);
  const modelAvailability = selectedModelAvailability(page.model, page.llamaStatus);
  const modelReady = modelAvailability?.kind === "ready";
  const canSchedule = page.model?.provider === "llamacpp";
  useEffect(() => {
    if (access !== "write" || !sessionId || !root) return;
    const controller = new AbortController();
    setResourceStatus(null);
    void readTaskCommandResourceStatus(sessionId, root, controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) setResourceStatus(status);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setResourceStatus({
            supported: false,
            reason: error instanceof Error ? error.message : "Task command limits are unavailable.",
          });
      });
    return () => controller.abort();
  }, [access, root, sessionId]);
  const modelReason = page.model
    ? "Load the selected local model and verify inference before saving a task."
    : "Select a model in the composer before saving a task.";

  const available = (id: CapabilityActionId) =>
    service?.status === "ready" && service.supportedActions.includes(id);
  const reason =
    service?.status === "unavailable" || service?.status === "unverified"
      ? service.reason
      : "This runtime has not verified the task action.";
  async function reload() {
    if (!sessionId || !root) return;
    const epoch = generation.current;
    const operation = operations.current;
    const capabilityRequest = ++capabilityRequests.current;
    setLoading(true);
    try {
      const [result, capabilities] = await Promise.allSettled([
        readTaskBoard(sessionId, root),
        readRuntimeCapabilities(),
      ]);
      if (epoch === generation.current) {
        if (capabilityRequest === capabilityRequests.current)
          setService(
            capabilities.status === "fulfilled"
              ? capabilities.value
              : { status: "unavailable", reason: "Runtime capabilities could not be refreshed." },
          );
        if (result.status === "fulfilled") {
          const next = result.value;
          setBoard((current) => (!current || next.revision >= current.revision ? next : current));
          if (operation === operations.current) setError(null);
        } else if (operation === operations.current) {
          setError(
            result.reason instanceof Error ? result.reason.message : "Tasks could not be loaded.",
          );
        }
      }
    } catch (cause) {
      if (epoch === generation.current && operation === operations.current)
        setError(cause instanceof Error ? cause.message : "Tasks could not be loaded.");
    } finally {
      if (epoch === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    const epoch = ++generation.current;
    const operation = operations.current;
    const capabilityRequest = ++capabilityRequests.current;
    const controller = new AbortController();
    setBoard(null);
    setService(null);
    setError(null);
    setAcknowledgements({});
    setBusy(false);
    inFlight.current = false;
    setLoading(!!sessionId && !!root);
    void readRuntimeCapabilities(controller.signal)
      .then((next) => {
        if (epoch === generation.current && capabilityRequest === capabilityRequests.current)
          setService(next);
      })
      .catch(() => undefined);
    if (sessionId && root) {
      void readTaskBoard(sessionId, root, controller.signal)
        .then((next) => {
          if (epoch === generation.current)
            setBoard((current) => (!current || next.revision >= current.revision ? next : current));
        })
        .catch((cause: unknown) => {
          if (
            epoch === generation.current &&
            operation === operations.current &&
            !controller.signal.aborted
          )
            setError(cause instanceof Error ? cause.message : "Tasks could not be loaded.");
        })
        .finally(() => {
          if (epoch === generation.current) setLoading(false);
        });
    }
    return () => {
      generation.current = epoch + 1;
      controller.abort();
    };
  }, [sessionId, root]);

  useEffect(() => {
    if (
      !sessionId ||
      !root ||
      !board?.tasks.some((task) => task.status === "running" || task.status === "scheduled")
    )
      return;
    const epoch = generation.current;
    let checking = false;
    const timer = setInterval(() => {
      if (checking || inFlight.current || document.visibilityState === "hidden") return;
      const operation = operations.current;
      checking = true;
      void readTaskBoard(sessionId, root)
        .then((next) => {
          if (epoch === generation.current && operation === operations.current)
            setBoard((current) => (!current || next.revision >= current.revision ? next : current));
        })
        .catch((cause: unknown) => {
          if (epoch === generation.current && operation === operations.current)
            setError(
              cause instanceof Error
                ? cause.message
                : "Task progress is unavailable. Refresh to reconnect.",
            );
        })
        .finally(() => {
          checking = false;
        });
    }, 1500);
    return () => clearInterval(timer);
  }, [sessionId, root, board?.tasks]);

  async function perform(operation: () => Promise<Board | void>, success?: () => void) {
    if (inFlight.current) return;
    const epoch = generation.current;
    operations.current += 1;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await operation();
      if (epoch === generation.current) {
        if (next)
          setBoard((current) => (!current || next.revision >= current.revision ? next : current));
        success?.();
      }
    } catch (cause) {
      if (epoch === generation.current)
        setError(cause instanceof Error ? cause.message : "The task operation failed.");
    } finally {
      if (epoch === generation.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  const action = (task: TaskRecord, kind: TaskActionRequest["action"]) => {
    if (!root || !sessionId || !available(ACTION_IDS[kind])) return;
    if (["start", "resume", "continue"].includes(kind) && !taskModelReady(task)) return;
    if (kind === "continue" && continuationBlockedReason(task)) return;
    void perform(() =>
      actOnTask(sessionId, root, task.id, {
        expectedRevision: task.revision,
        action: kind,
        ...(kind === "continue"
          ? {
              expectedCheckpointHash: task.continuation!.checkpoint!.partsHash,
              ...(requiresCheckpointAcknowledgement(task)
                ? { acknowledgedCheckpointHash: task.continuation!.checkpoint!.partsHash }
                : {}),
            }
          : {}),
      }),
    );
  };

  const taskModelReady = (task: TaskRecord) =>
    selectedModelAvailability(
      {
        provider:
          wireProviderId(task.model.provider) === "local-llamacpp"
            ? "llamacpp"
            : task.model.provider,
        model: task.model.modelId,
      },
      page.llamaStatus,
    )?.kind === "ready";
  const taskModelReason = (task: TaskRecord) =>
    `Load this task's saved model (${task.model.modelId}) before starting, reviewing, or continuing.`;

  const continuationBlockedReason = (task: TaskRecord): string | null => {
    if (!available("tasks.continue")) return reason;
    if (!taskModelReady(task)) return taskModelReason(task);
    const continuation = task.continuation;
    if (!continuation?.available)
      return (
        continuation?.reason ?? "Refresh tasks to verify coding continuation for this checkpoint."
      );
    if (!continuation.checkpoint?.partsHash)
      return "The runtime has not supplied a verified checkpoint for coding continuation.";
    if (
      requiresCheckpointAcknowledgement(task) &&
      acknowledgements[task.id] !== checkpointAcknowledgementKey(task)
    )
      return "Review the uncertain effects and acknowledge this checkpoint before continuing.";
    return null;
  };

  return (
    <section
      aria-label="Autonomous tasks"
      className="zoc-scroll min-h-0 flex-1 space-y-4 overflow-y-auto p-6 text-text-1"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold">Task board</h1>
          <p className="mt-1 text-[12px] text-text-2">
            Bounded local work with durable checkpoints. Writing tasks use separate worktrees;
            proposed changes return for review.
          </p>
        </div>
        <button
          className={BUTTON}
          disabled={!sessionId || loading || busy}
          onClick={() => void reload()}
        >
          Refresh tasks
        </button>
      </div>
      {!root ? (
        <p role="status">Open a workspace to plan a task.</p>
      ) : !sessionId ? (
        <div>
          <p className="text-[13px] text-text-2">
            Create a durable session for this workspace’s tasks.
          </p>
          <button
            className={`${BUTTON} mt-2`}
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                const epoch = readWorkingPage().draftEpoch;
                const client = await getWorkspaceServicesClient();
                const created = await client.createSession({
                  title: "Workspace tasks",
                  workspace_root: root,
                });
                const current = readWorkingPage();
                if (current.workspaceRoot !== root || current.draftEpoch !== epoch)
                  throw new Error(
                    "The workspace or session changed before the task session was ready.",
                  );
                patchWorkingPage({
                  startedSessionId: created.id,
                  startedSessionWorkspaceRoot: root,
                });
              })
            }
          >
            Create task session
          </button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-md border border-del p-3 text-[13px] text-del">
          {error}
        </p>
      ) : null}
      {loading ? <p role="status">Loading tasks…</p> : null}
      {!error && sessionId && root && service && service.status !== "ready" ? (
        <p role="status" className="text-[13px] text-text-2">
          {reason}
        </p>
      ) : null}
      {board ? (
        <form
          className="space-y-3 rounded-lg border border-border-1 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!sessionId || !root || !page.model || !modelReady || !available("tasks.create"))
              return;
            void perform(
              () =>
                createTask(sessionId, root, {
                  expectedRevision: board.revision,
                  title: title.trim(),
                  prompt: prompt.trim(),
                  workflow,
                  access,
                  ...(access === "write" && staged ? { staged: true } : {}),
                  model: {
                    provider: wireProviderId(page.model!.provider),
                    modelId: page.model!.model,
                    baseUrl:
                      page.model!.provider === "llamacpp"
                        ? modelAvailability?.kind === "ready"
                          ? modelAvailability.baseUrl
                          : null
                        : page.model!.baseUrl,
                  },
                  budget:
                    access === "write" && limitCommands ? { ...budget, commandResources } : budget,
                  verificationPrompt: verification.trim(),
                  ...(due && canSchedule ? { dueAt: new Date(due).toISOString() } : {}),
                }),
              () => {
                setTitle("");
                setPrompt("");
                setDue("");
              },
            );
          }}
        >
          <h2 className="font-semibold">Plan a task</h2>
          <label className="block text-[12px]">
            Title
            <input
              className={`${INPUT} mt-1`}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              required
              maxLength={200}
            />
          </label>
          <label className="block text-[12px]">
            Objective
            <textarea
              className={`${INPUT} mt-1 min-h-24`}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              required
              maxLength={20000}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-[12px]">
              Workflow
              <Select
                label="Workflow"
                className={`${INPUT} mt-1`}
                value={workflow}
                onValueChange={(value) => {
                  const next = value as typeof workflow;
                  setWorkflow(next);
                  setVerification(WORKFLOWS[next].verification);
                }}
                options={Object.entries(WORKFLOWS).map(([value, preset]) => ({
                  value,
                  label: preset.label,
                }))}
              />
            </label>
            <label className="text-[12px]">
              Access
              <Select
                label="Access"
                className={`${INPUT} mt-1`}
                value={access}
                onValueChange={(value) => setAccess(value as typeof access)}
                options={[
                  { value: "read", label: "Inspect and plan" },
                  { value: "write", label: "Implement in a worktree" },
                ]}
              />
            </label>
          </div>
          {access === "write" ? (
            <label className="flex items-center gap-2 text-[12px]">
              <input
                type="checkbox"
                checked={staged}
                onChange={(event) => setStaged(event.target.checked)}
              />
              Use separate planning, research, implementation, and review runs
            </label>
          ) : null}
          <label className="block text-[12px]">
            Verification
            <textarea
              className={`${INPUT} mt-1`}
              value={verification}
              onChange={(event) => setVerification(event.target.value)}
              required
              maxLength={8000}
            />
          </label>
          <fieldset className="grid grid-cols-4 gap-2">
            <legend className="mb-2 text-[12px]">Budgets</legend>
            {(
              [
                ["maxIterations", "Iterations", 1, 8],
                ["maxSteps", "Steps", access === "write" && staged ? 4 : 1, 100],
                ["maxTokens", "Tokens", 128, 200000],
                ["maxElapsedMs", "Time (ms)", 1000, 3600000],
              ] as const
            ).map(([key, label, min, max]) => (
              <label key={key} className="text-[12px]">
                {label}
                <input
                  className={`${INPUT} mt-1`}
                  type="number"
                  min={min}
                  max={max}
                  required
                  value={budget[key]}
                  onChange={(event) => setBudget({ ...budget, [key]: event.target.valueAsNumber })}
                />
              </label>
            ))}
          </fieldset>
          {access === "write" ? (
            <fieldset className="grid gap-2">
              <legend className="mb-2 text-[12px]">Linux command resources</legend>
              <label className="flex items-center gap-2 text-[12px]">
                <input
                  type="checkbox"
                  checked={limitCommands}
                  disabled={!limitCommands && resourceStatus?.supported !== true}
                  onChange={(event) => setLimitCommands(event.target.checked)}
                />
                Limit command CPU, memory, and processes
              </label>
              {resourceStatus?.supported === true ? (
                <p className="text-[11px] text-text-2">
                  Applies to sandboxed command trees. 100% CPU is one logical core.
                </p>
              ) : (
                <p role="status" className="text-[11px] text-text-2">
                  {resourceStatus?.reason ?? "Checking Linux task command limits."}
                </p>
              )}
              {limitCommands ? (
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      ["cpuPercent", "CPU (%)", 1, 800],
                      ["memoryMiB", "Memory (MiB)", 64, 65536],
                      ["maxProcesses", "Processes and workers", 8, 512],
                    ] as const
                  ).map(([key, label, min, max]) => (
                    <label key={key} className="text-[12px]">
                      {label}
                      <input
                        className={`${INPUT} mt-1`}
                        type="number"
                        min={min}
                        max={max}
                        required
                        value={commandResources[key]}
                        onChange={(event) =>
                          setCommandResources({
                            ...commandResources,
                            [key]: event.target.valueAsNumber,
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
              ) : null}
            </fieldset>
          ) : null}
          <label className="block text-[12px]">
            Local schedule (optional)
            <input
              className={`${INPUT} mt-1`}
              type="datetime-local"
              disabled={!canSchedule}
              value={canSchedule ? due : ""}
              onChange={(event) => setDue(event.target.value)}
            />
          </label>
          <p className="text-[12px] text-text-2">
            {canSchedule
              ? "Schedules run while the workspace and local model are available. Start missed runs explicitly."
              : "Choose a local model to schedule a task. Cloud tasks start explicitly."}
          </p>
          <p className="text-[12px] text-text-2">
            Model: {page.model?.label ?? "Select a model in the composer."}
          </p>
          {!modelReady ? (
            <p role="status" className="text-[12px] text-text-2">
              {modelReason}
            </p>
          ) : null}
          <button
            type="submit"
            className={BUTTON}
            disabled={busy || !modelReady || !available("tasks.create")}
            title={!available("tasks.create") ? reason : !modelReady ? modelReason : undefined}
          >
            Save task
          </button>
        </form>
      ) : null}
      {board?.tasks.length === 0 ? (
        <p role="status" className="text-[13px] text-text-2">
          No tasks in this session yet.
        </p>
      ) : null}
      <div className="space-y-3">
        {board?.tasks.map((task) => {
          const completionReason =
            task.completion?.reason ?? "Refresh tasks to read the runtime’s completion checks.";
          const continuation = task.continuation;
          const checkpointHash = continuation?.checkpoint?.partsHash;
          const codingReason = continuationBlockedReason(task);
          const inspectRunId = continuation?.checkpoint?.runId ?? task.attempts.at(-1)?.runId;
          const canShowContinuation =
            task.access === "write" &&
            (!task.staged || task.attempts.some((attempt) => attempt.phase === "execute")) &&
            ["paused", "interrupted", "needs-review", "failed"].includes(task.status);
          const canResume =
            ["paused", "interrupted"].includes(task.status) ||
            (task.staged &&
              ["failed", "needs-review"].includes(task.status) &&
              task.completion?.eligible !== true);
          return (
            <article
              key={task.id}
              data-task-id={task.id}
              data-task-state={task.status}
              data-checkpoint-hash={checkpointHash}
              className="rounded-lg border border-border-1 p-4"
            >
              <div className="flex justify-between gap-3">
                <h2 className="font-semibold">{task.title}</h2>
                <span className="text-[12px] text-text-2">{task.status.replaceAll("-", " ")}</span>
              </div>
              <p className="mt-2 whitespace-pre-wrap text-[12px] text-text-2">{task.checkpoint}</p>
              {canShowContinuation && continuation ? (
                <div
                  aria-label="Coding continuation checkpoint"
                  data-continuation-state={continuation.available ? "available" : "unavailable"}
                  data-checkpoint-hash={checkpointHash}
                  className="mt-3 space-y-2 text-[12px] text-text-2"
                >
                  <p>{continuation.reason}</p>
                  {continuation.workspace ? (
                    <p>
                      Working tree: <code>{continuation.workspace.root}</code>
                    </p>
                  ) : null}
                  {continuation.checkpoint?.uncertainEffects.length ? (
                    <>
                      <p>These effects have no confirmed outcome:</p>
                      <ul className="list-disc pl-5">
                        {continuation.checkpoint.uncertainEffects.map((effect) => (
                          <li key={effect.toolCallId}>
                            {effect.toolName} · <code>{effect.toolCallId}</code>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                  {requiresCheckpointAcknowledgement(task) && checkpointHash ? (
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        data-checkpoint-hash={checkpointHash}
                        disabled={busy || !continuation.available}
                        checked={acknowledgements[task.id] === checkpointAcknowledgementKey(task)}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setAcknowledgements((current) => {
                            const next = { ...current };
                            if (checked) next[task.id] = checkpointAcknowledgementKey(task);
                            else delete next[task.id];
                            return next;
                          });
                        }}
                      />
                      <span>
                        I reviewed this checkpoint and its uncertain effects. Tool approvals still
                        apply.
                      </span>
                    </label>
                  ) : null}
                </div>
              ) : null}
              {task.schedule ? (
                <p className="mt-2 text-[12px]">
                  Schedule: {task.schedule.status} · {task.schedule.dueAt}
                  {task.schedule.reason ? ` · ${task.schedule.reason}` : ""}
                </p>
              ) : null}
              <p className="mt-2 text-[12px] text-text-2">
                {task.usage.iterations}/{task.budget.maxIterations} iterations · {task.usage.steps}/
                {task.budget.maxSteps} steps ·{" "}
                {task.usage.tokensKnown
                  ? `${task.usage.inputTokens + task.usage.outputTokens}/${task.budget.maxTokens} tokens`
                  : "Token usage unavailable; task cannot continue automatically."}{" "}
                · {Math.round(task.usage.elapsedMs / 1000)}s
              </p>
              {task.budget.commandResources ? (
                <p className="mt-2 text-[12px] text-text-2">
                  Commands · {task.budget.commandResources.cpuPercent}% CPU ·{" "}
                  {task.budget.commandResources.memoryMiB} MiB ·{" "}
                  {task.budget.commandResources.maxProcesses} processes and workers
                </p>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {task.status === "planned" || task.status === "scheduled" ? (
                  <button
                    className={BUTTON}
                    disabled={busy || !available("tasks.run") || !taskModelReady(task)}
                    title={
                      !available("tasks.run")
                        ? reason
                        : !taskModelReady(task)
                          ? taskModelReason(task)
                          : undefined
                    }
                    onClick={() => action(task, "start")}
                  >
                    Start task
                  </button>
                ) : null}
                {canResume ? (
                  <button
                    className={BUTTON}
                    disabled={busy || !available("tasks.resume") || !taskModelReady(task)}
                    title={
                      !available("tasks.resume")
                        ? reason
                        : !taskModelReady(task)
                          ? taskModelReason(task)
                          : undefined
                    }
                    onClick={() => action(task, "resume")}
                    data-task-action="resume"
                  >
                    {task.staged ? "Resume task stage" : "Review checkpoint"}
                  </button>
                ) : null}
                {canShowContinuation ? (
                  <button
                    className={BUTTON}
                    disabled={busy || codingReason !== null}
                    title={
                      codingReason ??
                      "Continue this coding task from its saved working tree with fresh tool approvals."
                    }
                    data-task-action="continue"
                    data-checkpoint-hash={checkpointHash}
                    onClick={() => action(task, "continue")}
                  >
                    Continue coding
                  </button>
                ) : null}
                {canShowContinuation && codingReason ? (
                  <p role="status" className="text-[12px] text-text-2">
                    {codingReason}
                  </p>
                ) : null}
                {task.status === "budget-exhausted" ? (
                  <p className="text-[12px] text-text-2">
                    Budget exhausted. Review the checkpoint and save a new task to continue.
                  </p>
                ) : null}
                {task.status === "running" ? (
                  <button
                    className={BUTTON}
                    disabled={busy || !available("tasks.pause")}
                    onClick={() => action(task, "pause")}
                  >
                    Pause task
                  </button>
                ) : null}
                {!["completed", "cancelled", "budget-exhausted"].includes(task.status) &&
                (task.status !== "failed" || task.staged) ? (
                  <button
                    className={BUTTON}
                    disabled={busy || !available("tasks.cancel")}
                    onClick={() => action(task, "cancel")}
                  >
                    Cancel task
                  </button>
                ) : null}
                {task.status === "needs-review" ? (
                  <button
                    className={BUTTON}
                    disabled={
                      busy || !available("tasks.complete") || task.completion?.eligible !== true
                    }
                    title={
                      !available("tasks.complete")
                        ? reason
                        : task.completion?.eligible !== true
                          ? completionReason
                          : undefined
                    }
                    onClick={() => action(task, "complete")}
                  >
                    Confirm reviewed result
                  </button>
                ) : null}
                {task.status === "needs-review" && task.completion?.eligible !== true ? (
                  <p className="text-[12px] text-text-2">{completionReason}</p>
                ) : null}
                <button
                  className={BUTTON}
                  disabled={!onOpenSession || !inspectRunId}
                  data-task-action="inspect"
                  onClick={() => onOpenSession?.(task.sessionId, inspectRunId)}
                >
                  Open transcript
                </button>
              </div>
              <details className="mt-3 text-[12px]">
                <summary>Attempts and verification</summary>
                <ol className="mt-2 space-y-2">
                  {task.attempts.map((attempt) => (
                    <li
                      key={attempt.runId}
                      data-task-run-id={attempt.runId}
                      data-task-phase={attempt.phase}
                      className="rounded-md bg-bg-2 p-2"
                    >
                      <strong>
                        {task.staged ? STAGE_LABELS[attempt.phase] : attempt.phase} ·{" "}
                        {attempt.state} · verification {attempt.verification}
                      </strong>
                      <p className="mt-1 whitespace-pre-wrap">{attempt.summary}</p>
                      <code>{attempt.runId}</code>
                      {task.staged && onOpenSession ? (
                        <button
                          type="button"
                          className={`${BUTTON} ml-2`}
                          onClick={() => onOpenSession(task.sessionId, attempt.runId)}
                        >
                          Open {STAGE_LABELS[attempt.phase].toLowerCase()} transcript
                        </button>
                      ) : null}
                      <ul className="mt-2 space-y-1">
                        {attempt.verificationReceipts.map((receipt) => (
                          <li key={receipt.toolCallId}>
                            <code>{receipt.command}</code> · exit {receipt.exitCode ?? "unknown"} ·{" "}
                            {receipt.passed ? "passed" : "failed or unverified"}
                          </li>
                        ))}
                      </ul>
                      {attempt.resultEvidence ? (
                        <div className="mt-2">
                          <p>
                            Completion declared:{" "}
                            {attempt.resultEvidence.declaredComplete ? "yes" : "no"}
                          </p>
                          <ul className="mt-1 space-y-1">
                            {attempt.resultEvidence.receipts.map((receipt) => (
                              <li key={receipt.toolCallId}>
                                {receipt.kind}: <code>{receipt.target}</code> ·{" "}
                                {receipt.passed ? "captured" : "failed or unverified"}
                                {receipt.truncated ? " · truncated" : ""}
                                {receipt.sourceHash ? (
                                  <p className="break-all font-mono">{receipt.sourceHash}</p>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ol>
              </details>
            </article>
          );
        })}
      </div>
    </section>
  );
}
