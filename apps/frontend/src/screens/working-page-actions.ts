/**
 * Every real read and write behind the Working Page — 02-main-screens.md §2.2.
 *
 * `WorkingPage.tsx` renders and calls these; nothing here imports the component. Four Tauri commands,
 * two localStorage registries and two HTTP routes, and no other source of truth:
 *
 * | Action | Producer |
 * |---|---|
 * | `loadWorkingPage` | `desktop_config_get`, `llamacpp://status`, the model registries, `getTrustConfig()` |
 * | `chooseWorkspace` | the Tauri dialog plugin + `set_workspace_root` |
 * | `attachFiles` | the Tauri dialog plugin |
 * | `setApprovals` | `setRunMode()` → the same per-workspace `PermissionConfig` sent as `permission` |
 * | `submitWorkingPage` | `POST /v1/sessions` then `POST /v1/agent/run` |
 *
 * ## Submitting really does two calls, in that order
 *
 * §2.2's line is "submitting creates a session in the store and routes to Agent Chat". The session is
 * a Workspace Services resource. It needs a workspace root so its transcript and drafts have a
 * recoverable owner; submission explains the missing workspace before admitting any run.
 *
 * The session and unsent draft must be durable before admission. A failed write leaves the draft
 * available for retry and prevents a run whose conversation could not be recovered.
 *
 * ## What is deliberately not here
 *
 * No `apiKey`. The renderer holds no credential (task 26.3): the service resolves its own, and a key
 * on the wire would be a regression, not a feature.
 */

import {
  GatewayRequestError,
  type AgentRunRequest,
  type ContextFileRef,
} from "@/lib/gateway-client";
import { postAgentRun } from "@/lib/canonical-run-client";
import { RuntimeRequestError } from "@/features/chat/wire/zoc-transport";
import { RuntimeUnavailableError } from "@/lib/runtime-endpoint";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_REPEAT_PENALTY,
  DEFAULT_TEMPERATURE,
  DEFAULT_TOP_K,
  DEFAULT_TOP_P,
  getLocalModelsSnapshot,
  hydrateLocalModels,
  subscribeLocalModels,
  type LocalModel,
} from "@/lib/local-models";
import { markSubmit } from "@/features/chat/first-part-latency";
import { saveWorkingDraft, workingDraftTitle } from "@/features/chat/working-session-draft";
import { flushSessionDraft } from "@/features/chat/session-drafts";
import { selectedModelAvailability } from "@/lib/model-availability";
import { basename } from "@/lib/paths";
import type { RunMode } from "@/lib/permissions-engine";
import {
  getProvidersSnapshot,
  LOCAL_PROVIDER_ID,
  subscribeProviders,
  type ProviderConfig,
} from "@/lib/providers";
import { flushSettings, getSetting, NEW_SESSION_WORKTREE_KEY, reloadWorkspaceScope } from "@/lib/settings";
import { currentViewerContext } from "@/lib/viewer-context";
import { notify } from "@/lib/notify";
import { stopAgentChat } from "@/screens/agent-chat-actions";
import { isLive, readAgentChat, resetAgentChat } from "@/screens/agent-chat-store";
import { resetReview } from "@/screens/review-store";
import {
  desktopConfigGet,
  FIXED_BROWSER_WORKSPACE,
  gitLog,
  isTauri,
  llamacppStatus,
  onLlamaCppStatus,
  pickDirectory,
  pickWorkspaceFiles,
  setWorkspaceRoot,
  type LlamaCppStatus,
} from "@/lib/tauri-bridge";
import { getTrustConfig, setRunMode, setTrustWorkspace } from "@/lib/trust";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import {
  effortField,
  mentionToken,
  patchWorkingPage,
  readWorkingPage,
  runGate,
  withMention,
  type Attachment,
  type ModelChoice,
  type WorkingPageData,
} from "@/screens/working-page-store";

/** The service copy for a dead sidecar, matching what every other surface says. */
const UNREACHABLE =
  "Can't reach the agent service, so nothing was sent. Check that the Zoc AI agent is running and try again.";

function userMessage(err: unknown): string {
  // A `GatewayRequestError`'s message is already written for a person — it is the
  // Gateway's own `detail.message`. A raw `TypeError: Failed to fetch` is not.
  if (
    err instanceof GatewayRequestError ||
    err instanceof RuntimeRequestError ||
    err instanceof RuntimeUnavailableError
  )
    return err.message;
  if (err instanceof Error && !(err instanceof TypeError)) return err.message;
  return UNREACHABLE;
}

