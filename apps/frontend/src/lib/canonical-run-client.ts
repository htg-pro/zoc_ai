/** Mounted chat's sole execution client. Python is used only for durable workspace data. */
import type { UIMessageChunk } from "ai";
import { workspaceGenerationForRoot } from "@zoc-studio/agent-runtime/workspace-generation";

import {
  ZocChatTransport,
  RuntimeRequestError,
  type ActiveRun,
  type SubmissionContext,
} from "@/features/chat/wire/zoc-transport";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";
import {
  clearConversationSaveFailure,
  reportConversationSaveFailure,
} from "@/features/chat/conversation-save-state";
import { readKnowledgeSelection } from "@/features/knowledge/selection";
import {
  readEditorSelection,
  type EditorSelection,
} from "@/features/editor/document-buffers/selection";
import type { AgentRunRequest } from "./gateway-client";
import type {
  RuntimeAdmission,
  RuntimeActiveRuns,
  RuntimeCommandCapability,
  RuntimeCommandRequest,
  RuntimeCommandResult,
} from "@zoc-studio/shared-types";
import {
  resolveRuntimeEndpoint,
  runtimeAuthHeaders,
  type ResolvedRuntime,
} from "./runtime-endpoint";
import { getTrustConfig } from "./trust";
import { getWorkspaceServicesClient } from "./workspace-services-client";

interface OwnedRun {
  sessionId: string;
  transport: ZocChatTransport;
  progress: ActiveRun;
  committedSeq: number;
  stream: ReadableStream<UIMessageChunk> | null;
  message?: ZocUIMessage;
  saveTimer?: ReturnType<typeof setTimeout>;
  saveChain?: Promise<void>;
  pendingSave?: ZocUIMessage;
  commandEndpoint?: ResolvedRuntime;
  commandStreamError?: Error;
  completionListeners?: Set<() => void>;
}

const runs = new Map<string, OwnedRun>();
const pendingIdentities = new Map<string, string>();
const sessionListeners = new Set<(sessionId: string) => void>();
export function subscribeRuntimeSessionChanges(listener: (sessionId: string) => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}
function notifySession(sessionId: string): void {
  sessionListeners.forEach((listener) => listener(sessionId));
}

export function runtimeSessionState(sessionId: string): "running" | "attention" | "idle" {
  const sessionRuns = [...runs.values()].filter((run) => run.sessionId === sessionId);
  for (const run of sessionRuns) {
    const lifecycle = run.message?.parts
      .filter((part) => part.type === "data-zoc-run")
      .at(-1)?.data;
    if (lifecycle?.state === "awaiting-approval") return "attention";
    if (!lifecycle || ["queued", "running"].includes(lifecycle.state)) return "running";
  }
  return "idle";
}

