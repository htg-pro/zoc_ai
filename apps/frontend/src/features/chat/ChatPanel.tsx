/**
 * The chat panel — zoc-agent-chat-rebuild R1.4, R3.8, R8.7, R13.9, R14.8, R16.1, R16.5, R16.6, task 22.8.
 *
 * Feature: zoc-agent-chat-rebuild, task 22.8 (R1.4, R3.8, R8.7, R13.9, R14.8, R16.1).
 *
 * The composition, and the only place the Chat_Surface becomes one thing. Above it: `App.tsx`, which
 * supplies app-wide state. Below it: the header, the transcript, the dock, and the composer, each of
 * which is already assertable on its own. What lives here is what none of them can own.
 *
 * ## Why every input is a prop rather than a `useApp` read
 *
 * This module imports no app store. Task 25.5 rewrites `lib/store.ts` three waves from now, and a panel
 * that read it directly would be rewritten twice — once against the store as it is and once against the
 * store as it becomes. Props also make the read-only path testable without a router, a share token, or a
 * window: Property 58 mounts this component with `readOnly` set and asserts absence.
 *
 * ## The one `useChat` instance
 *
 * Keyed by `sessionId`, so switching Session gives a new chat rather than a mutated one, and configured
 * **without** `resume: true` — resumption is `ZocChatTransport`'s job (11.1), and the transport's own
 * comment explains why the two cannot both own it.
 *
 * The transport is constructed once and reads the next submission through a ref. All five of its
 * submission facts change between turns, so a transport that captured them at construction would send
 * the first turn's mode and model forever.
 *
 * ## Why the composer queues instead of blocking
 *
 * R8.7 keeps the composer usable during a Run. A second submission while one is in flight is held here
 * and sent when the Run settles, and the count goes back to the composer's send control. The composer
 * cannot do this itself: knowing a Run ended means watching the transcript, and a composer that watched
 * the transcript would be this component.
 *
 * ## Read-only omits rather than disables
 *
 * R1.4. Under a read-only viewer the composer, the dock, the cancel control, the restart control, and
 * every session mutation are absent from the tree — not passed and disabled. The banner is what explains
 * the absence.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import type { ChatTransport } from "ai";
import type { Session, ToolKind } from "@zoc-studio/shared-types";

import { ChatMotionProvider } from "@/lib/reduced-motion-provider";
import { RuntimeUnavailableError, resolveRuntimeEndpoint } from "@/lib/runtime-endpoint";
import { secureStore, subscribeSecrets, type SecretStatus } from "@/lib/secure-store";
import { cn } from "@/lib/utils";
import { ZocMark } from "./brand/ZocMark";
import { Composer, type ComposerSubmission } from "./composer/Composer";
import { attachmentFilePart } from "./composer/attachment-model";
import type { MentionCandidate } from "./composer/mention-index";
import type { PermissionMode } from "./composer/mode-consequence";
import type { TranscriptionBackend } from "./composer/voice-input";
import { DegradedSecretsStrip } from "./DegradedSecretsStrip";
import { EmptyState } from "./EmptyState";
import { ErrorRow } from "./ErrorRow";
import { ChatHeader } from "./header/ChatHeader";
import type { ModelPin } from "./header/ChatMenu";
import type { ModelChoice } from "./header/model-catalogue";
import { gateReasonOf, isSubmittable } from "./header/model-catalogue";
import {
  censusOf,
  conversationModeOf,
  markStateOf,
  runSnapshotOf,
  type ChatRunStatus,
} from "./panel-state";
import { PermissionDock } from "./permission/PermissionDock";
import { pendingRequestOf } from "./permission/permission-model";
import { ReadOnlyBanner } from "./ReadOnlyBanner";
import { RunStreamSelector } from "./RunStreamSelector";
import { SessionUsageSummary } from "./SessionUsageSummary";
import type { ReviewSurface } from "./review/review-surface";
import type { ApplySelection } from "./review/hunk-selection";
import { receiptsOfMessages } from "./review/receipt-map";
import { RuntimeUnavailableBanner } from "./RuntimeUnavailableBanner";
import { AppliedRulesSummary, RulesEditor } from "./rules/RulesEditor";
import {
  loadRuleEnableMap,
  persistRuleEnableMap,
  type RuleEnableMap,
} from "./rules/rules-editor-model";
import { useChatSurface } from "./store";
import { Transcript } from "./Transcript";
import { defaultFocusedRunId, runStreamsOf } from "./run-streams";
import { cumulativeUsageOf } from "./session-usage";
import type { ActiveRun, SubmissionContext } from "./wire/zoc-transport";
import { ZocChatTransport } from "./wire/zoc-transport";
import type { ZocUIMessage } from "./wire/ui-message";
import { WorktreeReview } from "./worktree/WorktreeReview";

export interface ChatPanelProps {
  /** The Session on screen. `useChat` is keyed by it, so a change is a new chat. */
  sessionId: string;
  sessionTitle: string;
  /** The Session rows behind the single Session_Store (22.5, R35.1). Metadata only. */
  sessions: readonly Session[];
  workspaceRoot: string | null;
  /** The transcript restored for this Session (22.5's `loadTranscript`), or none. */
  initialMessages?: readonly ZocUIMessage[];

  models: readonly ModelChoice[];
  selectedModel: ModelChoice | null;
  onSelectModel: (model: ModelChoice) => void;
  onAddKey?: (provider: string) => void;

  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;

  /**
   * The Session's background-task model pin, and how to change it — ui-rebuild UR10.4.
   *
   * A prop rather than panel state, unlike `isolation`: the pin outlives the panel and is read by a
   * second surface (Source_Control asks for a commit message with it), so the Session owns it and the
   * panel reports the user's choice upwards. `null` is Automatic — the policy decides, and no pin
   * travels on the wire at all.
   */
  pinnedModel?: ModelPin | null;
  onPinModelChange?: (model: ModelPin | null) => void;

  /** The mention snapshot the composer indexes (R12.2). */
  candidates?: readonly MentionCandidate[];

  onSelectSession: (sessionId: string) => void;
  onNewSession?: () => void;
  onRenameSession?: (sessionId: string, title: string) => void;
  onForkSession?: (sessionId: string) => void;
  onDuplicateSession?: (sessionId: string) => void;
  onArchiveSession?: (sessionId: string) => void;
  onUnarchiveSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;

  /** `POST /v1/sessions/:id/compact` (R34.4). */
  onCompact?: () => void;
  /** Re-runs the supervisor handshake (R3.8). Absent for a read-only viewer. */
  onRestartRuntime?: () => void | Promise<void>;
  /**
   * A runtime failure the host already knows about, from `agent_runtime_status` or the supervisor's
   * status event.
   *
   * The panel detects one itself the first time it resolves the endpoint, but that is the *second*
   * moment it is knowable: Desktop_Core learns the runtime crashed as soon as the child exits, and the
   * panel would keep reading "idle" until the next submission. Supplied here, the banner appears when
   * the shell learns rather than when the panel next asks.
   */
  runtimeUnavailable?: string | null;

  /** The plan-review surface: digests, receipts, and the four handlers (18.2). */
  review?: ReviewSurface;
  /** The authoritative tool kind, from 22.1's `/v1/tools` catalogue. */
  toolKindOf?: (toolName: string) => ToolKind | undefined;

  /** R1.4: a viewer watching someone else's Session gets no mutating control. */
  readOnly?: boolean;
  /** The host being watched, for the banner. */
  viewerHost?: string | null;

  /** Injected in tests, so the panel can be mounted without a runtime. */
  transport?: ChatTransport<ZocUIMessage>;
  /** Injected in tests; production asks Desktop_Core. */
  secretStatus?: SecretStatus | null;
  transcriptionBackend?: TranscriptionBackend | null;
  className?: string;
}

