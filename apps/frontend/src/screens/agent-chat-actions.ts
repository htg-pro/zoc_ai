/** Mounted chat actions use the TypeScript run owner; Python supplies durable sessions and legacy diaries. */

import { markSubmit } from "@/features/chat/first-part-latency";
import { subscribeRunMessages, recoverRuntimeRun } from "@/lib/canonical-run-client";
import type { ProposalSelection } from "@/lib/canonical-run-client";
import {
  postAgentCancel,
  postAgentDecision,
  postAgentInterject,
  postAgentRun,
} from "@/lib/canonical-run-client";
import { getAgentDiary, GatewayRequestError } from "@/lib/gateway-client";
import { RuntimeRequestError } from "@/features/chat/wire/zoc-transport";
import { RuntimeUnavailableError } from "@/lib/runtime-endpoint";
import {
  assertReadableTranscript,
  getWorkspaceServicesClient,
  WorkspaceServicesRequestError,
} from "@/lib/workspace-services-client";
import { queueSessionDraft, flushSessionDraft } from "@/features/chat/session-drafts";
import { addToAllowlist } from "@/lib/trust";
import { wireProviderId } from "@/lib/providers";
import { replyBlockedReason } from "@/features/chat/reply-readiness";
import { currentViewerContext } from "@/lib/viewer-context";
import { agentFeedbackAppend, pickWorkspaceFiles } from "@/lib/tauri-bridge";
import {
  allowlistPrefix,
  appendTurnEvent,
  bindTurnRun,
  conversationHistory,
  isLive,
  openTurn,
  patchAgentChat,
  readAgentChat,
  resetAgentChat,
  setTurnMessage,
  type FeedbackDraft,
} from "@/screens/agent-chat-store";
import { runRequestFor } from "@/screens/working-page-actions";
import {
  mentionToken,
  patchWorkingPage,
  readWorkingPage,
  withMention,
  type Attachment,
} from "@/screens/working-page-store";

/** The service copy for a dead sidecar, matching every other surface. */
const UNREACHABLE =
  "Can't reach the agent service, so nothing was sent. Check that the Zoc AI agent is running and try again.";
const STREAM_INTERRUPTED =
  "The connection to this run was interrupted. Inspect the saved transcript and receipts before continuing.";

function userMessage(err: unknown, fallback = UNREACHABLE): string {
  // A `GatewayRequestError`'s message is the Gateway's own `detail.message`, already
  // written for a person. A raw `TypeError: Failed to fetch` is not.
  if (
    err instanceof GatewayRequestError ||
    err instanceof RuntimeRequestError ||
    err instanceof RuntimeUnavailableError ||
    err instanceof WorkspaceServicesRequestError
  )
    return err.message;
  return fallback;
}

/**
 * One subscription at a time.
 *
 * Module-level rather than per-component so a re-render cannot open a second socket on the same run,
 * which would double every frame in the transcript — the gateway replays from `?since_seq=` per
 * connection and has no idea two of ours are listening.
 */
let subscription: { stop(): void } | null = null;
// Requests may finish after a different conversation has reused the same local turn ids.
let chatGeneration = 0;
let streamGeneration = 0;
let selectionGeneration = 0;

function attach(turnId: string, runId: string): void {
  const stream = ++streamGeneration;
  subscription?.stop();
  patchAgentChat({ status: "connecting", attachedRunId: runId, cancelling: false, deciding: null });
  const generation = chatGeneration;
  subscription = subscribeRunMessages(runId, {
    onMessage: (message) => {
      if (generation !== chatGeneration || stream !== streamGeneration) return;
      setTurnMessage(turnId, message);
    },
    onError: (error) => {
      if (generation !== chatGeneration || stream !== streamGeneration) return;
      patchAgentChat({ error: userMessage(error, STREAM_INTERRUPTED) });
    },
    onStatus: (status) => {
      if (generation !== chatGeneration || stream !== streamGeneration) return;
      patchAgentChat({ status });
    },
  });
}