let submissionGeneration = 0;
/** Explicit New starts a fresh durable draft; a late admission cannot replace it. */
export function startNewWorkingSession(): void {
  submissionGeneration += 1;
  patchWorkingPage({
    prompt: "",
    attachments: [],
    startedRunId: null,
    startedSessionId: null,
    startedSessionWorkspaceRoot: null,
    draftEpoch: (readWorkingPage().draftEpoch ?? 0) + 1,
    submitting: false,
    error: null,
    draftSaveError: null,
    isolate: readWorkingPage().isolationUnavailable == null && getSetting(NEW_SESSION_WORKTREE_KEY) !== false,
  });
}

/** The model chip's menu: every registered local GGUF, then every provider model. */
export function toModelChoices(
  local: readonly LocalModel[],
  providers: readonly ProviderConfig[],
): ModelChoice[] {
  const choices: ModelChoice[] = local.map((model) => ({
    provider: LOCAL_PROVIDER_ID,
    model: model.id,
    label: model.name,
    // A local model's endpoint is whatever port the supervisor actually gave it,
    // which only the live status knows — never the model record's requested port.
    baseUrl: null,
  }));
  for (const provider of providers) {
    if (provider.id === LOCAL_PROVIDER_ID) continue;
    for (const model of provider.models) {
      choices.push({
        provider: provider.id,
        model: model.id,
        label: model.name,
        baseUrl: provider.baseUrl,
      });
    }
  }
  return choices;
}

/**
 * Which entry to preselect.
 *
 * The resident model, when the pool has one and it is in the list — that is exactly what the export
 * draws (a chip reading the loaded model) and the only selection that can pass the gate without the
 * user first loading something. Otherwise nothing is selected, and the gate says "Select a model to
 * run." rather than pointing the send button at a model that is not there.
 */
export function pickInitialModel(
  choices: readonly ModelChoice[],
  status: LlamaCppStatus | null,
  current: ModelChoice | null,
): ModelChoice | null {
  const existing =
    current === null
      ? null
      : choices.find(
          (choice) => choice.provider === current.provider && choice.model === current.model,
        );
  if (existing) return existing;
  const resident = status?.loaded_model_id ?? status?.loaded_model_path ?? null;
  if (resident === null) return null;
  return choices.find((c) => c.provider === LOCAL_PROVIDER_ID && c.model === resident) ?? null;
}

/**
 * The pool's status channel, subscribed once.
 *
 * The model chip's readiness is a live fact: a user who loads a model in Settings and comes back must
 * see the send button unlock, and a single read on mount cannot do that. Subscribed rather than
 * polled, for the reason `shell/runtime.ts` gives — the pool publishes every load, unload and
 * failure. `watching` is set synchronously so two concurrent loads cannot open two listeners.
 */
let watching = false;

async function watchLlamaStatus(): Promise<void> {
  if (watching) return;
  watching = true;
  try {
    const off = await onLlamaCppStatus((status) => {
      patchWorkingPage({ llamaStatus: status });
      refreshModelChoices();
    });
    // Kept for the lifetime of the window: there is one Working Page, the store it
    // writes to is a singleton, and dropping the listener on unmount would mean the
    // chip is stale again on the next visit. `off` exists to satisfy the seam below.
    disposeLlamaStatus = off;
  } catch {
    // Not in Tauri. One read already happened; the chip keeps what it has.
    watching = false;
  }
}

let disposeLlamaStatus: (() => void) | null = null;
let disposeModelCatalogue: (() => void) | null = null;

function refreshModelChoices(): void {
  const page = readWorkingPage();
  const models = toModelChoices(getLocalModelsSnapshot(), getProvidersSnapshot());
  patchWorkingPage({ models, model: pickInitialModel(models, page.llamaStatus, page.model) });
}

function watchModelCatalogue(): void {
  if (disposeModelCatalogue !== null) return;
  const stopLocal = subscribeLocalModels(refreshModelChoices);
  const stopProviders = subscribeProviders(refreshModelChoices);
  disposeModelCatalogue = () => {
    stopLocal();
    stopProviders();
  };
}

/** Test seam: drop the pool listener so a suite does not leak one per case. */
export function stopWatchingLlamaStatus(): void {
  disposeLlamaStatus?.();
  disposeLlamaStatus = null;
  watching = false;
  disposeModelCatalogue?.();
  disposeModelCatalogue = null;
}

/**
 * Fill the page from every producer it has, once per mount.
 *
 * The workspace root is read first because the trust policy is stored per workspace — reading
 * approvals before binding the root would show the previous folder's policy. Everything after that
 * is independent, so it runs concurrently.
 */