/** Reattach to the current process only. Discovery never admits or repeats a run. */
export async function recoverRuntimeRun(
  sessionId: string,
  workspaceRoot: string,
  preferredRunId?: string,
): Promise<{ runId: string; message?: ZocUIMessage } | null> {
  const endpoint = await resolveRuntimeEndpoint();
  const response = await fetch(
    `${endpoint.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/runs?expectedWorkspaceRoot=${encodeURIComponent(workspaceRoot)}`,
    { headers: runtimeAuthHeaders(endpoint) },
  );
  if (!response.ok)
    throw new Error(
      `Live run discovery failed (HTTP ${response.status}). The saved transcript is retained.`,
    );
  const discovered = (await response.json()) as RuntimeActiveRuns;
  if (
    discovered.schemaVersion !== 1 ||
    discovered.sessionId !== sessionId ||
    discovered.workspaceRoot !== workspaceRoot ||
    !Array.isArray(discovered.runs)
  )
    throw new Error("Live run discovery returned a different session or workspace.");
  const { isRestorableMessage } = await import("@/features/chat/transcript-persistence");
  const activeIds = new Set(discovered.runs.map((item) => item.runId));
  for (const [id, owned] of runs)
    if (owned.sessionId === sessionId && !activeIds.has(id) && !owned.commandEndpoint)
      runs.delete(id);
  notifySession(sessionId);
  const priority = (state: string) =>
    state === "awaiting-approval" ? 0 : state === "running" ? 1 : 2;
  const run = preferredRunId
    ? discovered.runs.find((item) => item.runId === preferredRunId)
    : [...discovered.runs].sort((a, b) => priority(a.state) - priority(b.state))[0];
  if (!run) return null;
  if (
    run.sessionId !== sessionId ||
    run.streamUrl !== `/v1/runs/${encodeURIComponent(run.runId)}/stream` ||
    !Number.isSafeInteger(run.lastSeq) ||
    run.lastSeq < 0
  )
    throw new Error("Live run discovery returned invalid reconnect data.");
  const snapshot =
    isRestorableMessage(run.snapshot) &&
    run.snapshot.role === "assistant" &&
    run.snapshot.id === run.messageId &&
    run.snapshot.metadata?.runId === run.runId
      ? run.snapshot
      : undefined;
  const snapshotSeq = snapshot?.metadata?.lastSeq ?? 0;
  if (!Number.isSafeInteger(snapshotSeq) || snapshotSeq < 0 || snapshotSeq > run.lastSeq)
    throw new Error("The live run snapshot has an invalid reconnect position.");
  const previous = runs.get(run.runId);
  if (previous) {
    if (snapshot && snapshotSeq > previous.committedSeq) {
      previous.message = snapshot;
      previous.committedSeq = snapshotSeq;
      previous.completionListeners?.forEach((listener) => listener());
    }
    return { runId: run.runId, message: previous.message };
  }
  let owned: OwnedRun;
  const transport = new ZocChatTransport({
    endpoint: resolveRuntimeEndpoint,
    sequenceMetadata: true,
    submission: () => {
      throw new Error("Recovered runs can only reconnect through their original owner.");
    },
    activeRun: () => ({ ...owned.progress, lastRenderedSeq: owned.committedSeq }),
    onRunProgress: (progress) => {
      owned.progress = progress;
    },
  });
  owned = {
    sessionId,
    transport,
    progress: { runId: run.runId, streamUrl: run.streamUrl, lastRenderedSeq: snapshotSeq },
    committedSeq: snapshotSeq,
    stream: null,
    message: snapshot,
  };
  runs.set(run.runId, owned);
  notifySession(sessionId);
  return { runId: run.runId, message: snapshot };
}

function saveProgress(
  owned: OwnedRun,
  onError: (error: unknown) => void,
  propagate = false,
): Promise<void> {
  const message = owned.pendingSave;
  if (!message) return owned.saveChain ?? Promise.resolve();
  owned.pendingSave = undefined;
  clearTimeout(owned.saveTimer);
  owned.saveTimer = undefined;
  const next = (owned.saveChain ?? Promise.resolve()).then(async () => {
    const client = await getWorkspaceServicesClient();
    await client.postMessage(owned.sessionId, message);
    clearConversationSaveFailure(owned.sessionId, owned.progress.runId);
  });
  owned.saveChain = next.catch((error: unknown) => {
    // Retain the newest snapshot for an explicit retry, including its committed cursor.
    owned.pendingSave ??= message;
    reportConversationSaveFailure(owned.sessionId, {
      key: owned.progress.runId,
      message: `Response save failed: ${error instanceof Error ? error.message : "Workspace storage is unavailable."}`,
      retry: () => saveProgress(owned, onError, true),
    });
    onError(error);
  });
  return propagate ? next : owned.saveChain;
}

