/**
 * The Working Page's state and every derivation the screen draws — 02-main-screens.md §2.2.
 *
 * Separate from `WorkingPage.tsx` (which Overview does not need) because this screen has actions:
 * `working-page-actions.ts` reads the real producers and writes here, the surface renders from here,
 * and neither imports the other. Two modules pointing at a third is what keeps that acyclic.
 *
 * ## The store is module-level, which is the whole of "composer state survives route change"
 *
 * §2.2's acceptance list asks for that explicitly. A `useState` in the screen loses the draft the
 * moment the sidebar switches to Overview; a module singleton outlives every unmount, so the
 * requirement costs nothing beyond putting the state here. `resetWorkingPage()` is the test seam.
 *
 * ## Nothing here invents a value
 *
 * Every field is filled by a real producer or left at a state the screen can draw honestly:
 *
 * | Field | Producer | Real? |
 * |---|---|---|
 * | `workspaceRoot` | `desktop_config_get` → `pickDirectory` + `set_workspace_root` | yes |
 * | `models` | `hydrateLocalModels()` + `getProvidersSnapshot()` | yes |
 * | `model` / `llamaStatus` | `llamacpp://status` (which model is resident, and its base URL) | yes |
 * | `approvals` | `getTrustConfig().runMode`, sent as `permission` on every run | yes |
 * | `branch` | `git_status`, already read once per start by `shell/runtime.ts` | yes |
 * | `attachments` | the Tauri dialog plugin; sent as `contextFiles` | yes |
 * | `effort` | `modelSupportsReasoningEffort()`, mirroring the Gateway's per-model rule | yes |
 * | interactivity | **nothing** — the run request has no such field | **no** |
 *
 * The last row is why the drawn "Interactive" chip renders inert rather than wired: see
 * `WorkingPage.tsx`, which draws it and says so in one place.
 */

import {
  buildReasoningEffortField,
  modelSupportsReasoningEffort,
  type ReasoningEffort,
} from "@/lib/composer-controls";
import { evaluateRunGate, selectionAvailabilityMap, type RunGate } from "@/lib/model-availability";
import type { RunMode } from "@/lib/permissions-engine";
import { basename } from "@/lib/permissions-engine";
import type { AgentMode } from "@/lib/prepare-agent-run";
import type { LlamaCppStatus } from "@/lib/tauri-bridge";
import type { WorkspaceContextSnapshot } from "@/features/chat/context/snapshot-attachment";
import { create } from "zustand";

/**
 * The effort chip's vocabulary, which is one value wider than the transport's.
 *
 * The export labels this chip **"Auto"**, and that is not a fourth effort level — it is the absence
 * of a preference. `AgentRunRequest.reasoning_effort` is `low | medium | high | None`, and its
 * docstring reads "``None`` means the frontend sent no preference", so "auto" maps onto omitting the
 * field and letting `model_runtime` decide per model. Modelling it as a fourth label rather than
 * defaulting to `medium` is what keeps the chip's copy true.
 */
export type EffortChoice = "auto" | ReasoningEffort;

export const EFFORT_CHOICES: readonly EffortChoice[] = ["auto", "low", "medium", "high"] as const;

/** One entry in the model chip's menu, flattened from the two model registries. */
export interface ModelChoice {
  /** `llamacpp` for a local GGUF, else the provider id. Sent as `provider`. */
  provider: string;
  /** The wire model id. Sent as `model`, and matched against the resident model. */
  model: string;
  /** The chip and menu label. The export draws the bare name — the quant lives in the status bar. */
  label: string;
  /** Cloud base URL. Local models resolve theirs from the pool at submit time instead. */
  baseUrl: string | null;
}

/**
 * One attached file, as both halves of what the Gateway needs.
 *
 * `token` is the visible `@token` written into the prompt, because that is the only way an
 * attachment has any effect: `expand_prompt_file_mentions` returns the prompt untouched when it holds
 * no `@`, and keys `context_files` by that token. A chip with no matching mention would be a picker
 * that looked like it worked and sent nothing.
 */
export interface Attachment {
  token: string;
  /** Absolute path. The Gateway rejects anything outside the workspace root. */
  path: string;
  /** Basename, for the chip's label. */
  name: string;
  snapshot?: WorkspaceContextSnapshot;
}

export interface WorkingPageData {
  prompt: string;
  mode: AgentMode;
  effort: EffortChoice;
  approvals: RunMode;
  /** The "New worktree" box. Sent as `reviewChanges`; the Gateway applies it in Agent mode. */
  isolate: boolean;
  isolationUnavailable?: string | null;
  workspaceRoot: string | null;
  model: ModelChoice | null;
  models: readonly ModelChoice[];
  /** The pool's own status, which decides whether a local selection is actually ready. */
  llamaStatus: LlamaCppStatus | null;
  attachments: readonly Attachment[];
  submitting: boolean;
  /** The last submit failure, in the user's words. Cleared on the next edit. */
  error: string | null;
  /** The accepted run's id. The transcript that consumes it is §2.3. */
  startedRunId: string | null;
  /** The persistent conversation bound to the accepted run, when workspace storage is available. */
  startedSessionId: string | null;
  /** Captured when a durable draft session is created, before its first run. */
  startedSessionWorkspaceRoot?: string | null;
  /** Invalidates async draft creation when New or a workspace switch starts another draft. */
  draftEpoch?: number;
  /** A failed first-session draft remains editable and explicitly retryable. */
  draftSaveError?: string | null;
}

/**
 * The empty page.
 *
 * `mode: "agent"` and `isolate: true` are what the export draws — the mode chip reads "Agent" and
 * the worktree box is drawn checked. `approvals` starts at the engine's own default and is replaced
 * by the stored policy on load, so a first paint before that read cannot claim a looser policy than
 * the one in force.
 */