export async function loadWorkingPage(): Promise<void> {
  // Never rejects: `App` kicks this with `void` on mount, so a throw here would be an
  // unhandled rejection rather than a visible failure. Every field it fills has a
  // legible unfilled state — no workspace, no models, no selection.
  try {
    await readProducers();
  } catch {
    // The page stays at whatever it had, which is the empty composer.
  }
}

async function readProducers(): Promise<void> {
  const config = await desktopConfigGet();
  const workspaceRoot = config.workspace_root;
  setTrustWorkspace(workspaceRoot);

  const [local, status, isolationUnavailable] = await Promise.all([
    hydrateLocalModels().catch(() => getLocalModelsSnapshot()),
    llamacppStatus().catch(() => null),
    worktreeAvailability(workspaceRoot),
  ]);

  const models = toModelChoices(local, getProvidersSnapshot());
  patchWorkingPage({
    workspaceRoot,
    models,
    llamaStatus: status,
    model: pickInitialModel(models, status, readWorkingPage().model),
    approvals: getTrustConfig(workspaceRoot).runMode,
    isolationUnavailable,
    isolate: isolationUnavailable === null && getSetting(NEW_SESSION_WORKTREE_KEY) !== false,
  });
  watchModelCatalogue();
  void watchLlamaStatus();
}

async function worktreeAvailability(root: string | null): Promise<string | null> {
  if (!root) return "Open a Git workspace to create a worktree.";
  if (!isTauri()) return "Git worktrees require the desktop app.";
  const commits = await gitLog(1).catch(() => []);
  return commits.length > 0 ? null : "A Git repository with a commit is required for worktrees.";
}

/**
 * The workspace chip's chevron: the native folder picker.
 *
 * §2.2 draws a chevron that implies a menu, and there is no recent-workspaces producer anywhere in
 * this system — `lib/recents.ts` records files and commands only. A picker is the honest thing behind
 * that affordance; a menu would need a list nobody keeps.
 */