export async function runtimeSubmission(
  request: AgentRunRequest,
  key: string,
): Promise<SubmissionContext> {
  if (!request.model || !request.provider) throw new Error("Select a model to run.");
  const contextManifest = request.workspaceContext?.length
    ? await (await import("@/features/chat/context/submit-snapshots")).submitSnapshots(request)
    : undefined;
  const policy = getTrustConfig(request.workspaceRoot ?? null);
  const knowledge = request.sessionId ? readKnowledgeSelection(request.sessionId) : null;
  const sampling = Object.fromEntries(
    (["temperature", "topP", "topK", "repeatPenalty", "maxTokens"] as const).flatMap((name) =>
      typeof request[name] === "number" ? [[name, request[name]]] : [],
    ),
  );
  return {
    mode: request.mode,
    permissionMode: policy.runMode === "ask" ? "ask" : "auto",
    modelRef: { provider: request.provider, modelId: request.model, baseUrl: request.baseUrl },
    mentions: (request.contextFiles ?? []).map((file) => ({
      kind: "file",
      ref: file.path,
      label: file.token,
    })),
    workspaceRoot: request.workspaceRoot,
    workspaceGeneration: await workspaceGenerationForRoot(request.workspaceRoot ?? "unbound"),
    idempotencyKey: key,
    isolation: request.reviewChanges === true,
    ...(contextManifest === undefined ? {} : { contextManifest }),
    ...(knowledge?.sourceIds.length
      ? {
          knowledge: {
            query: knowledge.query.trim() || request.input,
            sourceIds: [...knowledge.sourceIds],
          },
        }
      : {}),
    ...(Object.keys(sampling).length > 0 ? { sampling } : {}),
    ...(request.reasoningEffort == null ? {} : { reasoningEffort: request.reasoningEffort }),
  };
}

