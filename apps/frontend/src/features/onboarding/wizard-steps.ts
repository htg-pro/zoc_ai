/**
 * First-run wizard model (§13.1).
 *
 * The wizard is a linear six-step flow. Keeping the step order, skip rules and
 * hardware-derived copy here — pure, no React — means the navigation contract is
 * testable and the component stays presentational.
 */
import type { CatalogFile } from "@zoc-studio/shared-types";

import { type LocalModel, deriveNameFromPath, makeModelId } from "@/lib/local-models";
import { basename } from "@/lib/paths";

export const WIZARD_STEPS = [
  "welcome",
  "workspace",
  "model",
  "hardware",
  "telemetry",
  "ready",
] as const;

export type WizardStep = (typeof WIZARD_STEPS)[number];

/**
 * The name of each step, for the indicator in the wizard's aside (ui-rebuild UR3.2).
 *
 * Five anonymous progress segments told the user only that there was more. Naming them is what makes
 * the aside answer "how much is left, and what is it" — which is the question a first-run flow is
 * always being asked. The labels are the app's own vocabulary rather than the design canvas's
 * (`ob-01` lists Runtime / Model / Workspace / Autonomy / Index): the step *order* is the machine's
 * and is not changing here, so borrowing names for steps in a different sequence would mislabel them.
 */
export const WIZARD_STEP_LABELS: Readonly<Record<WizardStep, string>> = {
  welcome: "Welcome",
  workspace: "Workspace",
  model: "Model",
  hardware: "Hardware",
  telemetry: "Privacy",
  ready: "Ready",
};

/** The task pre-filled into the Composer on the final step. */
export const FIRST_TASK_PROMPT = "Explain the main entry point of this workspace.";

export type ModelChoice = "local" | "cloud" | null;

/**
 * The Hub repo behind each model the hardware probe can recommend (ui-rebuild UR3.5).
 *
 * `MODEL_DOWNLOADS` used to be three `huggingface.co` links: the user left the app, downloaded a file
 * in a browser, came back and typed its path. The Model_Catalog downloads it in place, so what the
 * wizard needs from a table is no longer a URL but the coordinates the catalog takes — a repo id.
 *
 * Every key is a value `hardware_probe.py`'s `PROFILE_TIERS` can actually produce, including the
 * `_SMALLEST_MODEL` fallback. That is the whole reason this is a closed table rather than a derived
 * string: `Qwen/${model}-GGUF` happens to be right for four of the five and wrong for Llama, whose
 * GGUF conversion lives under `bartowski`, and a template that silently produced a 404 repo id would
 * turn a missing entry into a failed download rather than into the manual picker.
 */
export const CATALOG_REPOS: Readonly<Record<string, string>> = {
  "Qwen2.5-Coder-32B-Instruct": "Qwen/Qwen2.5-Coder-32B-Instruct-GGUF",
  "Qwen2.5-Coder-14B-Instruct": "Qwen/Qwen2.5-Coder-14B-Instruct-GGUF",
  "Qwen2.5-Coder-7B-Instruct": "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
  "Qwen2.5-Coder-1.5B-Instruct": "Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF",
  // The pairing `MODEL_DOWNLOADS` already shipped, kept rather than re-derived.
  "Llama-3.1-8B-Instruct": "bartowski/Meta-Llama-3.1-8B-Instruct-GGUF",
};

/** The repo for a recommended model, or `null` — which renders the manual picker, not a download. */
export function catalogRepoFor(model: string): string | null {
  return CATALOG_REPOS[model] ?? null;
}

/**
 * The three models the model step offers, in the order it offers them.
 *
 * The same three `MODEL_DOWNLOADS` carried, and for the same reason: the model step runs *before* the
 * hardware step, so there is no probe to recommend from yet and a curated list is the only honest
 * answer. What changed is the third field — `url` became `repoId` and `quant`, because the download
 * happens here now.
 *
 * `detail` still states the size as prose rather than as a measured number. The measured one arrives
 * with the file listing, and printing "4.7 GB" before asking the Hub anything would be a figure the
 * app made up. It is the *approximate* size the sentence already claimed to be.
 */