/**
 * Reopen a finished run — Activity's chevron, and the sidebar's rows for a settled run.
 *
 * The transcript is rebuilt from `.zocai/session_diary.jsonl` (`GET /v1/agent/diary?runId=…`) rather
 * than from the run's replay buffer: the registry forgets a run once it closes and its stream drains, so
 * replay 404s for exactly the runs worth reopening. The diary survives a restart, which is what makes
 * "open the run I did yesterday" possible at all.
 *
 * No subscription is opened. A settled run emits nothing further, and subscribing would ask the bus for
 * a run it no longer tracks — `enterAgentChat` is still the path for a live one.
 *
 * A diary that answers nothing leaves the turn with the prompt alone rather than an error: an old run
 * whose entries have rotated out is a thin transcript, not a failure, and the header still reports what
 * the run list knew about it.
 */
export async function reopenAgentChat(runId: string, title: string): Promise<void> {
  const page = readWorkingPage();
  stopAgentChat();
  resetAgentChat();
  patchAgentChat({
    model: page.model,
    mode: page.mode,
    approvals: page.approvals,
    isolate: page.isolate,
    workspaceRoot: page.workspaceRoot,
    // The run is over, so the dot is not "connecting" and never will be.
    status: "closed",
  });
  const turnId = openTurn(title);
  bindTurnRun(turnId, runId);
  const generation = chatGeneration;
  try {
    const frames = await getAgentDiary(runId);
    if (generation !== chatGeneration) return;
    for (const frame of frames) {
      appendTurnEvent(turnId, frame as unknown as Parameters<typeof appendTurnEvent>[1]);
    }
  } catch (err) {
    if (generation !== chatGeneration) return;
    patchAgentChat({ error: userMessage(err) });
  }
}