export async function includeEditorSelection(
  submission: SubmissionContext,
  selection: EditorSelection | null,
): Promise<SubmissionContext> {
  if (!selection?.text || selection.workspaceRoot !== submission.workspaceRoot) return submission;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(selection.text));
  const hash = `sha256:${Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const prefix = selection.dirty ? "Unsaved selection" : "Editor selection";
  return {
    ...submission,
    mentions: [
      ...submission.mentions,
      {
        kind: "symbol",
        ref: selection.path,
        label: `${prefix}: ${selection.path}`,
        content: selection.text,
      },
    ],
    contextManifest: {
      entries: [
        ...(submission.contextManifest?.entries ?? []),
        {
          path: selection.path,
          hash,
          kind: "summary",
          dirty: selection.dirty,
          sourceHash: selection.hash.startsWith("sha256:")
            ? selection.hash
            : `sha256:${selection.hash}`,
          ranges: [
            {
              startLine: selection.range.line,
              endLine: selection.range.endLine,
              startColumn: selection.range.column,
              endColumn: selection.range.endColumn,
            },
          ],
          estimatedTokens: Math.ceil(selection.text.length / 4),
          truncated: false,
          destinationModel: submission.modelRef.modelId,
        },
      ],
    },
  };
}

/** A stable message identity is reused by retries of an uncertain admission. */
export async function postAgentRun(
  request: AgentRunRequest & { userMessageId?: string },
): Promise<{ runId: string; sessionId: string }> {
  const sessionId = request.sessionId;
  if (!sessionId) throw new Error("Create a conversation before starting a run.");
  const selectedKnowledge = readKnowledgeSelection(sessionId);
  const selectedCode = readEditorSelection();
  const fingerprint = JSON.stringify({ request, selectedKnowledge, selectedCode });
  const userMessageId =
    request.userMessageId ?? pendingIdentities.get(fingerprint) ?? `user_${crypto.randomUUID()}`;
  pendingIdentities.set(fingerprint, userMessageId);
  const submission = await includeEditorSelection(
    await runtimeSubmission(request, `${sessionId}:${userMessageId}`),
    selectedCode,
  );
  const message: ZocUIMessage = {
    id: userMessageId,
    role: "user",
    parts: [{ type: "text", text: request.input }],
  };
  const client = await getWorkspaceServicesClient();
  // A durable user turn is required before admission: failures remain visible and retryable.
  const durableMessage = {
    ...message,
    ...(request.contextFiles?.length
      ? {
          metadata: {
            contextRefs: request.contextFiles.map((file) => ({
              ...file,
              name: file.path.split(/[\\/]/).pop() ?? file.token,
            })),
          },
        }
      : {}),
  };
  try {
    await client.postMessage(sessionId, durableMessage);
    clearConversationSaveFailure(sessionId, userMessageId);
  } catch (error) {
    reportConversationSaveFailure(sessionId, {
      key: userMessageId,
      message: `Message save failed: ${error instanceof Error ? error.message : "Workspace storage is unavailable."}`,
      retry: async () => {
        await client.postMessage(sessionId, durableMessage);
        clearConversationSaveFailure(sessionId, userMessageId);
      },
    });
    throw error;
  }
  let owned: OwnedRun | undefined;
  const transport = new ZocChatTransport({
    endpoint: resolveRuntimeEndpoint,
    sequenceMetadata: true,
    submission: () => submission,
    activeRun: () => (owned ? { ...owned.progress, lastRenderedSeq: owned.committedSeq } : null),
    onRunProgress: (progress) => {
      if (owned === undefined) {
        owned = { sessionId, transport, progress, committedSeq: 0, stream: null };
        runs.set(progress.runId, owned);
        notifySession(sessionId);
      } else owned.progress = progress;
    },
  });
  const stream = await transport.sendMessages({
    trigger: "submit-message",
    chatId: sessionId,
    messageId: userMessageId,
    messages: [message],
    abortSignal: undefined,
  });
  if (owned === undefined) throw new Error("The runtime did not return an owned run.");
  owned.stream = stream;
  pendingIdentities.delete(fingerprint);
  return { runId: owned.progress.runId, sessionId };
}

/** Part assembly is owned by the pinned AI SDK, including tool input/output and metadata. */
export function subscribeRunMessages(
  runId: string,
  callbacks: {
    onMessage(message: ZocUIMessage): void;
    onStatus(status: "connecting" | "open" | "interrupted" | "closed"): void;
    onError(error: unknown): void;
  },
): { stop(): void } {
  const owned = runs.get(runId);
  let stopped = false;
  let reader: ReadableStreamDefaultReader<ZocUIMessage> | undefined;
  let chunkReader: ReadableStreamDefaultReader<UIMessageChunk> | undefined;
  callbacks.onStatus("connecting");
  void (async () => {
    try {
      if (!owned)
        throw new Error(
          "This run is unavailable. Restore its conversation to inspect the saved transcript.",
        );
      if (owned.message) callbacks.onMessage(owned.message);
      const stream =
        owned.stream ?? (await owned.transport.reconnectToStream({ chatId: owned.sessionId }));
      owned.stream = null;
      if (!stream || stopped) {
        await stream?.cancel();
        return;
      }
      const { readUIMessageStream } = await import("ai");
      if (stopped) {
        await stream.cancel();
        return;
      }
      chunkReader = stream.getReader();
      const rawReader = chunkReader;
      // Cancel the transport input and let SDK assembly close naturally. Cancelling the
      // SDK output directly races its final close in the pinned AI SDK.
      const source = new ReadableStream<UIMessageChunk>({
        async pull(controller) {
          try {
            const next = await rawReader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          } catch (error) {
            controller.error(error);
          }
        },
        cancel: (reason) => rawReader.cancel(reason),
      });
      reader = readUIMessageStream<ZocUIMessage>({
        stream: source,
        message: owned.message,
        terminateOnError: true,
      }).getReader();
      callbacks.onStatus("open");
      for (;;) {
        const { done, value } = await reader.read();
        if (stopped) {
          if (done) break;
          continue;
        }
        if (done) break;
        if (
          owned.commandEndpoint &&
          value.parts.some(
            (part) => part.type === "data-zoc-run" && part.data.state === "interrupted",
          )
        ) {
          owned.commandStreamError = new Error("The extension command stream was interrupted.");
          owned.completionListeners?.forEach((listener) => listener());
        }
        const committed =
          typeof value.metadata?.lastSeq === "number" &&
          value.metadata.lastSeq > owned.committedSeq;
        if (committed) {
          const previousState = runtimeSessionState(owned.sessionId);
          owned.message = value;
          owned.committedSeq = value.metadata!.lastSeq!;
          owned.completionListeners?.forEach((listener) => listener());
          if (previousState !== runtimeSessionState(owned.sessionId))
            notifySession(owned.sessionId);
        }
        callbacks.onMessage(value);
        // Commit a snapshot and its reconnect position together, never a transport-received floor.
        if (committed) {
          owned.pendingSave = value;
          if (!owned.saveTimer)
            owned.saveTimer = setTimeout(() => {
              void saveProgress(owned, callbacks.onError);
            }, 250);
        }
      }
      if (stopped) return;
      await saveProgress(owned, callbacks.onError);
      if (owned.commandEndpoint && !commandCompletion(owned.message, runId))
        owned.commandStreamError = new Error(
          "The command stream closed without a terminal receipt.",
        );
      owned.completionListeners?.forEach((listener) => listener());
      if (!stopped) callbacks.onStatus("closed");
    } catch (error) {
      if (!stopped) {
        if (owned?.commandEndpoint) {
          owned.commandStreamError =
            error instanceof Error ? error : new Error("The command stream failed.");
          owned.completionListeners?.forEach((listener) => listener());
        }
        callbacks.onError(error);
        callbacks.onStatus("interrupted");
      }
    } finally {
      reader?.releaseLock();
      chunkReader?.releaseLock();
    }
  })();
  return {
    stop() {
      stopped = true;
      void chunkReader?.cancel().catch(() => undefined);
    },
  };
}

/** Command admission shares canonical transport ownership; the mounted reader remains sole consumer. */
export async function commandCapability(
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<{ endpoint: ResolvedRuntime; capability: RuntimeCommandCapability }> {
  const endpoint = await resolveRuntimeEndpoint(signal);
  const response = await fetch(
    `${endpoint.baseUrl}/v1/commands/capabilities?expectedWorkspaceRoot=${encodeURIComponent(workspaceRoot)}`,
    { headers: runtimeAuthHeaders(endpoint), signal },
  );
  const capability = (await response.json()) as RuntimeCommandCapability;
  if (
    !response.ok ||
    capability.schemaVersion !== 1 ||
    capability.workspaceRoot !== workspaceRoot ||
    typeof capability.workspaceGeneration !== "string" ||
    !capability.workspaceGeneration ||
    capability.strictArgv !== true ||
    capability.isolationRequired !== true ||
    capability.approvalScope !== "call"
  )
    throw new Error(
      "The runtime could not qualify isolated extension commands for this workspace.",
    );
  if (capability.supported !== true)
    throw new Error(capability.reason ?? "Native command isolation is unavailable.");
  return { endpoint, capability };
}

export async function cancelCommandInvocation(
  request: RuntimeCommandRequest,
  endpoint: ResolvedRuntime,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`${endpoint.baseUrl}/v1/commands/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json", ...runtimeAuthHeaders(endpoint) },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok)
        throw new Error(`Invocation cancellation failed (HTTP ${response.status}).`);
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