export const CATALOG_PICKS: ReadonlyArray<{
  readonly name: string;
  readonly detail: string;
  readonly repoId: string;
  readonly quant: string;
}> = [
  {
    name: "Qwen2.5-Coder-7B-Instruct",
    detail: "Best all-round local coder (~4.7 GB, Q4_K_M)",
    repoId: CATALOG_REPOS["Qwen2.5-Coder-7B-Instruct"],
    quant: "Q4_K_M",
  },
  {
    name: "Llama-3.1-8B-Instruct",
    detail: "Strong general model (~4.9 GB, Q4_K_M)",
    repoId: CATALOG_REPOS["Llama-3.1-8B-Instruct"],
    quant: "Q4_K_M",
  },
  {
    name: "Qwen2.5-Coder-1.5B-Instruct",
    detail: "Runs on modest hardware (~1.1 GB, Q4_K_M)",
    repoId: CATALOG_REPOS["Qwen2.5-Coder-1.5B-Instruct"],
    quant: "Q4_K_M",
  },
];

/**
 * Which file in a repo the one-click default downloads (UR3.5, UR3.7).
 *
 * Three rules, and each one exists because of a real Hub repo:
 *
 * - **Shard sets are refused.** `Qwen2.5-Coder-32B-Instruct-GGUF`'s Q4_K_M is
 *   `…-00001-of-00005.gguf`, and `model_catalog_download_start` takes one filename. A one-click
 *   default that fetched the first shard would leave the user with a fifth of a model and a
 *   `LocalModel` record pointing at it.
 * - **The recommended quantization wins when it is there.** The recommendation carries a quant
 *   because the tier was chosen for it; picking a different one silently discards that arithmetic.
 * - **Otherwise the largest that will run.** Quality rises with size, so the largest is the best
 *   default — but `exceeds` is Rust's verdict that the machine cannot hold it, and offering it as a
 *   *default* would be recommending a download that cannot load. `null` (fit not measured) stays
 *   eligible: unmeasured is not the same as too large.
 *
 * Returns `null` when nothing is eligible, which the caller renders as "browse the catalog in
 * Settings" rather than as a download control that would pick something wrong.
 */
export function pickCatalogFile(files: readonly CatalogFile[], quant: string): CatalogFile | null {
  const single = files.filter((file) => file.shard_count === null || file.shard_count <= 1);
  const exact = single.find((file) => file.quant?.toUpperCase() === quant.toUpperCase());
  if (exact) return exact;
  const runnable = single.filter((file) => file.fit !== "exceeds");
  if (runnable.length === 0) return null;
  return runnable.reduce((best, file) => (file.size_bytes > best.size_bytes ? file : best));
}

export interface WizardState {
  step: WizardStep;
  workspace: string;
  modelChoice: ModelChoice;
  /** Absolute path of a chosen `.gguf`, when the local option is selected. */
  modelPath: string;
  /** Provider id for the cloud option. */
  cloudProvider: "openai" | "anthropic";
  cloudKey: string;
  telemetry: boolean;
}

/** Zero value for a fresh wizard. */
export const INITIAL_WIZARD_STATE: WizardState = {
  step: "welcome",
  workspace: "",
  modelChoice: null,
  modelPath: "",
  cloudProvider: "openai",
  cloudKey: "",
  telemetry: false,
};

export function stepIndex(step: WizardStep): number {
  return WIZARD_STEPS.indexOf(step);
}

export function nextStep(step: WizardStep): WizardStep {
  const index = stepIndex(step);
  return WIZARD_STEPS[Math.min(index + 1, WIZARD_STEPS.length - 1)];
}

export function previousStep(step: WizardStep): WizardStep {
  const index = stepIndex(step);
  return WIZARD_STEPS[Math.max(index - 1, 0)];
}

/**
 * Whether the user may advance from `step`.
 *
 * The model step blocks until a model is configured, and — once a workspace has
 * been committed and the sidecar is coming back up — every step blocks until the
 * sidecar reports ready (R2.4). An `idle`/`ready` sidecar never blocks.
 */
export function canAdvance(state: WizardState, sidecar: SidecarWait = { kind: "idle" }): boolean {
  // Readiness clause (R2.4): a restarting/failed sidecar gates the next continue.
  if (sidecar.kind === "waiting" || sidecar.kind === "failed") return false;
  switch (state.step) {
    case "model":
      if (state.modelChoice === "local") return state.modelPath.trim().length > 0;
      if (state.modelChoice === "cloud") return state.cloudKey.trim().length > 0;
      return false;
    default:
      return true;
  }
}