const NO_CANDIDATES: readonly MentionCandidate[] = [];

export function ChatPanel(props: ChatPanelProps) {
  const {
    sessionId,
    sessionTitle,
    sessions,
    workspaceRoot,
    initialMessages,
    models,
    selectedModel,
    onSelectModel,
    onAddKey,
    permissionMode,
    onPermissionModeChange,
    pinnedModel = null,
    onPinModelChange,
    candidates = NO_CANDIDATES,
    onSelectSession,
    onCompact,
    onRestartRuntime,
    runtimeUnavailable,
    review,
    toolKindOf,
    readOnly = false,
    viewerHost,
    transport: providedTransport,
    secretStatus: providedSecretStatus,
    transcriptionBackend = null,
    className,
  } = props;

  const setDraft = useChatSurface((state) => state.setDraft);
  const recordRenderedSeq = useChatSurface((state) => state.recordRenderedSeq);
  const forgetRun = useChatSurface((state) => state.forgetRun);
  const resetForSession = useChatSurface((state) => state.resetForSession);
  const setConversationMode = useChatSurface((state) => state.setConversationMode);

  const [runtimeFailure, setRuntimeFailure] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  /**
   * Isolation — ui-rebuild UR9.1, UR9.3.
   *
   * Two pieces of state, not one. `isolation` is what the *next* submission asks for, and
   * `isolatedRunId` is the Run that actually got a worktree and therefore owes a review: they come
   * apart the moment the user turns the setting off, and it is the second one the review card reads.
   * A Run's worktree outlives its Run, so nothing here clears itself — the card is dismissed by
   * keeping, merging, or abandoning.
   */
  const [isolation, setIsolation] = useState(false);
  const [isolatedRunId, setIsolatedRunId] = useState<string | null>(null);
  const [ruleEnabled, setRuleEnabled] = useState<RuleEnableMap>(() =>
    loadRuleEnableMap(workspaceRoot),
  );

  useEffect(() => {
    setRuleEnabled(loadRuleEnableMap(workspaceRoot));
  }, [workspaceRoot]);

  const updateRuleEnabled = useCallback(
    (next: Record<string, boolean>) => {
      setRuleEnabled(next);
      persistRuleEnableMap(workspaceRoot, next);
    },
    [workspaceRoot],
  );

  // The host's report wins, because it is the earlier of the two: Desktop_Core knows the child exited
  // before the panel next asks for an endpoint.
  const runtimeReason =
    runtimeUnavailable !== undefined && runtimeUnavailable !== null && runtimeUnavailable.length > 0
      ? runtimeUnavailable
      : runtimeFailure;

  // ── The runtime endpoint, and the banner's trigger ──────────────────
  //
  // Resolved per call rather than once, so a restart's new port is picked up (3.3). The failure is
  // recorded here rather than in the transport because the banner is a panel-level surface and the
  // transport's contract is to keep failing honestly, not to render.
  const endpoint = useCallback(async (signal?: AbortSignal) => {
    try {
      const resolved = await resolveRuntimeEndpoint(signal);
      setRuntimeFailure(null);
      return { baseUrl: resolved.baseUrl, token: resolved.token };
    } catch (cause) {
      if (cause instanceof RuntimeUnavailableError) setRuntimeFailure(cause.message);
      throw cause;
    }
  }, []);

  // ── The transport ───────────────────────────────────────────────────
  //
  // One instance for the panel's lifetime. `submission` is read through a ref because the mode, the
  // model, and the mentions all change between turns; `activeRun` is a per-Session record of the
  // newest Run and how far it was rendered, which is what `reconnectToStream` resumes from (R16.3).
  const submissionRef = useRef<SubmissionContext | null>(null);
  const activeRunsRef = useRef(new Map<string, ActiveRun>());

  const transport = useMemo<ChatTransport<ZocUIMessage>>(() => {
    if (providedTransport !== undefined) return providedTransport;
    return new ZocChatTransport({
      endpoint,
      submission: () => {
        const current = submissionRef.current;
        // Unreachable through the composer, which cannot submit without a model (R13.2). Thrown
        // rather than defaulted: a default here would send a Run against a model nobody chose.
        if (current === null) throw new Error("No submission context: pick a model first.");
        return current;
      },
      activeRun: (id) => activeRunsRef.current.get(id) ?? null,
      onRunProgress: (run) => {
        activeRunsRef.current.set(run.sessionId, {
          runId: run.runId,
          streamUrl: run.streamUrl,
          lastRenderedSeq: run.lastRenderedSeq,
        });
        recordRenderedSeq(run.runId, run.lastRenderedSeq);
        // Read from the submission rather than from the setting: this fires again on every seq
        // advance, and by then the user may have turned isolation off. What the Run was submitted
        // with is what decides whether it has a worktree to review (UR9.3).
        if (submissionRef.current?.isolation === true) {
          setIsolatedRunId((current) => (current === run.runId ? current : run.runId));
        }
      },
    });
  }, [providedTransport, endpoint, recordRenderedSeq]);

  const { messages, status, error, sendMessage, clearError } = useChat<ZocUIMessage>({
    id: sessionId,
    transport,
    ...(initialMessages === undefined ? {} : { messages: [...initialMessages] }),
  });

  const runStreams = useMemo(() => runStreamsOf(messages), [messages]);
  const [focusedRunId, setFocusedRunId] = useState<string | null>(null);
  const newestRunId = runStreams.at(-1)?.runId ?? null;
  const previousNewestRunId = useRef<string | null>(null);
  useEffect(() => {
    const stillExists =
      focusedRunId !== null && runStreams.some((stream) => stream.runId === focusedRunId);
    const newRunArrived = newestRunId !== null && newestRunId !== previousNewestRunId.current;
    previousNewestRunId.current = newestRunId;
    if (!stillExists || newRunArrived) {
      setFocusedRunId(defaultFocusedRunId(runStreams));
    }
  }, [runStreams, focusedRunId, newestRunId]);

  const focusedStream =
    runStreams.find((stream) => stream.runId === focusedRunId) ?? runStreams.at(-1) ?? null;
  const focusedMessages = focusedStream?.messages ?? messages;

  /**
   * The request waiting on a decision, read from the transcript rather than from the store.
   *
   * The store's `pendingApprovalId` is *focus* bookkeeping — which request the dock has already moved
   * focus to — and `permission-model.ts` says so in its own docstring. Reading it as "which request is
   * pending" made the panel depend on a child's effect having run, and on nothing having cleared it
   * since: `resetForSession` runs on mount *after* the dock's effect in the same flush, so a panel
   * mounted on a transcript that already holds an undecided request came up with the id cleared and no
   * re-render to restore it. The review card's Apply then had no request to narrow (UR2.5.8) and the run
   * pill said "Running" beside a dock asking a question. Both are the same defect, so both read this.
   *
   * Not memoised, for the dock's reason: `focusedMessages` changes identity on every delta anyway, and
   * the scan is over parts this Session already holds. `Date.now()` on every render is also what keeps
   * an expired request from staying applicable — a memo keyed on the messages would hold one for ever.
   */
  const pendingRequest = pendingRequestOf(focusedMessages, Date.now());
  const pendingApprovalId = pendingRequest?.requestId ?? null;

  // Everything scoped to one Session — the draft, the mentions, the hunk decisions, the focused
  // approval — is dropped on a switch. The store owns the list; this is the one caller that knows a
  // switch happened.
  //
  // The Conversation_Mode is the one thing that is *restored* rather than dropped (R32.16). It is set
  // here rather than left to the store's initial value because the reset and the restore are one
  // transition: a switch that cleared the mode and then set it would render the incoming Session in
  // `agent` for a frame, and the mode is a claim about what the agent may do.
  const restoredMode = useMemo(() => conversationModeOf(initialMessages ?? []), [initialMessages]);

  useEffect(() => {
    resetForSession();
    setConversationMode(restoredMode);
  }, [sessionId, resetForSession, setConversationMode, restoredMode]);

  // ── Derived state ───────────────────────────────────────────────────

  const run = useMemo(
    () =>
      runSnapshotOf({
        messages: focusedMessages,
        status:
          focusedStream === null || focusedStream.runId === newestRunId
            ? (status as ChatRunStatus)
            : "ready",
        awaitingApproval: pendingApprovalId !== null,
      }),
    [focusedMessages, focusedStream, newestRunId, status, pendingApprovalId],
  );

  const census = useMemo(() => censusOf(messages), [messages]);
  const sessionUsage = useMemo(() => cumulativeUsageOf(messages), [messages]);
  const transcriptReceipts = useMemo(() => receiptsOfMessages(messages), [messages]);

  // The pill's clock. Ticked here because the pill is a presentational component and a `setInterval`
  // inside it would run for every mounted pill in a story or a test.
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!run.active) return;
    const timer = globalThis.setInterval(() => {
      setTick(Date.now());
    }, 1_000);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [run.active]);
  const elapsedMs = run.startedAt === null ? 0 : Math.max(0, tick - run.startedAt);

  // ── The degraded-secrets strip (R14.8) ──────────────────────────────
  //
  // Asked once and then re-asked on every secrets change, because entering a key is what most often
  // reveals the backend is degraded — the probe runs at boot, but the strip is read at the moment it
  // matters.
  const [secretStatus, setSecretStatus] = useState<SecretStatus | null>(
    providedSecretStatus ?? null,
  );
  useEffect(() => {
    if (providedSecretStatus !== undefined) return;
    let live = true;
    const read = () => {
      void secureStore.status().then((next) => {
        if (live) setSecretStatus(next);
      });
    };
    read();
    const unsubscribe = subscribeSecrets(read);
    return () => {
      live = false;
      unsubscribe();
    };
  }, [providedSecretStatus]);

  // ── Submission, and the queue behind an in-flight Run (R8.7) ─────────

  const dispatch = useCallback(
    (submission: ComposerSubmission, model: ModelChoice) => {
      // Set from the submission rather than read from the store at send time: the mode a Run was
      // submitted in is immutable (R7.11), and the store's value can change while the request is in
      // flight if the user moves the control.
      submissionRef.current = {
        mode: submission.mode,
        permissionMode,
        modelRef: { provider: model.provider, modelId: model.modelId },
        mentions: submission.mentions.map((mention) => ({
          kind: mention.kind,
          ref: mention.ref,
          ...(mention.label === undefined ? {} : { label: mention.label }),
        })),
        ...((submission.attachments?.length ?? 0) === 0
          ? {}
          : {
              attachments: submission.attachments?.map((attachment) => ({
                kind: attachment.kind,
                name: attachment.name,
                mediaType: attachment.mediaType,
                size: attachment.size,
                estimatedTokens: attachment.estimatedTokens,
                dataUrl: attachment.url,
                ...(attachment.text === undefined ? {} : { text: attachment.text }),
              })),
            }),
        ...(Object.keys(ruleEnabled).length === 0 ? {} : { rulesSelection: ruleEnabled }),
        ...(isolation ? { isolation: true } : {}),
        // The Session's correction of the routing policy, fixed at submission time like the rest of
        // this record (UR10.4). Only `summarisation`: it is the one auxiliary class a Run performs,
        // and the reasoning model is `modelRef` above.
        ...(pinnedModel === null ? {} : { pins: { summarisation: pinnedModel } }),
      };
      clearError();
      void sendMessage({
        text: submission.text,
        files: (submission.attachments ?? []).map(attachmentFilePart),
      });
    },
    [permissionMode, ruleEnabled, isolation, pinnedModel, clearError, sendMessage],
  );

  const [queue, setQueue] = useState<readonly ComposerSubmission[]>([]);

  /**
   * Why a Run cannot start with the selected model, or `null` (R13.2, R13.3).
   *
   * The gate is `hasKey` and nothing else — `model-catalogue.ts` says why — and it is checked here rather
   * than only in the composer because the send control is not the only way in: Enter in the textarea calls
   * the same submission handler, and the queue drains on its own once a Run settles. A keyless model has to
   * stop all three, and a reason no code path can reach is not a gate.
   */
  const modelGateReason = selectedModel === null ? null : gateReasonOf(selectedModel);
  const canSubmit = selectedModel !== null && isSubmittable(selectedModel);

  const handleSubmit = useCallback(
    (submission: ComposerSubmission) => {
      if (selectedModel === null || !isSubmittable(selectedModel)) return;
      if (run.active) {
        setQueue((current) => [...current, submission]);
        return;
      }
      dispatch(submission, selectedModel);
    },
    [selectedModel, run.active, dispatch],
  );

  useEffect(() => {
    // Held rather than dropped: a submission queued before the model changed waits for the key, and the
    // draft the user typed is still in the queue when one arrives.
    if (run.active || queue.length === 0 || !canSubmit || selectedModel === null) return;
    const [next, ...rest] = queue;
    if (next === undefined) return;
    setQueue(rest);
    dispatch(next, selectedModel);
  }, [run.active, queue, canSubmit, selectedModel, dispatch]);

  // ── Out-of-band Run controls ────────────────────────────────────────
  //
  // Duck-typed rather than narrowed to `ZocChatTransport`, so a fake injected by a test can implement
  // only what it exercises. Both calls are the transport's (11.1): cancel is a POST and never `stop()`,
  // and a decision is a POST whose failure the dock renders.
  const runControls = transport as {
    cancel?: (runId: string) => Promise<void>;
    decideApproval?: (
      runId: string,
      request: {
        requestId: string;
        decision: "approve" | "reject";
        scope?: "call" | "run" | "workspace";
        selection?: { hunkIds: readonly string[]; acceptedFiles: readonly string[] };
      },
    ) => Promise<void>;
  };

  const handleCancel = useCallback(() => {
    if (run.runId === null) return;
    void runControls.cancel?.(run.runId);
  }, [run.runId, runControls]);

  const handleDecide = useCallback(
    async (decision: {
      requestId: string;
      decision: "approve" | "reject";
      scope: "call" | "run" | "workspace";
      selection?: { hunkIds: readonly string[]; acceptedFiles: readonly string[] };
    }) => {
      if (run.runId === null) return;
      await runControls.decideApproval?.(run.runId, decision);
    },
    [run.runId, runControls],
  );

  /**
   * The review card's Apply — ui-rebuild UR2.5.8.
   *
   * Apply **is** the pending write's approval, narrowed to the ticked hunks. That identity is the
   * design rather than a shortcut: `workspace_apply_hunks` is the single gated mutation path, so a
   * second route from the renderer to the filesystem would be a write the permission gate never saw.
   * The dock's plain Approve sends no selection and applies the whole call; this sends one.
   *
   * It lives here rather than in the host because only the panel knows both halves — the transport,
   * and which request is pending. `pendingApprovalId` is the dock's own state (19.1), which is what
   * makes the two controls agree about what is being decided.
   */
  const handleApply = useCallback(
    (selection: ApplySelection) => {
      if (pendingApprovalId === null) return;
      void handleDecide({
        requestId: pendingApprovalId,
        decision: "approve",
        scope: "call",
        selection: { hunkIds: selection.hunkIds, acceptedFiles: selection.acceptedFiles },
      });
    },
    [pendingApprovalId, handleDecide],
  );

  /**
   * R16.5's affordance: keep the partial transcript and carry on from it.
   *
   * Two things, and neither is a retry. The Run is forgotten, so the transport's `activeRun` no longer
   * names a stream to re-attach to — without that, the next reconnect would burn its five attempts on a
   * stream that is already gone. And the hook's error is cleared, so the composer is the next thing the
   * user interacts with rather than a failure they have to dismiss first. The rows stay exactly as they
   * arrived, which is what "what we have" means.
   */
  const handleContinue = useCallback(() => {
    if (run.runId !== null) {
      activeRunsRef.current.delete(sessionId);
      forgetRun(run.runId);
    }
    clearError();
  }, [run.runId, sessionId, forgetRun, clearError]);

  const handleRestart = useCallback(() => {
    if (onRestartRuntime === undefined) return;
    setRestarting(true);
    void Promise.resolve(onRestartRuntime()).finally(() => {
      setRestarting(false);
      setRuntimeFailure(null);
    });
  }, [onRestartRuntime]);

  // ── The Session list, which is one list rendered from three places (R35.2) ──
  //
  // A read-only viewer can switch what it is looking at and can mutate nothing, so the mutation
  // handlers are omitted rather than passed and ignored — `SessionRow` renders a control per handler
  // it receives, which is what makes omission the whole of R1.4 here.
  const sessionList = useMemo(
    () => ({
      sessions,
      activeSessionId: sessionId,
      workspaceRoot,
      onSelect: onSelectSession,
      ...(readOnly
        ? {}
        : {
            ...(props.onRenameSession === undefined ? {} : { onRename: props.onRenameSession }),
            ...(props.onForkSession === undefined ? {} : { onFork: props.onForkSession }),
            ...(props.onDuplicateSession === undefined
              ? {}
              : { onDuplicate: props.onDuplicateSession }),
            ...(props.onArchiveSession === undefined ? {} : { onArchive: props.onArchiveSession }),
            ...(props.onUnarchiveSession === undefined
              ? {}
              : { onUnarchive: props.onUnarchiveSession }),
            ...(props.onDeleteSession === undefined ? {} : { onDelete: props.onDeleteSession }),
          }),
    }),
    [
      sessions,
      sessionId,
      workspaceRoot,
      onSelectSession,
      readOnly,
      props.onRenameSession,
      props.onForkSession,
      props.onDuplicateSession,
      props.onArchiveSession,
      props.onUnarchiveSession,
      props.onDeleteSession,
    ],
  );

  const model = selectedModel;

  // ── The review surface a viewer gets (R1.4) ─────────────────────────
  //
  // The digests and the receipt survive — they are what the plan card *reads* — and the four handlers
  // do not. `readOnly` travels with them because two of the card's controls are not handler-gated: a
  // hunk decision writes to the chat-local store, and apply renders disabled-with-a-reason, which is
  // informative for a host and an invitation to nothing for a viewer. Passed even when the host
  // supplied no `review` at all, so a plan in a viewer's transcript is inert either way.
  const reviewSurface = useMemo<ReviewSurface | undefined>(() => {
    const receiptOf =
      review?.receiptOf ?? ((planId: string) => transcriptReceipts.get(planId) ?? null);
    if (readOnly) {
      if (review === undefined) return { readOnly: true, receiptOf };
      return {
        readOnly: true,
        receiptOf,
        ...(review.onDisk === undefined ? {} : { onDisk: review.onDisk }),
        ...(review.onExportProvenance === undefined
          ? {}
          : { onExportProvenance: review.onExportProvenance }),
        // Copy is mutation-adjacent (it writes this device's clipboard), so a remote viewer keeps
        // the readable lineage and report export but gets no local clipboard action.
      };
    }
    // Apply is the panel's, not the host's: only this component holds the transport and the pending
    // request id. Offered only while there *is* a pending approval — with nothing to narrow, an
    // enabled Apply would be a control that cannot work (UR2.5.8).
    return {
      ...review,
      receiptOf,
      ...(pendingApprovalId === null ? {} : { onApply: handleApply }),
    };
  }, [review, readOnly, pendingApprovalId, handleApply, transcriptReceipts]);

  const modelReference = useMemo(
    () =>
      model === null
        ? { provider: "", modelId: "", contextLimit: 0 }
        : {
            provider: model.provider,
            modelId: model.modelId,
            contextLimit: model.contextLimit,
            supportsImages: model.vision === true,
          },
    [model],
  );

  const appliedRules = useMemo(() => {
    for (const message of focusedMessages) {
      if (message.role !== "assistant" || message.metadata === undefined) continue;
      if (message.metadata.rulesSources.length > 0) return message.metadata.rulesSources;
    }
    return [] as readonly string[];
  }, [focusedMessages]);

  return (
    <ChatMotionProvider>
      <div
        data-zoc-chat-panel=""
        data-zoc-read-only={String(readOnly)}
        className={cn("flex min-h-0 flex-1 flex-col", className)}
        style={{ backgroundColor: "var(--zoc-bg)" }}
      >
        <ChatHeader
          brand={<ZocMark size={24} state={markStateOf(run.state)} />}
          sessionTitle={sessionTitle}
          sessionList={sessionList}
          models={models}
          selectedModel={model}
          onSelectModel={onSelectModel}
          permissionMode={permissionMode}
          onPermissionModeChange={onPermissionModeChange}
          runState={run.state}
          runElapsedMs={elapsedMs}
          tokensPerSecond={run.tokensPerSecond}
          {...(readOnly
            ? {}
            : {
                ...(props.onNewSession === undefined ? {} : { onNewSession: props.onNewSession }),
                ...(onAddKey === undefined ? {} : { onAddKey }),
                ...(onCompact === undefined ? {} : { onCompact }),
                ...(onRestartRuntime === undefined ? {} : { onRestartRuntime: handleRestart }),
                onOpenRules: () => setRulesOpen(true),
                isolation,
                onIsolationChange: setIsolation,
                ...(onPinModelChange === undefined ? {} : { pinnedModel, onPinModelChange }),
                ...(run.active ? { onCancelRun: handleCancel } : {}),
              })}
        />

        {/*
          Banners, outermost first: who you are, then how keys are stored, then whether the runtime is
          up. All three sit above a transcript that keeps rendering — none of them is a reason to hide
          content that is already on disk (R3.8).
        */}
        {readOnly ? (
          <ReadOnlyBanner {...(viewerHost === undefined ? {} : { host: viewerHost })} />
        ) : null}
        <DegradedSecretsStrip status={secretStatus} />
        {runtimeReason === null ? null : (
          <RuntimeUnavailableBanner
            reason={runtimeReason}
            restarting={restarting}
            {...(readOnly || onRestartRuntime === undefined ? {} : { onRestart: handleRestart })}
          />
        )}

        <RunStreamSelector
          streams={runStreams}
          focusedRunId={focusedStream?.runId ?? null}
          onFocus={setFocusedRunId}
        />
        <SessionUsageSummary usage={sessionUsage} />
        <AppliedRulesSummary sources={appliedRules} />

        {/*
          The home surface centres the composer with the greeting rather than pinning it to the
          bottom of an empty window (ui-rebuild UR13.5, canvas ch-01: "composer centred, not
          pinned"). `display: contents` for the transcript case is what makes that one wrapper
          instead of two layouts: the children participate in this column exactly as they did
          before, so a streaming Run's geometry — the virtualiser's scroll container, the dock above
          the composer — is byte-for-byte unchanged.
        */}
        <div
          data-zoc-chat-body={messages.length === 0 ? "home" : "transcript"}
          className={
            messages.length === 0 ? "flex min-h-0 flex-1 flex-col overflow-y-auto" : "contents"
          }
        >
          {/*
            `m-auto` rather than `justify-center` on the scroll parent: a centred flex line whose
            content is taller than the container puts the overflow above the scroll origin, where it
            cannot be reached. Auto margins collapse to zero instead, so a short window scrolls to
            the greeting rather than hiding it.
          */}
          <div
            className={
              messages.length === 0 ? "m-auto flex w-full shrink-0 flex-col gap-2" : "contents"
            }
          >
            {messages.length === 0 ? (
              <EmptyState
                className="flex-none"
                workspaceRoot={workspaceRoot}
                model={model}
                onPick={setDraft}
                {...(readOnly || onAddKey === undefined ? {} : { onAddKey })}
              />
            ) : (
              <Transcript
                messages={focusedMessages}
                streaming={run.active}
                // The same value the pill draws, so the announcement and the visible state can never
                // disagree about what the Run is doing (R21.2).
                runState={run.state}
                {...(error === undefined ? {} : { runFailureDetail: error.message })}
                {...(toolKindOf === undefined ? {} : { toolKindOf })}
                {...(reviewSurface === undefined ? {} : { review: reviewSurface })}
                {...(readOnly ? {} : { onErrorContinue: handleContinue })}
              />
            )}

            {/*
            A transport rejection, which is the one failure that is not a part: `sendMessages` throws
            for a Run that was never opened, so there is no transcript to append to and R7.5's card
            renders off the hook's error instead. Outside the scroll container for the same reason the
            dock is — the answer to "did my send land" must not scroll away.
          */}
            {error === undefined ? null : (
              <div className="shrink-0 px-4 pb-2">
                <ErrorRow error={error} fallbackCode="runtime_unavailable" />
              </div>
            )}

            {readOnly || isolatedRunId === null || run.active ? null : (
              /*
                UR9.3: the diff is reviewed *before* anything merges back, so the card appears when
                the isolated Run settles and not while it is still writing. Outside the scroll
                container, for the dock's reason — a decision about the user's checkout must not
                scroll away.
              */
              <WorktreeReview
                runId={isolatedRunId}
                onKeep={() => {
                  setIsolatedRunId(null);
                }}
                onResolved={() => {
                  setIsolatedRunId(null);
                }}
              />
            )}

            {readOnly ? null : (
              <PermissionDock messages={focusedMessages} onDecide={handleDecide} />
            )}

            {readOnly ? null : (
              <Composer
                key={sessionId}
                streaming={run.active}
                candidates={candidates}
                model={modelReference}
                census={census}
                permissionMode={permissionMode}
                workspaceRoot={workspaceRoot}
                onSubmit={handleSubmit}
                queued={queue.length}
                disabled={model === null}
                sendBlockedReason={modelGateReason}
                // Not a control the composer draws — the pair the global shortcuts act on (R20.3,
                // R20.4, task 24.2). `onCancelRun` is passed unconditionally, unlike the header's: the
                // header renders a Stop button and omitting the handler is how the button disappears,
                // while here `runState` is what decides whether `mod+.` does anything.
                onCancelRun={handleCancel}
                runState={run.state}
                transcriptionBackend={transcriptionBackend}
                {...(onCompact === undefined ? {} : { onCompact })}
              />
            )}
          </div>
        </div>
        {readOnly ? null : (
          <RulesEditor
            open={rulesOpen}
            onOpenChange={setRulesOpen}
            sessionId={sessionId}
            workspaceRoot={workspaceRoot}
            enabled={ruleEnabled}
            onEnabledChange={updateRuleEnabled}
          />
        )}
      </div>
    </ChatMotionProvider>
  );
}
