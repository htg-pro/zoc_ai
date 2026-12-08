/**
 * The model picker's view model — zoc-agent-chat-rebuild R13.1, R13.2, R13.3, R13.6, R13.11, R13.12,
 * R13.13, task 22.2.
 *
 * Feature: zoc-agent-chat-rebuild, task 22.2 (R13.1, R13.2, R13.3, R13.6, R13.11, R13.12).
 *
 * What the picker shows about a model, and the one rule that decides whether a Run can start. Pure, because
 * Property 30's claim — submission gating is a function of key state alone — is a claim about a function and
 * would be untestable as a component's internal.
 *
 * ## Why gating reads `hasKey` and nothing else
 *
 * R13.2 and R13.3 make key *presence* the gate. Not key validity, not a reachability probe, not the last
 * Run's outcome: those are all things the surface would have to guess at, and each guess is a way to block a
 * Run that would have worked. Desktop_Core owns the vault and answers "is there a key for this provider"
 * (4.2's `secret_has`), and that answer is the whole input. A local model requires no key at all, so it is
 * submittable whatever the vault says — which is the case a gate written as "block unless a key exists"
 * gets backwards.
 *
 * ## Why the picker shows a fit state and not three numbers
 *
 * R13.13: resident memory and video memory stay a status-bar concern. The picker renders the *fit* — does
 * this model run on this machine — because that is the fact that changes which model a user picks, and the
 * three numbers behind it are the live-hardware-monitor Amendment 1 retired.
 *
 * ## Why a model with no benchmark history shows nothing
 *
 * R13.11 puts the mean Token_Rate on each row; R13.12 says a model with no recorded history shows no figure
 * at all. Not a dash, not "—", not "unknown": an empty slot. A placeholder reads as a measurement of zero,
 * and the row is scanned rather than read.
 */

import type { ProviderModel } from "@/lib/providers";

/** Desktop_Core's hardware-fit verdict for a local model (3.5, R13.6). */
export type HardwareFit = "fits" | "tight" | "exceeds";

export interface ModelChoice {
  readonly provider: string;
  /** The provider's own label, for the group heading. */
  readonly providerLabel: string;
  readonly modelId: string;
  readonly label: string;
  /** True for a cloud provider that authenticates with a key. */
  readonly requiresKey: boolean;
  /** Desktop_Core's answer for this provider's key (4.2). Never the key itself. */
  readonly hasKey: boolean;
  /** True for a model served by the bundled `llama-server`. */
  readonly local: boolean;
  /** Present for local models only (R13.6, R13.13). */
  readonly fit?: HardwareFit;
  /** Mean tokens per second from this model's recorded benchmark history, or absent (R13.11, R13.12). */
  readonly meanTokensPerSecond?: number;
  readonly contextLimit: number;
  /** The catalogue's image-input declaration (R29.3). */
  readonly vision?: boolean;
}

/**
 * Whether a Run can be submitted with this model (R13.2, R13.3).
 *
 * The entire rule, and it is one line on purpose: a second condition here is a second way for the panel to
 * refuse a Run the runtime would have accepted.
 */
export function isSubmittable(model: ModelChoice): boolean {
  return !model.requiresKey || model.hasKey;
}

/** Why submission is blocked, or `null`. Named so the empty state and the send control agree. */
export function gateReasonOf(model: ModelChoice): string | null {
  if (isSubmittable(model)) return null;
  // Names the provider rather than the model: the key is per provider, so "add a key for Anthropic" is the
  // action, and naming the model would send the user looking for a per-model setting that does not exist.
  return `${model.providerLabel} needs an API key before a run can start.`;
}

/** The badge a row carries about its key, or `null` when there is nothing to say. */
export function keyBadgeOf(model: ModelChoice): "key-missing" | null {
  // A model with a key gets no badge: a tick beside every cloud row is decoration, and the absence of the
  // warning is the signal.
  return model.requiresKey && !model.hasKey ? "key-missing" : null;
}