/* ── Commit reducers (R2.1–R2.3, R3.1, R4.1) ──────────────────────────────
 *
 * Leaving a step produces an ordered list of effects the component runs in
 * sequence. `advance` is always last: the step never changes before its commit
 * has been issued.
 */

export type CommitEffect =
  | { kind: "persist-workspace"; root: string }
  | { kind: "mirror-workspace"; root: string }
  | { kind: "reload-explorer"; root: string }
  | { kind: "register-local-model"; model: LocalModel }
  | { kind: "store-provider-key"; provider: string }
  | { kind: "fetch-runtime" }
  | { kind: "advance"; to: WizardStep };

/** Canonicalize a workspace path: trim whitespace and trailing separators. */
export function canonicalizeWorkspace(path: string): string {
  const trimmed = path.trim();
  return trimmed.replace(/[/\\]+$/, "") || trimmed;
}

/**
 * Effects for leaving the workspace step, in required order (R2.1–R2.3). When a
 * path is chosen: persist → mirror (identical canonical path) → reload explorer
 * → advance. Skipping (empty path) advances with no workspace bound.
 */
export function commitWorkspaceStep(state: WizardState): CommitEffect[] {
  const root = canonicalizeWorkspace(state.workspace);
  const advance: CommitEffect = { kind: "advance", to: nextStep(state.step) };
  if (root.length === 0) return [advance];
  return [
    { kind: "persist-workspace", root },
    { kind: "mirror-workspace", root },
    { kind: "reload-explorer", root },
    advance,
  ];
}

/**
 * Effects for leaving the model step (R3.1, R4.1). A local choice writes the
 * `LocalModel` record; a cloud choice stores the provider key. Both re-fetch the
 * runtime, then advance.
 */
export function commitModelStep(state: WizardState): CommitEffect[] {
  const advance: CommitEffect = { kind: "advance", to: nextStep(state.step) };
  if (state.modelChoice === "local" && state.modelPath.trim().length > 0) {
    const path = state.modelPath.trim();
    const model: LocalModel = {
      id: makeModelId(path),
      name: deriveNameFromPath(path),
      path,
    };
    return [{ kind: "register-local-model", model }, { kind: "fetch-runtime" }, advance];
  }
  if (state.modelChoice === "cloud" && state.cloudKey.trim().length > 0) {
    return [
      { kind: "store-provider-key", provider: state.cloudProvider },
      { kind: "fetch-runtime" },
      advance,
    ];
  }
  return [advance];
}

/* ── Sidecar readiness (R2.4, R2.6, R2.7) ─────────────────────────────────
 *
 * After the workspace is committed the Desktop_Shell restarts the Gateway
 * sidecar. The wizard waits for it to report ready before enabling the next
 * step's continue control. The clock is an input, so the 30 s deadline is
 * testable without a wall clock.
 */

export type SidecarPhase = "starting" | "restarting" | "ready" | "error";

export type SidecarWait =
  | { kind: "idle" }
  | { kind: "waiting"; reason: string; sinceMs: number } // R2.7
  | { kind: "ready" } // R2.4, R2.5
  | { kind: "failed"; reason: string; retryable: true }; // R2.6

/** Default readiness deadline: 30 seconds (R2.6). */
export const SIDECAR_READINESS_DEADLINE_MS = 30_000;

export type SidecarEvent =
  | { kind: "phase"; phase: SidecarPhase; detail?: string; nowMs: number }
  | { kind: "tick"; nowMs: number };

function waitReason(phase: SidecarPhase, detail?: string): string {
  if (detail && detail.trim().length > 0) return detail.trim();
  return phase === "restarting"
    ? "Restarting the agent for the new workspace…"
    : "Starting the agent…";
}

export function reduceSidecarWait(
  current: SidecarWait,
  event: SidecarEvent,
  deadlineMs = SIDECAR_READINESS_DEADLINE_MS,
): SidecarWait {
  if (event.kind === "phase") {
    switch (event.phase) {
      case "ready":
        return { kind: "ready" };
      case "error":
        return {
          kind: "failed",
          reason: event.detail?.trim() || "The agent failed to start.",
          retryable: true,
        };
      case "starting":
      case "restarting": {
        // Keep the original start time so the deadline measures the whole wait.
        const sinceMs = current.kind === "waiting" ? current.sinceMs : event.nowMs;
        return { kind: "waiting", reason: waitReason(event.phase, event.detail), sinceMs };
      }
      default:
        return current;
    }
  }

  // tick — only a waiting state can time out.
  if (current.kind === "waiting" && event.nowMs - current.sinceMs >= deadlineMs) {
    return { kind: "failed", reason: current.reason, retryable: true };
  }
  return current;
}