/** Reopening reads complete sessions. It never dispatches or automatically resumes effects. */
export async function reopenAgentChatSession(
  sessionId: string,
  preferredRunId?: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const selection = ++selectionGeneration;
  const ownsSelection = () => {
    if (selection !== selectionGeneration) return false;
    if (isCurrent()) return true;
    if (readAgentChat().restoration?.attempt === selection) patchAgentChat({ restoration: null });
    return false;
  };
  const previous = readAgentChat();
  const previousAttachments = readWorkingPage().attachments;
  patchAgentChat({
    restoration: {
      sessionId,
      preferredRunId,
      attempt: selection,
      status: "loading",
      message: "Reading saved conversation…",
    },
  });
  try {
    // Retry reads the target again before attempting any retained draft write.
    if (previous.sessionId && !previous.restoration) await flushSessionDraft(previous.sessionId);
    if (!ownsSelection()) return;
    const client = await getWorkspaceServicesClient();
    const [session, snapshot] = await Promise.all([
      client.getSession(sessionId),
      client.getTranscript(sessionId),
    ]);
    if (!ownsSelection()) return;
    assertReadableTranscript(snapshot);
    if (
      snapshot.draft &&
      (typeof snapshot.draft.text !== "string" || !Array.isArray(snapshot.draft.attachments))
    )
      throw new Error("The saved draft is unreadable. Its original records were preserved.");
    if (session.workspace_root !== readWorkingPage().workspaceRoot)
      throw new Error("Open this conversation's workspace before restoring it.");
    const { restoreConversation, restoreDraftAttachments } =
      await import("@/features/chat/restore-conversation");
    if (!ownsSelection()) return;
    const restored = restoreConversation(snapshot.messages);
    const page = readWorkingPage();
    const lastMessage = [...restored.turns].reverse().find((turn) => turn.message)?.message;
    const recordedRunSelection =
      lastMessage?.metadata?.provider !== undefined || lastMessage?.metadata?.model !== undefined;
    const provider = recordedRunSelection ? lastMessage?.metadata?.provider : session.provider;
    const modelId = recordedRunSelection ? lastMessage?.metadata?.model : session.model;
    const commandHistory = provider === "extension-command" && modelId === "command";
    const selected =
      !commandHistory && provider && modelId
        ? (page.models.find(
            (model) =>
              model.model === modelId &&
              wireProviderId(model.provider) === wireProviderId(provider),
          ) ?? null)
        : null;
    const modelError = commandHistory
      ? "This session contains command history. Select an AI model to send a follow-up message."
      : selected
        ? null
        : provider && modelId
          ? `The saved model ${modelId} from ${provider} is unavailable. Select a model before sending another message.`
          : "This historical session did not record a complete provider and model selection. Select a model before sending another message.";
    const backupRecovered =
      typeof snapshot.recovery?.backup === "string" && snapshot.recovery.backup.length > 0;
    let historyWarning =
      [
        backupRecovered
          ? "Conversation recovered from a backup. The original records were preserved."
          : null,
        restored.interrupted
          ? "This conversation contains interrupted work. Inspect its receipts before explicitly resuming."
          : null,
        restored.invalidRecords > 0
          ? `${restored.invalidRecords} malformed records could not be displayed; the original records remain stored.`
          : null,
      ]
        .filter(Boolean)
        .join(" ") || null;
    const current = readAgentChat();
    const currentAttachments = readWorkingPage().attachments;
    const localDraftChanged =
      previous.restoration ||
      current.reply !== previous.reply ||
      currentAttachments !== previousAttachments;
    let reply = snapshot.draft?.text ?? "";
    let attachments = restoreDraftAttachments(snapshot.draft?.attachments ?? []);
    const unreadableAttachments = (snapshot.draft?.attachments.length ?? 0) - attachments.length;
    if (unreadableAttachments > 0)
      historyWarning = [
        historyWarning,
        `${unreadableAttachments} saved draft attachments could not be displayed; their original records remain stored.`,
      ]
        .filter(Boolean)
        .join(" ");
    if (previous.sessionId && current.sessionId === previous.sessionId && localDraftChanged) {
      if (previous.sessionId === sessionId) {
        reply = current.reply;
        attachments = currentAttachments.map((item) => ({ ...item }));
      } else {
        let retained = current;
        let retainedAttachments = currentAttachments;
        for (;;) {
          queueSessionDraft(
            previous.sessionId,
            { text: retained.reply, attachments: retainedAttachments.map((item) => ({ ...item })) },
            () => undefined,
          );
          await flushSessionDraft(previous.sessionId);
          if (!ownsSelection()) return;
          const latest = readAgentChat();
          const latestAttachments = readWorkingPage().attachments;
          if (latest.reply === retained.reply && latestAttachments === retainedAttachments) break;
          retained = latest;
          retainedAttachments = latestAttachments;
        }
      }
    }
    if (!ownsSelection()) return;
    stopAgentChat();
    resetAgentChat();
    const generation = chatGeneration;
    const discoverySelection = selectionGeneration;
    const discoveryStream = streamGeneration;
    const ownsDiscovery = () =>
      generation === chatGeneration &&
      discoverySelection === selectionGeneration &&
      discoveryStream === streamGeneration;
    patchAgentChat({
      turns: restored.turns,
      status: "closed",
      sessionId,
      model: selected,
      mode: lastMessage?.metadata?.conversationMode ?? page.mode,
      approvals: page.approvals,
      isolate: page.isolate,
      workspaceRoot: session.workspace_root,
      reply,
      error: modelError,
      restoration: null,
      historyWarning,
      backupRecovered,
      backupName: backupRecovered ? snapshot.recovery!.backup : null,
    });
    patchWorkingPage({ attachments });
    try {
      const active = await recoverRuntimeRun(sessionId, session.workspace_root, preferredRunId);
      if (!ownsDiscovery()) return;
      if (active) {
        const state = readAgentChat();
        let turn = state.turns.find((item) => item.runId === active.runId);
        if (!turn) {
          turn = {
            id: active.message?.metadata?.userMessageId ?? `turn_${active.runId}`,
            runId: active.runId,
            prompt: "Task run",
            events: [],
            ...(active.message ? { message: active.message } : {}),
          };
          patchAgentChat({ turns: [...state.turns, turn] });
        } else if (active.message) setTurnMessage(turn.id, active.message);
        patchAgentChat({ error: modelError });
        attach(turn.id, active.runId);
      }
    } catch (cause) {
      if (ownsDiscovery())
        patchAgentChat({
          error: [
            modelError,
            cause instanceof Error
              ? cause.message
              : "Saved session restored; the live runtime is unavailable.",
          ]
            .filter(Boolean)
            .join(" "),
        });
    }
  } catch (error) {
    if (ownsSelection())
      patchAgentChat({
        restoration: {
          sessionId,
          preferredRunId,
          attempt: selection,
          status: "unavailable",
          message: error instanceof Error ? error.message : userMessage(error),
        },
      });
  }
}

/** Drop the subscription. Idempotent; safe from an unmount effect. */
export function stopAgentChat(): void {
  selectionGeneration += 1;
  chatGeneration += 1;
  streamGeneration += 1;
  subscription?.stop();
  subscription = null;
}

/**
 * Enter the screen on an accepted run.
 *
 * The settings are copied from the composer rather than re-read later, because they are what this run
 * was started with — a model or approval policy changed afterwards belongs to the next run, and the
 * Gateway already froze this one's `permission` at start.
 */