export async function postCommandRun(
  request: RuntimeCommandRequest,
  endpoint: ResolvedRuntime,
  signal?: AbortSignal,
): Promise<{ runId: string; sessionId: string }> {
  signal?.throwIfAborted();
  let cancellation: Promise<void> | undefined;
  const cancel = () => {
    cancellation ??= cancelCommandInvocation(request, endpoint);
    void cancellation.catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    let admission: RuntimeAdmission | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // A short admission deadline is independent of worker cancellation. An uncertain response
        // retries the exact invocation, then its owner cancels it if the worker already stopped.
        const response = await fetch(`${endpoint.baseUrl}/v1/commands`, {
          method: "POST",
          headers: { "content-type": "application/json", ...runtimeAuthHeaders(endpoint) },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(10_000),
        });
        const value = (await response.json()) as RuntimeAdmission & {
          code?: string;
          message?: string;
          retryable?: boolean;
        };
        if (!response.ok)
          throw new RuntimeRequestError(response.status, {
            code: value.code ?? "command_admission_failed",
            message: value.message ?? "The command could not be admitted.",
            details: null,
            retryable: value.retryable ?? false,
          });
        admission = value;
        break;
      } catch (error) {
        if (error instanceof RuntimeRequestError || attempt === 1) throw error;
      }
    }
    if (
      !admission ||
      typeof admission.runId !== "string" ||
      !admission.runId ||
      admission.streamUrl !== `/v1/runs/${encodeURIComponent(admission.runId)}/stream`
    )
      throw new Error("The runtime returned invalid command ownership.");
    const prior = runs.get(admission.runId);
    if (prior) {
      if (
        prior.sessionId !== request.sessionId ||
        prior.commandEndpoint?.baseUrl !== endpoint.baseUrl ||
        prior.commandEndpoint.token !== endpoint.token
      )
        throw new Error("The admitted command has another owner.");
      return { runId: admission.runId, sessionId: request.sessionId };
    }
    let owned: OwnedRun;
    const transport = new ZocChatTransport({
      endpoint: async () => endpoint,
      sequenceMetadata: true,
      submission: () => {
        throw new Error("Command runs can only reconnect to their original admission.");
      },
      activeRun: () => ({ ...owned.progress, lastRenderedSeq: owned.committedSeq }),
      onRunProgress: (progress) => {
        owned.progress = progress;
      },
    });
    owned = {
      sessionId: request.sessionId,
      transport,
      progress: { runId: admission.runId, streamUrl: admission.streamUrl, lastRenderedSeq: 0 },
      committedSeq: 0,
      stream: null,
      commandEndpoint: endpoint,
      completionListeners: new Set(),
    };
    runs.set(admission.runId, owned);
    notifySession(request.sessionId);
    return { runId: admission.runId, sessionId: request.sessionId };
  } catch (error) {
    if (error instanceof RuntimeRequestError && error.status < 500) throw error;
    cancel();
    try {
      await cancellation;
    } catch {
      throw new Error(
        "Command admission was uncertain and its invocation could not be cancelled. Inspect the saved extension conversation before retrying.",
      );
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function commandCompletion(
  message: ZocUIMessage | undefined,
  runId: string,
): { result?: RuntimeCommandResult; error?: Error } | null {
  if (!message || message.metadata?.runId !== runId) return null;
  const lifecycle = message.parts.filter((part) => part.type === "data-zoc-run").at(-1)?.data;
  if (lifecycle?.runId !== runId) return null;
  if (!lifecycle || !["completed", "failed", "cancelled"].includes(lifecycle.state)) return null;
  const tool = message.parts.find(
    (part) => part.type === "tool-workspace_run_command" && part.toolCallId === `${runId}:command`,
  );
  const output =
    tool && "output" in tool
      ? (tool.output as { ok?: boolean; value?: RuntimeCommandResult })
      : undefined;
  const value = output?.value;
  if (
    lifecycle.state === "completed" &&
    output?.ok === true &&
    value &&
    value.exitCode === 0 &&
    typeof value.stdout === "string" &&
    typeof value.stderr === "string" &&
    value.timedOut === false
  )
    return { result: value };
  return {
    error: new Error(
      lifecycle.state === "cancelled"
        ? "The extension command was cancelled."
        : "The extension command failed. Inspect its saved command receipt.",
    ),
  };
}

export function waitForCommandRun(
  runId: string,
  signal?: AbortSignal,
): Promise<RuntimeCommandResult> {
  const owned = runs.get(runId);
  if (!owned?.commandEndpoint)
    return Promise.reject(new Error("The extension command has no canonical owner."));
  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + 30 * 60_000;
    const deadlineTimer = setTimeout(
      () => finish({ error: new Error("The extension command completion deadline expired.") }),
      30 * 60_000,
    );
    const finish = (outcome: ReturnType<typeof commandCompletion>) => {
      if (!outcome || settled) return;
      settled = true;
      clearTimeout(pollTimer);
      clearTimeout(deadlineTimer);
      owned.completionListeners?.delete(check);
      signal?.removeEventListener("abort", abort);
      if (outcome.result) resolve(outcome.result);
      else reject(outcome.error);
    };
    const check = () =>
      finish(
        owned.commandStreamError
          ? { error: owned.commandStreamError }
          : commandCompletion(owned.message, runId),
      );
    const abort = () => finish({ error: new Error("The extension command owner stopped.") });
    owned.completionListeners?.add(check);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    check();
    // Conversation switches detach the sole SSE reader. Durable snapshots let an SDK
    // waiter observe terminal results without taking a competing stream subscription.
    const poll = async (): Promise<void> => {
      if (settled) return;
      if (Date.now() >= deadline) {
        finish({ error: new Error("The extension command completion deadline expired.") });
        return;
      }
      try {
        const client = await getWorkspaceServicesClient();
        const [messages, { isRestorableMessage }] = await Promise.all([
          client.listMessages(owned.sessionId),
          import("@/features/chat/transcript-persistence"),
        ]);
        if (settled) return;
        const saved = messages.find(
          (message) =>
            isRestorableMessage(message) &&
            message.metadata?.runId === runId &&
            message.id === `msg_${runId}`,
        );
        if (isRestorableMessage(saved)) finish(commandCompletion(saved, runId));
      } catch {
        /* Transient history failures remain bounded by the owner/deadline. */
      }
      if (!settled)
        pollTimer = setTimeout(() => {
          void poll();
        }, 1000);
    };
    void poll();
  });
}