export interface HardwareInfo {
  detected: boolean;
  gpu_memory_gb: number | null;
  system_memory_gb: number | null;
  recommendation: {
    model: string;
    quantization: string;
    approx_size_gb: number;
    gpu_layers: number;
    reason: string;
  };
}

/** "Your GPU: 12.0 GB VRAM" style line, honest when nothing was detected. */
export function describeHardware(info: HardwareInfo | null): string {
  if (!info || !info.detected) return "Couldn't detect your GPU or memory.";
  const parts: string[] = [];
  parts.push(
    info.gpu_memory_gb ? `GPU: ${info.gpu_memory_gb.toFixed(1)} GB VRAM` : "GPU: none detected",
  );
  if (info.system_memory_gb) {
    parts.push(`RAM: ${info.system_memory_gb.toFixed(1)} GB`);
  }
  return parts.join(" · ");
}

/** "Qwen2.5-Coder-7B-Instruct (Q4_K_M)" for the recommendation line. */
export function describeRecommendation(info: HardwareInfo | null): string {
  if (!info) return "";
  const { model, quantization } = info.recommendation;
  return `${model} (${quantization})`;
}

/**
 * Why the advance control is disabled, said **once** (ui-rebuild UR3.4, UR2.6 generalised).
 *
 * The rule the wizard kept breaking: a sidecar failure was rendered by the readiness banner — which
 * owns the Retry control — and then printed again, verbatim, as the hint under Continue. The same
 * "address already in use" sentence in two places reads as two problems.
 *
 * So the banner keeps the reason and this returns an *instruction* instead. A failed sidecar does
 * disable Continue, so the hint still has to explain the disable; what it must not do is restate the
 * failure. `fallback` is the step's own reason for refusing (no model chosen yet), which is unrelated
 * to the sidecar and is passed through untouched.
 */
export function advanceHint(
  sidecar: SidecarWait,
  fallback: string | undefined,
): string | undefined {
  if (sidecar.kind === "failed") return "Retry the agent above to continue.";
  if (sidecar.kind === "waiting") return "Waiting for the agent to report ready.";
  return fallback;
}

/** One line of the aside's "Chosen so far" summary (ui-rebuild UR3.1, canvas `ob-01`). */ export interface ChosenRow {
  readonly label: string;
  readonly value: string;
  /** True while nothing has been chosen yet, so the row reads as pending rather than as a value. */
  readonly pending: boolean;
}

/**
 * What the user has settled so far.
 *
 * Pure, and it reads the wizard state rather than the app store: the summary has to be assertable
 * without mounting, and every value in it is one the user chose on a previous step. Rows are
 * `pending` rather than absent, so the list does not reflow as the flow progresses — a summary that
 * grows by a line per step is one the eye has to re-find every time.
 *
 * Telemetry is reported only *after* the step that decides it. Before then `false` is the default
 * rather than a choice, and printing "off" would claim the user had answered a question they have
 * not seen yet.
 */
export function chosenSoFar(state: WizardState): readonly ChosenRow[] {
  const model =
    state.modelChoice === "local"
      ? state.modelPath.trim().length > 0
        ? deriveNameFromPath(state.modelPath.trim())
        : "local · no file yet"
      : state.modelChoice === "cloud"
        ? `${state.cloudProvider}${state.cloudKey.trim().length > 0 ? "" : " · no key yet"}`
        : "";

  const rows = [
    { label: "Workspace", value: canonicalizeWorkspace(state.workspace) },
    { label: "Model", value: model },
    {
      label: "Telemetry",
      value: stepIndex(state.step) > stepIndex("telemetry") ? (state.telemetry ? "on" : "off") : "",
    },
  ];

  return rows.map((row) =>
    row.value.length === 0
      ? { ...row, value: "not chosen yet", pending: true }
      : { ...row, pending: false },
  );
}