/**
 * The models a Session may pin for its background tasks — ui-rebuild UR10.4.
 *
 * Two filters, and each one removes a choice that would be refused rather than honoured:
 *
 * - **Not submittable, not pinnable.** A cloud model with no key fails at the provider, and the
 *   auxiliary call would fail with it — silently, because a summary nobody asked for has no surface
 *   to report on. Same rule as the Run gate, read from the same function.
 * - **A local selection can only pin local.** `routeTask` refuses a pin that widens egress, so a
 *   cloud row offered against a local model is a choice the policy would drop on the floor. Omitted
 *   rather than disabled: the reason is a property of the *pair*, and a disabled row invites the
 *   user to hunt for a per-model setting that would enable it.
 *
 * The other direction is allowed on purpose. Pinning a local model while chatting to a cloud one
 * narrows egress, which is a correction the policy accepts and a user might well want.
 */
export function pinnableModels(
  models: readonly ModelChoice[],
  selected: ModelChoice | null,
): readonly ModelChoice[] {
  const localSelection = selected?.local ?? false;
  return models.filter((model) => isSubmittable(model) && (!localSelection || model.local));
}

/**
 * The Approval control's display label per wire value, and `formatRunElapsed`.
 *
 * Here rather than beside their components for the fast-refresh reason the rest of the feature follows: a
 * module exporting both a component and a value is a refresh boundary. Both are read by more than their own
 * component anyway — the label by any summary of the mode, the duration by the pill and by a test.
 *
 * **`ask` reads as `Confirm`, and the wire value does not change.** R11.1 names the three modes and the
 * protocol keeps `ask`; no user should have to distinguish Conversation_Mode `Ask` from Permission_Mode `ask`
 * by capitalisation. Display only — recorded because it is exactly the kind of thing a later pass would
 * otherwise "fix" back.
 */
export const PERMISSION_MODE_LABELS: Readonly<Record<"ask" | "auto" | "deny", string>> = {
  ask: "Confirm",
  auto: "Auto",
  deny: "Deny",
};