export function enterAgentChat(runId: string, prompt: string): void {
  const page = readWorkingPage();
  stopAgentChat();
  resetAgentChat();
  patchAgentChat({
    model: page.model,
    mode: page.mode,
    approvals: page.approvals,
    isolate: page.isolate,
    workspaceRoot: page.workspaceRoot,
    sessionId: page.startedRunId === runId ? page.startedSessionId : null,
    reply: page.startedRunId === runId ? page.prompt : "",
  });
  const turnId = openTurn(prompt);
  bindTurnRun(turnId, runId);
  attach(turnId, runId);
}

/** The newest turn, which is the one a decision or an interrupt applies to. */
function liveRunId(): string | null {
  const data = readAgentChat();
  return data.attachedRunId ?? data.turns.at(-1)?.runId ?? null;
}

/**
 * Stop the run — the header's circle-stop, and Esc.
 *
 * `alreadyFinished` is the ordinary outcome of a race with completion and is not an error, so it
 * leaves no sentence behind. The transcript keeps every frame that arrived before the stop landed;
 * the subscription closes itself on the `done` frame the Gateway emits in response.
 */
export async function interruptRun(): Promise<void> {
  if (currentViewerContext().readOnly || readAgentChat().cancelling) return;
  const runId = liveRunId();
  if (runId === null) return;
  const generation = chatGeneration;
  const stream = streamGeneration;
  patchAgentChat({ cancelling: true, error: null });
  try {
    await postAgentCancel(runId);
  } catch (err) {
    if (generation !== chatGeneration || stream !== streamGeneration) return;
    patchAgentChat({ error: userMessage(err) });
  } finally {
    if (generation === chatGeneration && stream === streamGeneration)
      patchAgentChat({ cancelling: false });
  }
}

/**
 * Answer an approval gate.
 *
 * The answer is written to the store before the POST rather than after, because the run is blocked on
 * it and a slow round trip would leave the buttons live on a card the user has already answered. A
 * failure puts the sentence up and takes the answer back, so the gate can be answered again.
 */
export async function decideApproval(
  blockId: string,
  decision: "approve" | "reject",
  selection?: ProposalSelection,
): Promise<void> {
  if (currentViewerContext().readOnly || readAgentChat().deciding !== null || !isLive(readAgentChat())) return;
  const runId = liveRunId();
  if (runId === null) return;
  const message = readAgentChat().turns.find((turn) => turn.runId === runId)?.message;
  const request = message?.parts.find(
    (part) => part.type === "data-zoc-permission" && part.data.requestId === blockId,
  );
  if (
    request?.type === "data-zoc-permission" &&
    request.data.proposalId &&
    decision === "approve"
  ) {
    if (
      request.data.proposalId !== selection?.proposalId ||
      (selection.hunkIds.length === 0 && selection.acceptedFiles.length === 0)
    ) {
      patchAgentChat({ error: "Select the proposed hunks before applying this change." });
      return;
    }
    if (Date.parse(request.data.expiresAt) <= Date.now()) {
      patchAgentChat({ error: "This proposal approval has expired." });
      return;
    }
  }
  const generation = chatGeneration;
  const stream = streamGeneration;
  patchAgentChat({
    deciding: blockId,
    error: null,
    decisions: { ...readAgentChat().decisions, [blockId]: decision },
  });
  try {
    await postAgentDecision({
      runId,
      requestId: blockId,
      decision,
      ...(selection ? { selection } : {}),
    });
  } catch (err) {
    if (generation !== chatGeneration || stream !== streamGeneration) return;
    const rest = { ...readAgentChat().decisions };
    delete rest[blockId];
    patchAgentChat({ error: userMessage(err), decisions: rest });
  } finally {
    if (generation === chatGeneration && stream === streamGeneration)
      patchAgentChat({ deciding: null });
  }
}

/**
 * "Always allow git commit" — the allowlist entry, then the answer.
 *
 * The entry is recorded first and unconditionally: it is a stored preference the user expressed, and
 * it holds even if this run's gate then fails to answer. See the module header for why both writes
 * are needed.
 */
export async function allowAlways(blockId: string, command: string): Promise<void> {
  if (!isLive(readAgentChat())) return;
  const entry = allowlistPrefix(command);
  if (entry.length > 0) addToAllowlist("commandAllowlist", entry);
  await decideApproval(blockId, "approve");
}