const EMPTY: WorkingPageData = {
  prompt: "",
  mode: "agent",
  effort: "auto",
  approvals: "ask",
  isolate: true,
  workspaceRoot: null,
  model: null,
  models: [],
  llamaStatus: null,
  attachments: [],
  submitting: false,
  error: null,
  startedRunId: null,
  startedSessionId: null,
  startedSessionWorkspaceRoot: null,
  draftEpoch: 0,
  draftSaveError: null,
};

const useWorkingPageStore = create<WorkingPageData>(() => EMPTY);

export function useWorkingPage(): WorkingPageData {
  return useWorkingPageStore();
}

/** Every writer goes through here, so the store has one mutation shape. */
export function patchWorkingPage(patch: Partial<WorkingPageData>): void {
  const current = readWorkingPage();
  const changedWorkspace =
    "workspaceRoot" in patch && patch.workspaceRoot !== current.workspaceRoot;
  useWorkingPageStore.setState({
    ...(changedWorkspace
      ? {
          startedSessionId: null,
          startedSessionWorkspaceRoot: null,
          startedRunId: null,
          draftEpoch: (current.draftEpoch ?? 0) + 1,
          draftSaveError: null,
        }
      : {}),
    ...patch,
    ...(patch.startedSessionId === null ? { startedSessionWorkspaceRoot: null } : {}),
  });
}

export function readWorkingPage(): WorkingPageData {
  return useWorkingPageStore.getState();
}

/** Test/dev seam. */
export function resetWorkingPage(): void {
  useWorkingPageStore.setState(EMPTY, true);
}

// ── Derivations ─────────────────────────────────────────────────────────────
// Pure, exported, and tested without a service in sight. The screen calls these;
// it never re-derives anything itself, so what the send button believes and what
// the run request carries cannot drift.

/** The workspace chip's label. `basename` already exists for exactly this. */
export function workspaceLabel(root: string | null): string {
  if (root === null || root.trim().length === 0) return "Open a folder";
  return basename(root) || root;
}

/** The mode chip's label, in the export's casing. */
export const MODE_LABEL: Record<AgentMode, string> = {
  ask: "Ask",
  plan: "Plan",
  agent: "Agent",
};

/**
 * The effort chip's label. "Auto" is the export's drawn state and means no
 * preference — see `EffortChoice`.
 */
export const EFFORT_LABEL: Record<EffortChoice, string> = {
  auto: "Auto",
  low: "Low",
  medium: "Medium",
  high: "High",
};

/**
 * The approvals chip's label.
 *
 * `ask` keeps the export's drawn copy ("Default approvals") because `ask` *is*
 * `DEFAULT_PERMISSION_CONFIG.runMode`, so the drawn string is true as well as
 * faithful. The other three say what they do rather than inventing a scale: they
 * are the branches of `evaluateAction`'s run-mode switch, one label each.
 */
export const APPROVALS_LABEL: Record<RunMode, string> = {
  ask: "Default approvals",
  allowlist: "Allowlist only",
  sandboxed: "Sandboxed",
  all: "Approve everything",
};

export const APPROVAL_CHOICES: readonly RunMode[] = ["ask", "allowlist", "sandboxed", "all"];

/**
 * Whether the selected model takes a reasoning-effort hint at all.
 *
 * The same predicate the request builder uses, so a chip that offers a level and
 * a request that drops it are impossible: with no model selected, or a model that
 * ignores the field, the chip is disabled at "Auto".
 */
export function effortEnabled(data: WorkingPageData): boolean {
  if (data.model === null) return false;
  return modelSupportsReasoningEffort(data.model.provider, data.model.model);
}

/** `reasoningEffort` for the run request, or `undefined` to send no preference. */
export function effortField(data: WorkingPageData): ReasoningEffort | undefined {
  if (data.effort === "auto") return undefined;
  return buildReasoningEffortField(effortEnabled(data), data.effort);
}

/**
 * The send button's enabled state and, when it is off, the reason to show.
 *
 * `submitting` is fed in as `activeRunCount` rather than checked separately: the
 * gate already owns a concurrency clause, and reusing it means the in-flight
 * state produces a sentence ("A run is already in progress…") instead of a
 * silently dead button.
 */
export function runGate(data: WorkingPageData): RunGate {
  const selected =
    data.model === null ? null : { provider: data.model.provider, model: data.model.model };
  return evaluateRunGate({
    input: data.prompt,
    selected,
    availability: selectionAvailabilityMap(selected, data.llamaStatus),
    mode: data.mode,
    workspaceRoot: data.workspaceRoot,
    // No viewer role on this screen: §2.2 is the local user's own new session.
    readOnly: false,
    activeRunCount: data.submitting ? 1 : 0,
    maxConcurrentRuns: 1,
  });
}

/**
 * A mention token for a newly attached file that collides with nothing already
 * attached.
 *
 * The Gateway's `_MENTION_RE` accepts `[A-Za-z0-9._/-]`, so anything else in a
 * basename would end the token early and leave the rest as prose; and duplicate
 * tokens are resolved server-side by `setdefault` (first wins), which would
 * quietly attach the wrong file. Sanitising and then suffixing `-2`, `-3`… makes
 * both cases impossible before the request is built.
 */
export function mentionToken(name: string, taken: readonly Attachment[]): string {
  const base = name.replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/^-+|-+$/g, "") || "file";
  const used = new Set(taken.map((a) => a.token));
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${String(n)}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Append `@token` to the draft, since only a mentioned file is ever read. */
export function withMention(prompt: string, token: string): string {
  const mention = `@${token}`;
  if (prompt.length === 0) return mention;
  return /\s$/.test(prompt) ? `${prompt}${mention}` : `${prompt} ${mention}`;
}