export async function chooseWorkspace(): Promise<void> {
  if (currentViewerContext().readOnly || !isTauri()) {
    notify.info(currentViewerContext().readOnly ? "This shared session is read-only." : FIXED_BROWSER_WORKSPACE);
    return;
  }
  if (isLive(readAgentChat()) || readWorkingPage().submitting) {
    patchWorkingPage({ error: "Finish or stop the current run before switching workspaces." });
    return;
  }
  const current = readWorkingPage().workspaceRoot;
  const picked = await pickDirectory(current);
  if (picked === null || picked === current) return;
  if (
    isLive(readAgentChat()) ||
    readWorkingPage().submitting ||
    readWorkingPage().workspaceRoot !== current
  ) {
    patchWorkingPage({
      error: "The active session changed while choosing a workspace. Try again after it settles.",
    });
    return;
  }
  try {
    // A pending workspace write must finish while Desktop_Core still points at its old root.
    await flushSettings();
    if (!(await setWorkspaceRoot(picked))) {
      patchWorkingPage({
        error: "Could not open that workspace folder. The previous workspace is still open.",
      });
      return;
    }
  } catch (cause) {
    patchWorkingPage({
      error: `Could not switch workspaces: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
    return;
  }
  setTrustWorkspace(picked);
  submissionGeneration += 1;
  stopAgentChat();
  resetAgentChat();
  resetReview();
  patchWorkingPage({
    workspaceRoot: picked,
    // The new folder's own policy, which may be stricter than the old one's.
    approvals: getTrustConfig(picked).runMode,
    attachments: [],
    isolationUnavailable: "Checking worktree availability…",
    isolate: false,
    startedRunId: null,
    startedSessionId: null,
    startedSessionWorkspaceRoot: null,
    error: null,
  });
  try {
    await reloadWorkspaceScope(true);
  } catch (cause) {
    patchWorkingPage({
      error: `Workspace opened, but its settings could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
  const isolationUnavailable = await worktreeAvailability(picked);
  if (readWorkingPage().workspaceRoot === picked) {
    patchWorkingPage({ isolationUnavailable, isolate: isolationUnavailable === null && getSetting(NEW_SESSION_WORKTREE_KEY) !== false });
  }
}

/**
 * The composer's `+`: attach files, and mention them.
 *
 * Both halves are required, and this is the only place that knows it. `expand_prompt_file_mentions`
 * returns the prompt untouched when it contains no `@`, and keys `context_files` by the visible
 * token, so a chip without a matching mention is a picker that sends nothing. The mention is appended
 * to the draft as the file is attached.
 */
export async function attachFiles(paths?: readonly string[]): Promise<void> {
  const state = readWorkingPage();
  const picked = paths ?? await pickWorkspaceFiles(state.workspaceRoot);
  const current = readWorkingPage();
  if (current.workspaceRoot !== state.workspaceRoot || current.draftEpoch !== state.draftEpoch)
    return;
  if (picked.length === 0) return;

  const attachments: Attachment[] = [...current.attachments];
  let prompt = current.prompt;
  for (const path of picked) {
    if (attachments.some((a) => a.path === path)) continue;
    const name = path.split(/[\\/]/).pop() ?? path;
    const token = mentionToken(name, attachments);
    attachments.push({ token, path, name });
    prompt = withMention(prompt, token);
  }
  patchWorkingPage({ attachments, prompt, error: null });
  void saveWorkingDraft().catch(() => undefined);
}

/** Detach: the chip's ✕. The mention text is the user's to keep or delete. */
export function removeAttachment(token: string): void {
  patchWorkingPage({
    attachments: readWorkingPage().attachments.filter((a) => a.token !== token),
  });
  void saveWorkingDraft().catch(() => undefined);
}

/**
 * A mention picked from the composer's popover, registered as a context file.
 *
 * The text half is the composer's — `applyMention` has already written `@token` into the draft. This is
 * the other half, and without it the mention is prose: `expand_prompt_file_mentions` keys
 * `context_files` by the visible token, so a token with no attachment behind it reaches the model as
 * five characters of path rather than as the file.
 *
 * The token is the popover's `ref`, which is the workspace-relative path — unique by construction, so
 * unlike the picker's basenames there is nothing to de-duplicate.
 */
export function attachMentioned(path: string, token: string): void {
  const state = readWorkingPage();
  if (state.attachments.some((a) => a.token === token)) return;
  patchWorkingPage({
    attachments: [...state.attachments, { token, path, name: basename(path) }],
    error: null,
  });
}

/** The approvals menu writes the real persisted policy, not a local copy. */
export function setApprovals(runMode: RunMode): void {
  setRunMode(runMode);
  patchWorkingPage({ approvals: getTrustConfig().runMode });
}

/** The session's title: the draft's first line, which is what the sidebar will show. */
/**
 * The sampling a local model was configured with in Settings → Models.
 *
 * §2.2 draws no sampling controls, which is not the same as "send defaults": the user set these on
 * the model record, and dropping them here would make the same model answer differently depending on
 * which screen started the run. Cloud models carry none, so the request omits the fields and the
 * provider's own defaults stand.
 */
function samplingFor(choice: ModelChoice): Record<string, number> {
  if (choice.provider !== LOCAL_PROVIDER_ID) return {};
  const model = getLocalModelsSnapshot().find((m) => m.id === choice.model);
  if (!model) return {};
  return {
    temperature: model.temperature ?? DEFAULT_TEMPERATURE,
    topP: model.top_p ?? DEFAULT_TOP_P,
    topK: model.top_k ?? DEFAULT_TOP_K,
    repeatPenalty: model.repeat_penalty ?? DEFAULT_REPEAT_PENALTY,
    maxTokens: model.max_tokens ?? DEFAULT_MAX_TOKENS,
  };
}

/**
 * The run request for one prompt, from the composer's settings.
 *
 * Extracted because §2.3's reply dock starts a **second run** — there is no steering endpoint, so a
 * follow-up turn is another `POST /v1/agent/run` — and a second copy of this would be a second place
 * to get the local base URL, the sampling, or the `reasoningEffort` omission wrong. The caller passes
 * the state it wants applied, which is how Agent Chat sends its own mode chip's value.
 */
export function runRequestFor(state: WorkingPageData, prompt: string): AgentRunRequest | null {
  const model = state.model;
  if (model === null) return null;

  // The supervisor's reported endpoint for a local model, and nothing else: UR10.1
  // allocates a port per resident model, so the record's own port is a request the
  // supervisor may not have honoured. The gate already proved this is `ready`.
  const availability = selectedModelAvailability(model, state.llamaStatus);
  const baseUrl =
    model.provider === LOCAL_PROVIDER_ID
      ? availability?.kind === "ready"
        ? availability.baseUrl
        : null
      : model.baseUrl;

  const root = (state.workspaceRoot ?? "").trim();
  const contextFiles: ContextFileRef[] = state.attachments.flatMap(({ token, path, snapshot }) =>
    snapshot === undefined ? [{ token, path }] : [],
  );
  const workspaceContext = state.attachments.flatMap(({ snapshot }) =>
    snapshot ? [snapshot] : [],
  );
  const effort = effortField(state);
  return {
    input: prompt,
    mode: state.mode,
    workspaceRoot: root.length > 0 ? root : null,
    model: model.model,
    provider: model.provider,
    baseUrl,
    // The drawn "New worktree" box. The Gateway applies it in Agent mode only.
    reviewChanges: state.mode === "agent" && state.isolate,
    ...(contextFiles.length > 0 ? { contextFiles } : {}),
    ...(workspaceContext.length > 0 ? { workspaceContext } : {}),
    ...samplingFor(model),
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

/** Persist the first-session composer before another surface adopts a conversation. */
export async function flushWorkingDraft(): Promise<void> {
  const before = readWorkingPage();
  // The active reply owns this session's draft after admission; the spent first prompt is stale.
  const replyOwnsSession =
    before.startedSessionId != null && readAgentChat().sessionId === before.startedSessionId;
  const sessionId = replyOwnsSession ? before.startedSessionId : await saveWorkingDraft();
  if (sessionId) await flushSessionDraft(sessionId);
  const after = readWorkingPage();
  if (after.workspaceRoot !== before.workspaceRoot || after.draftEpoch !== before.draftEpoch)
    throw new Error(
      "The composer changed while saving its draft. Try opening the conversation again.",
    );
}

/** Returns the accepted run ID, or null with a visible reason when no run started. */
export async function submitWorkingPage(): Promise<string | null> {
  if (currentViewerContext().readOnly) return null;
  /* R20.1's clock start, before the gate: the interval the budget is about starts at the gesture, and a
   * submission the gate refuses simply never gets a matching paint mark. */
  markSubmit();
  const state = readWorkingPage();
  const gate = runGate(state);
  if (!gate.canStart) {
    patchWorkingPage({ error: gate.message });
    return null;
  }
  const model = state.model;
  // Unreachable past clause 4 of the gate; kept because the compiler cannot see that.
  if (model === null) return null;

  if (state.submitting) return null;
  const generation = ++submissionGeneration;
  const current = () =>
    generation === submissionGeneration &&
    readWorkingPage().workspaceRoot === state.workspaceRoot &&
    readWorkingPage().draftEpoch === state.draftEpoch;
  const reuse =
    state.startedRunId === null && state.startedSessionWorkspaceRoot === state.workspaceRoot;
  patchWorkingPage({
    submitting: true,
    error: null,
    startedRunId: null,
    startedSessionId: reuse ? state.startedSessionId : null,
    startedSessionWorkspaceRoot: reuse ? state.startedSessionWorkspaceRoot : null,
  });

  const root = (state.workspaceRoot ?? "").trim();
  try {
    if (root.length === 0) throw new Error("Open a workspace to create a durable conversation.");
    const sessionId = await saveWorkingDraft();
    if (!current()) return null;
    if (!sessionId)
      throw new Error("The draft has no durable session. Retry saving it before sending.");
    await flushSessionDraft(sessionId);
    if (!current()) return null;
    const client = await getWorkspaceServicesClient();
    await client.updateSession(sessionId, {
      title: workingDraftTitle(state.prompt),
      provider: model.provider,
      model: model.model,
    });

    const request = runRequestFor(state, state.prompt);
    if (request === null) return null;
    if (!current()) return null;
    const accepted = await postAgentRun({ ...request, ...(sessionId ? { sessionId } : {}) });
    if (!current()) return null;
    const { runId } = accepted;
    // The draft is spent: it is now a run. Attachments go with it, so the next
    // session does not silently inherit files whose mentions are gone.
    const latest = readWorkingPage();
    const unchangedDraft =
      latest.prompt === state.prompt &&
      JSON.stringify(latest.attachments) === JSON.stringify(state.attachments);
    const acceptedSessionId = accepted.sessionId ?? sessionId;
    patchWorkingPage({
      submitting: false,
      startedRunId: runId,
      startedSessionId: acceptedSessionId,
      startedSessionWorkspaceRoot: state.workspaceRoot,
      ...(unchangedDraft ? { prompt: "", attachments: [] } : {}),
    });
    try {
      await saveWorkingDraft();
      await flushSessionDraft(acceptedSessionId);
    } catch (error) {
      if (current())
        patchWorkingPage({
          draftSaveError: `The run started, but its draft could not be saved. ${userMessage(error)}`,
        });
    }
    return runId;
  } catch (err) {
    if (current()) patchWorkingPage({ submitting: false, error: userMessage(err) });
    return null;
  }
}