async function control(runId: string, action: string, body?: unknown): Promise<unknown> {
  const endpoint = runs.get(runId)?.commandEndpoint ?? (await resolveRuntimeEndpoint());
  const response = await fetch(
    `${endpoint.baseUrl}/v1/runs/${encodeURIComponent(runId)}/${action}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...runtimeAuthHeaders(endpoint) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(runs.get(runId)?.commandEndpoint ? { signal: AbortSignal.timeout(10_000) } : {}),
    },
  );
  const value = (await response.json()) as {
    code?: string;
    message?: string;
    details?: string;
    retryable?: boolean;
  };
  if (!response.ok)
    throw new RuntimeRequestError(response.status, {
      code: value.code ?? "runtime_unavailable",
      message: value.message ?? "The runtime could not complete this action.",
      details: value.details ?? null,
      retryable: value.retryable ?? false,
    });
  return value;
}

export async function postAgentCancel(runId: string): Promise<void> {
  await control(runId, "cancel");
}
export async function postAgentInterject(request: {
  runId: string;
  text: string;
}): Promise<boolean> {
  try {
    await control(request.runId, "steer", { steeringId: crypto.randomUUID(), text: request.text });
    return true;
  } catch (error) {
    if (error instanceof RuntimeRequestError && error.envelope.code === "run_not_active")
      return false;
    throw error;
  }
}
export interface ProposalSelection {
  proposalId: string;
  hunkIds: readonly string[];
  acceptedFiles: readonly string[];
}
export async function postAgentDecision(request: {
  runId: string;
  requestId: string;
  decision: "approve" | "reject";
  selection?: ProposalSelection;
}): Promise<void> {
  await control(request.runId, "approvals", {
    kind: "tool",
    requestId: request.requestId,
    decision: request.decision,
    scope: "call",
    ...(request.selection ? { selection: request.selection } : {}),
  });
}