/** The reply box, which is only ever a draft until it is sent. */
export function setReply(reply: string): void {
  patchAgentChat({ reply, error: null });
  saveReplyDraft();
}

export function saveReplyDraft(): void {
  const { sessionId, reply, restoration } = readAgentChat();
  if (!sessionId || restoration) return;
  const generation = chatGeneration;
  queueSessionDraft(
    sessionId,
    {
      text: reply,
      attachments: readWorkingPage().attachments.map((attachment) => ({ ...attachment })),
    },
    (error) => {
      if (generation === chatGeneration && readAgentChat().sessionId === sessionId) {
        const code =
          error instanceof WorkspaceServicesRequestError
            ? (error.body as { detail?: { code?: string } })?.detail?.code
            : undefined;
        patchAgentChat({
          error: `Draft save failed: ${userMessage(error)}`,
          ...(code === "transcript_corrupt"
            ? {
                restoration: {
                  sessionId,
                  attempt: selectionGeneration,
                  status: "unavailable" as const,
                  message: userMessage(error),
                },
              }
            : {}),
        });
      }
    },
  );
}

/** Attachment removal belongs to the reply's durable session, not the first-session prompt. */
export function removeReplyAttachment(token: string): void {
  patchWorkingPage({
    attachments: readWorkingPage().attachments.filter((item) => item.token !== token),
  });
  saveReplyDraft();
}

/**
 * The dock's `+`: pick files, and mention them in the reply.
 *
 * Not the Working Page's `attachFiles`, which appends the `@token` to *that* screen's draft. The two
 * halves have to land in different stores: the chips belong to the composer state, because that is
 * where `runRequestFor` reads `contextFiles` from, while the mention has to be in the text actually
 * being sent — and `expand_prompt_file_mentions` keys the files by the visible token, so a chip whose
 * mention went to the wrong box would send nothing.
 */
export async function attachReplyFiles(paths?: readonly string[]): Promise<void> {
  const page = readWorkingPage();
  const generation = chatGeneration;
  const picked = paths ?? await pickWorkspaceFiles(page.workspaceRoot);
  if (generation !== chatGeneration || page.workspaceRoot !== readWorkingPage().workspaceRoot)
    return;
  if (picked.length === 0) return;

  const attachments: Attachment[] = [...readWorkingPage().attachments];
  let reply = readAgentChat().reply;
  for (const path of picked) {
    if (attachments.some((a) => a.path === path)) continue;
    const name = path.split(/[\\/]/).pop() ?? path;
    const token = mentionToken(name, attachments);
    attachments.push({ token, path, name });
    reply = withMention(reply, token);
  }
  patchWorkingPage({ attachments });
  patchAgentChat({ reply, error: null });
  saveReplyDraft();
}

/**
 * Send the reply — into the running loop if there is one, otherwise as a follow-up run.
 *
 * ## While a run is live
 *
 * `POST /v1/agent/interject` hands the words to that run's loop, which reads them at the top of its
 * next step. This is the endpoint §2.3's "Steer the agent, or add context…" always implied and never
 * had; before it, a reply during a run was refused with a sentence.
 *
 * The refusal path is still here and still matters, because "accepted" is the Gateway's answer and not
 * ours: a run that settled between the keystroke and the POST, and an older Gateway with no such route,
 * both answer no. Then the text goes on `queued` and leaves as the next turn's prompt, which is where
 * the `+N` on the send button comes from.
 *
 * ## Once the run has ended
 *
 * A new run, with anything queued carried in front of it: the turn opens before the POST so the user's
 * words appear immediately, and stays with `runId: null` if the POST fails, which keeps the failed
 * attempt visible next to the sentence explaining it.
 */