/** `0:14` — minutes and seconds, the resolution a Run's elapsed time is read at. */
export function formatRunElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)}:${(seconds % 60).toString().padStart(2, "0")}`;
}

/** The words a fit state reads as. */
export const FIT_LABELS: Readonly<Record<HardwareFit, string>> = {
  fits: "fits this machine",
  tight: "tight on memory",
  exceeds: "larger than this machine",
};

/**
 * Where a local model's weights are put when it loads (UR10.1, R13.13).
 *
 * The wire value behind it is `n_gpu_layers`: `0` keeps every layer on the CPU, so the weights sit in system
 * memory, and anything above `0` offloads to the GPU. Two words rather than a layer count because the choice
 * a user makes at the picker is *which memory*, and the count is the Settings → Models control that already
 * exists for the user who wants a partial offload.
 */
export type LoadTarget = "ram" | "vram";

export const LOAD_TARGET_LABELS: Readonly<Record<LoadTarget, string>> = {
  ram: "RAM",
  vram: "VRAM",
};

/**
 * Appended to a resident model's state when the local engine has no GPU backend (UR10.1).
 *
 * Names the *build*, not the machine: this user may well have a GPU, and the model still went to RAM because
 * the bundled `llama-server` is compiled CPU-only off macOS (`scripts/build_llamacpp.py`, `ZOC_LLAMACPP_GPU`).
 */
export const NO_GPU_OFFLOAD_NOTE = "no GPU in this build";

/** The four-state readiness Desktop_Core's supervisor reports for the resident model (R3.9). */
export type LocalRuntimeState = "stopped" | "starting" | "ready" | "error";

/**
 * The local `llama-server`'s live state, and the two things a user can do to it from the picker.
 *
 * One object rather than four props, following `review`'s shape: every field is meaningless without the
 * others — a disconnect control for an unnamed model, or a residency for a model that is not resident, is a
 * control that lies. Absent altogether for a read-only viewer, who has no business starting or stopping a
 * process on someone else's machine (R1.4), and the picker then renders local rows exactly as it did before.
 */
export interface LocalRuntime {
  /** The local model the supervisor holds, or `null` when nothing is resident. */
  readonly loadedModelId: string | null;
  readonly state: LocalRuntimeState;
  /** The resident model's offload count, or `null` while it is unknown — `starting` publishes no count. */
  readonly nGpuLayers: number | null;
  /**
   * The local engine cannot offload to a GPU at all, so a VRAM load landed in system memory.
   *
   * Carried because the honest `nGpuLayers: 0` that comes back from such a load is indistinguishable from a
   * RAM load the user asked for — and a user who clicked VRAM and got RAM is owed the reason rather than
   * left to conclude the control is broken.
   */
  readonly gpuOffloadUnsupported: boolean;
  /** Load `model` with its weights in the named memory. Also the connect action: nothing else is needed. */
  readonly onLoad: (model: ModelChoice, target: LoadTarget) => void;
  /** Stop the local server and give the memory back. */
  readonly onDisconnect: () => void;
}

/**
 * Which memory an offload count puts the weights in, or `null` when there is no count to read.
 *
 * `null` rather than a default: the picker marks the segment a model is *actually* resident in, and guessing
 * `ram` for an unpublished count would light the wrong segment for the whole of a load.
 */
export function loadTargetOf(nGpuLayers: number | null | undefined): LoadTarget | null {
  if (nGpuLayers === null || nGpuLayers === undefined) return null;
  return nGpuLayers > 0 ? "vram" : "ram";
}

/**
 * The residency a local row should show as active, or `null`.
 *
 * Only ever the row that *is* resident: two rows lit at once would say two models are loaded, and the pool
 * evicts the previous model on every load by default (UR10.6).
 */
export function residencyOf(runtime: LocalRuntime, model: ModelChoice): LoadTarget | null {
  if (!model.local || runtime.loadedModelId !== model.modelId) return null;
  if (runtime.state !== "ready" && runtime.state !== "starting") return null;
  return loadTargetOf(runtime.nGpuLayers);
}

export interface ModelGroup {
  readonly provider: string;
  readonly providerLabel: string;
  readonly models: readonly ModelChoice[];
}

/**
 * Models grouped by provider, in the order the providers were given.
 *
 * The caller's order rather than alphabetical: the catalogue lists the providers a user configured, and
 * re-sorting would move the one they use most away from where they left it. Within a group the model order
 * is the catalogue's too, for the same reason.
 */
export function groupByProvider(models: readonly ModelChoice[]): readonly ModelGroup[] {
  const groups: ModelGroup[] = [];
  for (const model of models) {
    const existing = groups.find((group) => group.provider === model.provider);
    if (existing === undefined) {
      groups.push({
        provider: model.provider,
        providerLabel: model.providerLabel,
        models: [model],
      });
      continue;
    }
    (existing.models as ModelChoice[]).push(model);
  }
  return groups;
}

/** `42 tok/s`, or `null` for a model with no recorded history (R13.12). */
export function formatMeanRate(model: ModelChoice): string | null {
  const rate = model.meanTokensPerSecond;
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return null;
  // The same threshold `usage-figures.ts` uses for the live figure, so the two never disagree about
  // whether a rate is a whole number.
  return rate < 100
    ? `${rate.toFixed(1).replace(/\.0$/, "")} tok/s`
    : `${String(Math.round(rate))} tok/s`;
}

/**
 * Build a choice from a catalogue entry plus the two facts the catalogue does not hold.
 *
 * Written as a function rather than assembled at each call site because `hasKey` and the benchmark mean come
 * from different sources — Desktop_Core's vault and the runtime's benchmark store — and pairing them with
 * the wrong model is exactly the kind of mistake that produces a picker showing one model's key state
 * against another's name.
 */
export function modelChoice(input: {
  readonly provider: string;
  readonly providerLabel: string;
  readonly model: ProviderModel;
  readonly requiresKey: boolean;
  readonly hasKey: boolean;
  readonly local: boolean;
  readonly fit?: HardwareFit;
  readonly meanTokensPerSecond?: number;
  readonly contextLimit: number;
}): ModelChoice {
  return {
    provider: input.provider,
    providerLabel: input.providerLabel,
    modelId: input.model.id,
    // `name` in the catalogue, `label` here: the picker's vocabulary is `label` everywhere else, and an
    // entry with an empty name falls back to the wire id rather than rendering a blank row.
    label: input.model.name.trim().length > 0 ? input.model.name : input.model.id,
    requiresKey: input.requiresKey,
    hasKey: input.hasKey,
    local: input.local,
    ...(input.fit === undefined ? {} : { fit: input.fit }),
    ...(input.meanTokensPerSecond === undefined
      ? {}
      : { meanTokensPerSecond: input.meanTokensPerSecond }),
    contextLimit: input.contextLimit,
    vision: input.model.vision ?? false,
  };
}