/** The two cloud providers this step offers, spelled once — the select reads it too. */
export const CLOUD_PROVIDER_NAMES: Readonly<Record<WizardState["cloudProvider"], string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
};

/**
 * The label on the step's primary action — ui-rebuild UR6.8 (task 8.5).
 *
 * UR6.8: the primary action states its consequence where one exists — a size, a count, a
 * destination — rather than a bare verb. Four of the six steps here had a bare verb, and two of
 * them were doing something substantial behind it: "Continue" on the workspace step persists a
 * root, mirrors it into the store, reloads the Explorer and **restarts the sidecar**, and
 * "Continue" on the model step registers a `.gguf` and starts loading it into llama-server.
 * A user pressing a button labelled "Continue" cannot know either.
 *
 * Pure, and it lives here rather than in the surface for the reason `chosenSoFar` and
 * `describeRecommendation` do: label text derived from state is the part worth asserting without
 * mounting, and one function is what stops the six labels drifting into six spellings.
 *
 * Two steps keep a bare verb, deliberately. **Welcome** and **hardware** only advance — the
 * hardware step's own consequence, a download, is a separate control that already carries its size
 * ("Download · 4.7 GB", task 5.4), and inventing a consequence for a button that has none is the
 * same defect in the other direction.
 */
export function primaryActionLabel(state: WizardState): string {
  switch (state.step) {
    case "welcome":
      return "Get started";
    case "workspace": {
      const root = canonicalizeWorkspace(state.workspace);
      // The destination, by name. The full path is in the aside's summary; a path in a button is
      // unreadable at any width. An empty path is a real choice the step allows — it advances with
      // no workspace bound and the agent stays unavailable — so it is stated rather than hidden
      // behind the same word.
      return root.length === 0 ? "Continue without a workspace" : `Open ${basename(root)}`;
    }
    case "model":
      if (state.modelChoice === "local" && state.modelPath.trim().length > 0) {
        // `deriveNameFromPath`, so the button and the aside's "Model" row name it identically.
        return `Load ${deriveNameFromPath(state.modelPath.trim())}`;
      }
      if (state.modelChoice === "cloud" && state.cloudKey.trim().length > 0) {
        return `Save the ${CLOUD_PROVIDER_NAMES[state.cloudProvider]} key`;
      }
      // Neither choice is complete, so the button is disabled and there is no consequence yet to
      // state; `advanceHint` under it says what is missing.
      return "Continue";
    case "hardware":
      return "Continue";
    case "telemetry":
      // It writes the config and ends first run, which is the consequence "Finish" left implicit.
      return "Finish setup";
    case "ready":
      return "Start exploring";
  }
}

/**
 * The compact receipt shown immediately before the step's primary action (ui-rebuild UR3.1,
 * task 5.9).
 *
 * The button says *what* will be committed; this line says what the app does next. They stay separate
 * because a consequence can be too long for a button without being optional information. Like the
 * label, this is pure and state-derived so every step has one and the copy cannot drift from the
 * action it describes.
 */
export function continueConsequence(state: WizardState): string {
  switch (state.step) {
    case "welcome":
      return "Open the workspace step. Nothing is written yet.";
    case "workspace": {
      const root = canonicalizeWorkspace(state.workspace);
      return root.length === 0
        ? "Continue without binding a folder; agent runs stay unavailable until a workspace is opened."
        : `Bind ${basename(root)} as the workspace, reload its files, and restart the local agent.`;
    }
    case "model":
      if (state.modelChoice === "local" && state.modelPath.trim().length > 0) {
        return `Register ${deriveNameFromPath(state.modelPath.trim())} and load it into llama-server.`;
      }
      if (state.modelChoice === "cloud" && state.cloudKey.trim().length > 0) {
        return `Store the ${CLOUD_PROVIDER_NAMES[state.cloudProvider]} key in the OS keychain and refresh available models.`;
      }
      return "Choose a model and provide its file or key before anything is saved.";
    case "hardware":
      return "Keep this hardware recommendation and continue to the privacy choice.";
    case "telemetry":
      return state.telemetry
        ? "Save setup as complete and allow anonymous counters to be collected."
        : "Save setup as complete with anonymous usage collection off.";
    case "ready":
      return "Close setup and place the first task in the workspace composer.";
  }
}