export async function sendReply(): Promise<string | null> {
  // Same clock start as the Working Page's submit: a follow-up turn is a run, and its first frame is the
  // paint the budget is measured to.
  markSubmit();
  const state = readAgentChat();
  if (state.sending || state.restoration) return null;
  const generation = chatGeneration;
  const typed = state.reply.trim();
  if (typed.length === 0 && state.queued.length === 0) {
    patchAgentChat({ error: "Type a message before sending." });
    return null;
  }
  const blocked = replyBlockedReason(
    state,
    readWorkingPage().llamaStatus,
    currentViewerContext().readOnly,
  );
  if (blocked) {
    patchAgentChat({ error: blocked });
    return null;
  }

  if (isLive(state) && typed.length > 0) {
    const runId = liveRunId();
    if (runId !== null) {
      patchAgentChat({ sending: true, error: null });
      try {
        const accepted = await postAgentInterject({ runId, text: typed });
        if (generation !== chatGeneration) return null;
        if (accepted) {
          if (readAgentChat().reply === state.reply) patchAgentChat({ reply: "" });
          return runId;
        }
        // Not an error: the run is finishing, or this Gateway predates the route. Hold the words.
        patchAgentChat({
          ...(readAgentChat().reply === state.reply ? { reply: "" } : {}),
          queued: [...readAgentChat().queued, typed],
        });
        return null;
      } catch (err) {
        if (generation !== chatGeneration) return null;
        patchAgentChat({ error: userMessage(err) });
        return null;
      } finally {
        if (generation === chatGeneration) {
          patchAgentChat({ sending: false });
          saveReplyDraft();
        }
      }
    }
  }

  if (isLive(state)) {
    // Nothing typed, and a run in flight: the queue is already holding what there is to send.
    return null;
  }

  // Queued messages lead: they were said first, and a follow-up that dropped them would lose them.
  const prompt = [...state.queued, typed].filter((part) => part.length > 0).join("\n\n");
  const request = runRequestFor(
    {
      ...readWorkingPage(),
      model: state.model,
      mode: state.mode,
      isolate: state.isolate,
      approvals: state.approvals,
      workspaceRoot: state.workspaceRoot,
    },
    prompt,
  );
  if (request === null) {
    patchAgentChat({ error: "Select a model to run." });
    return null;
  }

  patchAgentChat({ sending: true, error: null, reply: "", queued: [] });
  const turnId = openTurn(prompt);
  try {
    const { runId, sessionId } = await postAgentRun({
      ...request,
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      history: conversationHistory(state),
    });
    if (generation !== chatGeneration) return null;
    if (sessionId) patchAgentChat({ sessionId });
    if (request.workspaceContext?.length) {
      const attachments = readWorkingPage().attachments.filter(
        ({ snapshot }) => snapshot === undefined || !request.workspaceContext?.includes(snapshot),
      );
      patchWorkingPage({ attachments });
    }
    bindTurnRun(turnId, runId);
    attach(turnId, runId);
    return runId;
  } catch (err) {
    if (generation !== chatGeneration) return null;
    patchAgentChat({
      error: userMessage(err),
      // A failed admission is retryable. Preserve a newer draft typed during the request.
      ...(readAgentChat().reply.length === 0
        ? { reply: state.reply, queued: state.queued }
        : {
            queued: [
              ...state.queued,
              ...(typed.length > 0 ? [typed] : []),
              ...readAgentChat().queued,
            ],
          }),
    });
    return null;
  } finally {
    if (generation === chatGeneration) {
      patchAgentChat({ sending: false });
      saveReplyDraft();
    }
  }
}

// ── Response feedback (02-main-screens.md §2.6) ─────────────────────────────
//
// Five writers over one per-turn draft, and one real write at the end of them:
// `agent_feedback_append`, which is a Tauri command and never a network call. The
// draft is local until Send, so a note typed and then dismissed is never stored.

/** Patch one turn's draft, or drop it. Every writer below goes through here. */
function patchFeedback(turnId: string, patch: Partial<FeedbackDraft> | null): void {
  const rest = { ...readAgentChat().feedback };
  if (patch === null) {
    delete rest[turnId];
  } else {
    const current = rest[turnId];
    if (current === undefined) return;
    rest[turnId] = { ...current, ...patch };
  }
  patchAgentChat({ feedback: rest });
}

/**
 * A thumb press: open the composer, switch the verdict, or take the rating back.
 *
 * Pressing the *same* thumb again dismisses, which is what makes the control a real toggle and its
 * `aria-pressed` a truthful reading. Pressing the other switches the verdict and keeps the note,
 * because the note is what the user wrote and they only changed which way it points.
 *
 * A rating that was already sent is not re-openable: the record is on disk, and a second press would
 * offer to edit something this command can only append to. Rating the same response twice is a new
 * line in the file, which is honest, so the press is simply ignored rather than disabled — see the
 * `title` the row draws for it.
 */
export function rateResponse(turnId: string, verdict: "up" | "down"): void {
  const current = readAgentChat().feedback[turnId];
  if (current?.savedPath != null) return;
  if (current === undefined) {
    patchAgentChat({
      feedback: {
        ...readAgentChat().feedback,
        [turnId]: { verdict, reasons: [], note: "", sending: false, savedPath: null, error: null },
      },
    });
    return;
  }
  if (current.verdict === verdict) {
    patchFeedback(turnId, null);
    return;
  }
  patchFeedback(turnId, { verdict, error: null });
}

/** The composer's `x`: the rating goes away with it, thumb and all. */
export function dismissFeedback(turnId: string): void {
  patchFeedback(turnId, null);
}

export function toggleFeedbackReason(turnId: string, reason: string): void {
  const current = readAgentChat().feedback[turnId];
  if (current === undefined) return;
  const has = current.reasons.includes(reason);
  patchFeedback(turnId, {
    reasons: has ? current.reasons.filter((r) => r !== reason) : [...current.reasons, reason],
    error: null,
  });
}

export function setFeedbackNote(turnId: string, note: string): void {
  patchFeedback(turnId, { note, error: null });
}

/**
 * Store the rating — the composer's "Send feedback", and its "Skip".
 *
 * Skip is this with `withDetails: false`: the verdict alone, which is a rating the user did give and
 * would be thrown away by treating Skip as a cancel. `x` is the cancel, and there is one of each.
 *
 * The path comes back from Rust and is kept, because the confirmation line claims the rating was
 * stored and this is what makes that claim checkable. A refusal leaves the composer open with the
 * reason in it rather than collapsing — the one outcome the confirmation must never be able to lie
 * about is a write that did not happen.
 */
export async function sendFeedback(turnId: string, withDetails = true): Promise<void> {
  const state = readAgentChat();
  const generation = chatGeneration;
  const draft = state.feedback[turnId];
  if (draft === undefined || draft.sending || draft.savedPath !== null) return;
  const turn = state.turns.find((t) => t.id === turnId);
  const runId = turn?.runId;
  if (runId === undefined || runId === null) {
    patchFeedback(turnId, { error: "This turn never started a run, so there is nothing to rate." });
    return;
  }
  patchFeedback(turnId, { sending: true, error: null });
  try {
    const savedPath = await agentFeedbackAppend({
      runId,
      model: state.model?.model ?? null,
      verdict: draft.verdict,
      reasons: withDetails ? draft.reasons : [],
      note: withDetails && draft.note.trim().length > 0 ? draft.note.trim() : null,
    });
    if (generation !== chatGeneration) return;
    patchFeedback(turnId, { savedPath, sending: false });
  } catch (err) {
    if (generation !== chatGeneration) return;
    patchFeedback(turnId, {
      sending: false,
      error: err instanceof Error ? err.message : "Could not store the rating.",
    });
  }
}

/**
 * `refresh-cw`: ask again, with the rating as context.
 *
 * A new turn, not a replacement — §2.6 asks for the old answer to stay, and the transcript is a list
 * of turns precisely so that "try again" is an append. It goes through `sendReply`, so the retry is
 * the same `POST /v1/agent/run` as any follow-up and inherits its live-run refusal: a retry while
 * something is still producing would have nowhere to go either.
 *
 * The feedback is carried as a sentence in the prompt rather than a field on the request, because the
 * Gateway's `RunRequest` has no channel for it — `prompt`, `mode`, `model`, `permission`,
 * `contextFiles`. A sentence is the one place the model will actually read it.
 */
export async function retryTurn(turnId: string): Promise<void> {
  const state = readAgentChat();
  if (
    state.sending ||
    state.restoration ||
    replyBlockedReason(state, readWorkingPage().llamaStatus, currentViewerContext().readOnly)
  )
    return;
  const turn = state.turns.find((t) => t.id === turnId);
  if (turn === undefined) return;
  const draft = state.feedback[turnId];
  const notes: string[] = [];
  if (draft !== undefined) {
    notes.push(draft.verdict === "up" ? "kept, but try again" : "not right");
    if (draft.reasons.length > 0) notes.push(draft.reasons.join(", "));
    const note = draft.note.trim();
    if (note.length > 0) notes.push(note);
  }
  const context =
    notes.length === 0
      ? "Try that again, differently."
      : `Try that again, differently. Feedback on the last answer: ${notes.join(" — ")}.`;
  setReply(`${turn.prompt}\n\n${context}`);
  await sendReply();
}
