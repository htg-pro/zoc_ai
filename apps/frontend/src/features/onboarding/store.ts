/**
 * The `useOnboarding()` slice — 03-onboarding.md §3.0.
 *
 * "State: `useOnboarding()` store slice holds hardware probe results, chosen model, download
 * progress, runtime tuning, workspace path and approval mode; resumable after restart."
 *
 * ## What is a draft here and what is not
 *
 * The wizard is the only place in the app where a setting is *being decided* rather than in force.
 * So this store holds a **draft**, and {@link finishOnboarding} is the single commit point that hands
 * each value to the module that actually owns it:
 *
 * | Draft field | Real owner on finish |
 * |---|---|
 * | `runMode` | `lib/trust.ts` — `PermissionConfig.runMode`, which `evaluatePermission` enforces |
 * | tuning + model | `lib/local-models.ts` — a `LocalModel` record, persisted to `desktop.json` |
 * | `workspacePath` | Desktop_Core's workspace root, via `setWorkspaceRoot` |
 * | finished | `app.onboarded` in the settings registry |
 *
 * Two of those are already committed *before* finish, deliberately: the workspace root, because
 * `git_status` and `fs_list_dir` resolve against Desktop_Core's current root and §3.6's detection
 * pass has no other way to read the folder the user just picked; and the download, because §3.4 lets
 * the user walk on while it runs. Everything else waits, so abandoning the flow at step 6 leaves no
 * half-applied permission posture behind.
 *
 * ## Why the draft is persisted separately from the settings registry
 *
 * §3.0: "refresh keeps progress". A registry key per draft field would put nine half-decided values
 * into the durable settings file, where Settings would then render them as if they were in force.
 * One opaque blob under {@link DRAFT_KEY} cannot be mistaken for a setting, and clearing it is how
 * the flow forgets an abandoned run.
 *
 * Readings are *not* in the blob — the hardware probe, the download progress, the repo detection.
 * A stored reading is a stale reading, and §3.2's whole claim is "detected, not guessed".
 */

import { create } from "zustand";

import { formatUserError, normalizeError } from "@/lib/errors";
import {
  DEFAULT_N_BATCH,
  makeModelId,
  persistLocalModels,
  loadLocalModels,
  type HardwareFit,
  type LocalModel,
} from "@/lib/local-models";
import {
  formatBytes,
  repoFiles,
  searchCatalog,
  startDownload,
  cancelDownload,
  resumeDownload,
  subscribeDownloadProgress,
  describeCatalogError,
  isCatalogError,
} from "@/lib/model-catalog";
import { setRunMode, setTrust, setTrustWorkspace } from "@/lib/trust";
import type { RunMode } from "@/lib/permissions-engine";
import { flushSettings, getSetting, NEW_SESSION_WORKTREE_KEY, reloadWorkspaceScope, setSetting } from "@/lib/settings";
import {
  desktopConfigGet,
  desktopConfigSet,
  fsListDir,
  gitStatus,
  localModelHardwareFit,
  pickGgufFile,
  probeHardware,
  isTauri,
  llamacppDevices,
  llamacppLoad,
  localModelsGet,
  setWorkspaceRoot,
  type HardwareProfile,
} from "@/lib/tauri-bridge";
import { catalogModelName, quantFromFilename } from "@/lib/model-catalog-register";
import type { CatalogFile, DownloadProgress } from "@zoc-studio/shared-types";

import { CONTEXT_STEPS, snapContext } from "./estimate-vram";
import { ONBOARDING_STEPS, stepFromRoute, type OnboardingStep } from "./steps";
import { pickCatalogFile } from "./wizard-steps";
import { cancelSetupModel, verifyLocalInference } from "./setup-validation";

/** §3.2's three inference runtimes. */
/**
 * The inference backends `llama-server` can be built against.
 *
 * `rocm` was missing, which made §3.2 wrong on every AMD machine: the step promises "ZOC picked a runtime
 * that matches your GPU" and the only GPU-accelerated option offered was CUDA, which an amdgpu card cannot
 * load. ROCm is AMD's CUDA equivalent and llama.cpp has shipped a HIP/ROCm backend for years.
 */
export type RuntimeBackend = "cuda" | "rocm" | "vulkan" | "cpu";

/** What each backend is called on screen. One map, because three surfaces name them. */
export const RUNTIME_LABEL: Readonly<Record<RuntimeBackend, string>> = {
  cuda: "CUDA",
  rocm: "ROCm",
  vulkan: "Vulkan",
  cpu: "CPU only",
};

/**
 * The runtime a machine should use, from what the probe actually read.
 *
 * The driver outranks the vendor id: an NVIDIA card bound to `nouveau` has no CUDA, and an AMD card on the
 * generic `radeon` driver has no ROCm. Vulkan is the honest answer for both, and for Intel — it is the
 * vendor-neutral backend, which is exactly what "we could not match your GPU" should select.
 *
 * No GPU at all is CPU. Exported because §3.2's card list and Settings → Runtime both need the same verdict.
 */
export function recommendedRuntime(hardware: HardwareProfile | null): RuntimeBackend {
  if (hardware === null) return "cpu";
  if (hardware.gpu_memory_gb === null && hardware.gpu_count === null) return "cpu";
  const driver = (hardware.gpu_driver ?? "").toLowerCase();
  if (driver === "nvidia" || driver === "nvidia_drm") return "cuda";
  // A bound AMD driver does not prove that this GPU and engine support ROCm.
  if (driver === "amdgpu") return "vulkan";
  // A card is present but on a driver with no compute stack — Vulkan is what remains.
  return hardware.gpu_count === null || hardware.gpu_count === 0 ? "cpu" : "vulkan";
}

/**
 * "an AMD card on amdgpu" — the reading, as the sentence that explains a runtime verdict.
 *
 * Beside `recommendedRuntime` rather than in §3.2's step, because both surfaces that render the verdict
 * have to render its evidence too: the step says why a CUDA card is disabled, and Settings → Runtime says
 * why the shipped engine is or is not accelerated. One phrasing, so the two cannot describe the same
 * machine differently.
 */
export function describeGpu(hardware: HardwareProfile | null): string {
  if (hardware === null) return "no reading";
  const vendor = hardware.gpu_vendor;
  const driver = hardware.gpu_driver;
  if (vendor === null && driver === null) return "no GPU";
  if (driver === null) return `a ${vendor ?? "unknown"} card`;
  return `${vendor === null ? "a card" : `an ${vendor.toUpperCase()} card`} on ${driver}`;
}

/**
 * One of §3.3's three cards.
 *
 * `repoId` is pinned rather than derived, for the reason `CATALOG_REPOS` gives: the GGUF conversion
 * of a model does not live at a predictable path, and a template that guessed would turn a missing
 * entry into a 404 mid-download. Everything else on the card is the export's copy verbatim, except
 * the fit chip — see {@link fitLabel}, which compares against the card that was actually probed
 * rather than the export's hardcoded "12 GB".
 *
 * ponytail: `layers` is a literal per model because no producer reads a GGUF's `block_count` —
 * `model_catalog_context_length` returns a context length and nothing else. It only sets the offload
 * slider's maximum and the estimate's per-layer term; a GGUF metadata read is the upgrade path.
 */
export interface OnboardingModel {
  /** The export's own display name. */
  name: string;
  /** The export's `org /` prefix. */
  org: string;
  repoId: string;
  quant: string;
  /** The export's three mono tags, after the name. */
  tags: readonly string[];
  description: string;
  /** The export's "17.2 GB download" cell. Copy, not a measurement. */
  downloadLabel: string;
  /** The export's "262k context" cell. */
  contextLabel: string;
  /**
   * The same figure as a number, because §3.5's slider needs a maximum.
   *
   * A literal for the reason `layers` is one: `model_catalog_context_length` reads it from the GGUF,
   * but only after the file is on disk — and §3.5 runs while the download is still going. Parsing
   * `contextLabel` instead would make a display string load-bearing.
   */
  contextMax: number;
  /** What the fit chip and the VRAM estimate use. Matches `downloadLabel`. */
  sizeBytes: number;
  layers: number;
}

export const ONBOARDING_MODELS: readonly OnboardingModel[] = [
  {
    name: "qwen3-coder-30b-a3b",
    org: "qwen",
    repoId: "unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF",
    quant: "Q4_K_M",
    tags: ["qwen3-moe", "30.5B", "Q4_K_M"],
    description:
      "Strong tool calling and diff editing. Handles multi-file edits without losing the plan.",
    downloadLabel: "17.2 GB download",
    contextLabel: "262k context",
    contextMax: 262144,
    sizeBytes: 17.2e9,
    layers: 48,
  },
  {
    name: "gpt-oss-20b",
    org: "openai",
    repoId: "ggml-org/gpt-oss-20b-GGUF",
    quant: "MXFP4",
    tags: ["moe", "20.9B", "MXFP4"],
    description: "Fast generalist. Lighter on VRAM, weaker at long multi-file edits.",
    downloadLabel: "12.1 GB download",
    contextLabel: "131k context",
    contextMax: 131072,
    sizeBytes: 12.1e9,
    layers: 24,
  },
  {
    /**
     * The export reads `devstral-small-2508`, and this says 2507.
     *
     * The one copy correction on this step, and it is a correction rather than a preference: Mistral's
     * Devstral Small release is `2507`, so a card headed 2508 would name a model the pinned repo does
     * not contain and no Hub search would find. A display name that cannot be downloaded is worse
     * than an off-copy one.
     */
    name: "devstral-small-2507",
    org: "mistralai",
    repoId: "unsloth/Devstral-Small-2507-GGUF",
    quant: "Q4_K_M",
    tags: ["dense", "23.6B", "Q4_K_M"],
    description: "Tuned for agentic coding and shell use. Good tool discipline.",
    downloadLabel: "14.3 GB download",
    contextLabel: "262k context",
    contextMax: 262144,
    sizeBytes: 14.3e9,
    layers: 40,
  },
];

export function modelByName(name: string | null): OnboardingModel | null {
  return ONBOARDING_MODELS.find((model) => model.name === name) ?? null;
}

/** §3.6's repo card, holding only what a real detection pass produced. */
export interface RepoDetection {
  isRepo: boolean;
  /** `null` when the folder is not a repo, or on a detached HEAD. */
  branch: string | null;
  /** `null` when nothing was read; `true`/`false` are `git status` verdicts. */
  clean: boolean | null;
  /** Marker files found at the top level. Ordered as the export orders its chips. */
  stack: readonly string[];
}

/**
 * §3.6: "Detected … stack chips … built from a real detection pass."
 *
 * A top-level marker scan, which is what a detection pass is: one `fs_list_dir` at depth 1 and a
 * lookup table. Deliberately not a recursive walk — the export's "1,284 files · 3 packages" would
 * need one, and it is not worth several seconds of I/O on the step whose whole promise is that the
 * folder is only *read*.
 */
const STACK_MARKERS: readonly { file: string; label: string }[] = [
  { file: "tsconfig.json", label: "TypeScript" },
  { file: "pnpm-workspace.yaml", label: "pnpm" },
  { file: "pnpm-lock.yaml", label: "pnpm" },
  { file: "package-lock.json", label: "npm" },
  { file: "yarn.lock", label: "Yarn" },
  { file: "Cargo.toml", label: "Rust" },
  { file: "pyproject.toml", label: "Python" },
  { file: "go.mod", label: "Go" },
  { file: "vitest.config.ts", label: "Vitest" },
  { file: "eslint.config.js", label: "ESLint" },
  { file: "tailwind.config.ts", label: "Tailwind" },
];

export function detectStack(entries: readonly { name: string }[]): string[] {
  const names = new Set(entries.map((entry) => entry.name));
  const out: string[] = [];
  for (const marker of STACK_MARKERS) {
    if (names.has(marker.file) && !out.includes(marker.label)) out.push(marker.label);
  }
  return out;
}

/** What §3.5's card collects, and what a `LocalModel` gets on finish. */
export interface Tuning {
  gpuLayers: number;
  contextTokens: number;
  threads: number;
  flashAttention: boolean;
  /** Not editable in setup; residency is managed by the native model pool. */
  keepResident: boolean;
  /** Not editable in setup; existing cache precision is preserved for Settings → Hardware. */
  quantizeKvCache: boolean;
}

export interface OnboardingState {
  step: OnboardingStep;

  hardware: HardwareProfile | null;
  hardwareState: "idle" | "probing" | "ready" | "unavailable";
  runtime: RuntimeBackend;

  modelName: string | null;
  /**
   * A `.gguf` the user already has, chosen with the native file picker — §3.3's missing third option.
   *
   * The step offered three catalogue cards and nothing else, so a user with weights on disk (or on a
   * machine that cannot reach Hugging Face at all — see Privacy's catalog switch, off by default) had no way
   * through onboarding except "Skip for now". This is the path they picked; it is mutually exclusive with
   * `modelName`, because a run loads one file.
   */
  localPath: string | null;
  /** The guardrail's verdict on `localPath`, so the step can warn without refusing. */
  localFit: HardwareFit | null;

  download: DownloadProgress | null;
  downloadId: string | null;
  downloadError: string | null;
  downloadStarting: boolean;

  tuning: Tuning;

  workspacePath: string;
  repo: RepoDetection | null;
  repoState: "idle" | "detecting" | "ready" | "error";
  workspaceError: string | null;
  worktreePerSession: boolean;
  /** The one folder that has a producer: Desktop_Core's persisted `workspace_root`. */
  recents: readonly string[];

  runMode: RunMode;

  finished: boolean;
  finishState: "idle" | "loading" | "verifying" | "saving" | "failed";
  finishError: string | null;
  inferenceVerified: boolean;
  verifiedBackend: string | null;
}

/**
 * The default tuning.
 *
 * Layers start at zero until hardware is probed or a GPU runtime is selected. Threads follow
 * `navigator.hardwareConcurrency`; the native loader validates the final tuning.
 */
function initialTuning(): Tuning {
  const cores = typeof navigator === "undefined" ? 8 : navigator.hardwareConcurrency;
  return {
    gpuLayers: 0,
    contextTokens: 32768,
    threads: Math.max(1, Math.min(32, Math.round((cores || 8) * 0.75))),
    flashAttention: true,
    keepResident: true,
    quantizeKvCache: false,
  };
}

function initialState(): OnboardingState {
  return {
    step: ONBOARDING_STEPS[0]!,
    hardware: null,
    hardwareState: "idle",
    runtime: "cpu",
    modelName: ONBOARDING_MODELS[0]!.name,
    localPath: null,
    localFit: null,
    download: null,
    downloadId: null,
    downloadError: null,
    downloadStarting: false,
    tuning: initialTuning(),
    workspacePath: "",
    repo: null,
    repoState: "idle",
    workspaceError: null,
    worktreePerSession: true,
    recents: [],
    runMode: "allowlist",
    finished: false,
    finishState: "idle",
    finishError: null,
    inferenceVerified: false,
    verifiedBackend: null,
  };
}

/* ── The draft blob (§3.0: "refresh keeps progress") ───────────────────────── */

export const DRAFT_KEY = "zoc.onboarding";

/** The repo's own storage guard: Vitest's `localStorage` is a bare object with no methods. */
function storage(): Storage | null {
  if (typeof localStorage === "undefined" || localStorage === null) return null;
  if (typeof localStorage.getItem !== "function" || typeof localStorage.setItem !== "function") {
    return null;
  }
  return localStorage;
}

/** Only the decisions. Readings are re-taken, never restored. */
interface Draft {
  step: OnboardingStep;
  runtime: RuntimeBackend;
  modelName: string | null;
  localPath: string | null;
  tuning: Tuning;
  workspacePath: string;
  worktreePerSession: boolean;
  runMode: RunMode;
}

function readDraft(): Partial<Draft> {
  const store = storage();
  if (!store) return {};
  try {
    const raw = store.getItem(DRAFT_KEY);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Partial<Draft>) : {};
  } catch {
    return {};
  }
}

function writeDraft(state: OnboardingState): void {
  const store = storage();
  if (!store) return;
  const draft: Draft = {
    step: state.step,
    runtime: state.runtime,
    modelName: state.modelName,
    localPath: state.localPath,
    tuning: state.tuning,
    workspacePath: state.workspacePath,
    worktreePerSession: state.worktreePerSession,
    runMode: state.runMode,
  };
  try {
    store.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    /* quota / private mode — the flow still works, it just will not resume */
  }
}

/**
 * Fold a stored draft over the zero value, validating every field.
 *
 * Exported because "refresh keeps progress" is a claim about *this function*: the round trip is what
 * the acceptance test asserts, and it has to be assertable without a page reload.
 */
export function applyDraft(base: OnboardingState, draft: Partial<Draft>): OnboardingState {
  const step = ONBOARDING_STEPS.find((candidate) => candidate === draft.step);
  const runtime = (["cuda", "rocm", "vulkan", "cpu"] as const).find((r) => r === draft.runtime);
  const runMode = (["ask", "allowlist", "sandboxed", "all"] as const).find(
    (m) => m === draft.runMode,
  );
  const model = modelByName(draft.modelName ?? null);
  const tuning = draft.tuning;
  return {
    ...base,
    step: step ?? base.step,
    runtime: runtime ?? base.runtime,
    // `null` is a real value here — "Skip for now" leaves no model chosen.
    modelName: "modelName" in draft ? (model?.name ?? null) : base.modelName,
    // A path is only restored when it still looks like one: a `.gguf` suffix is the whole contract, and a
    // stale entry for a file that has since been deleted fails at load with the engine's own message.
    localPath:
      typeof draft.localPath === "string" && /\.gguf$/iu.test(draft.localPath.trim())
        ? draft.localPath.trim()
        : null,
    tuning:
      tuning && typeof tuning === "object"
        ? {
            gpuLayers: clampInt(tuning.gpuLayers, 0, model?.layers ?? 99, base.tuning.gpuLayers),
            contextTokens: snapContext(
              clampInt(
                tuning.contextTokens,
                CONTEXT_STEPS[0]!,
                model?.contextMax ?? CONTEXT_STEPS.at(-1)!,
                base.tuning.contextTokens,
              ),
            ),
            threads: clampInt(tuning.threads, 1, 32, base.tuning.threads),
            flashAttention: bool(tuning.flashAttention, base.tuning.flashAttention),
            keepResident: bool(tuning.keepResident, base.tuning.keepResident),
            quantizeKvCache: bool(tuning.quantizeKvCache, base.tuning.quantizeKvCache),
          }
        : base.tuning,
    workspacePath: typeof draft.workspacePath === "string" ? draft.workspacePath : "",
    worktreePerSession: bool(draft.worktreePerSession, base.worktreePerSession),
    runMode: runMode ?? base.runMode,
  };
}

function clampInt(value: unknown, low: number, high: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(high, Math.max(low, Math.round(value)));
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/* ── The store ─────────────────────────────────────────────────────────────── */

export interface OnboardingActions {
  goTo(step: OnboardingStep): void;
  setRuntime(runtime: RuntimeBackend): void;
  chooseModel(name: string | null): void;
  /** §3.3's "use a model I already have": the native picker, then the fit check for the chosen file. */
  chooseLocalModel(): Promise<void>;
  patchTuning(patch: Partial<Tuning>): void;
  setWorktreePerSession(on: boolean): void;
  chooseRunMode(mode: RunMode): void;
  /** §3.2: the probe, whose result is never persisted. */
  probe(): Promise<void>;
  /** §3.6: commit the root (detection needs it) and read the folder back. */
  chooseWorkspace(path: string): Promise<void>;
  /** §3.4: resolve the repo's file, then start the real download. */
  beginDownload(): Promise<void>;
  /**
   * §3.4's pause button.
   *
   * There is no pause command — `next_download_state` has a `PauseRequested` event but
   * `model_catalog.rs` exposes no `#[command]` that sends it. What it does expose is a cancel that
   * leaves the `.part` on disk (only `discard_paused` deletes one), and a resume that picks it up. So
   * pause *is* cancel; the difference from {@link cancelActiveDownload} is only that the card stays on
   * screen, holding the repo id and filename that {@link resumeActiveDownload} needs.
   */
  pauseDownload(): Promise<void>;
  /** §3.4's Retry, "resuming from the last shard" — the `.part` a cancel left behind. */
  resumeActiveDownload(): Promise<void>;
  cancelActiveDownload(): Promise<void>;
  /** §3.8: hand every draft value to its real owner. */
  finish(): Promise<boolean>;
  finishWithoutAI(): Promise<boolean>;
  cancelFinish(): void;
  /** Forget an abandoned run. */
  reset(): void;
}

export const useOnboarding = create<OnboardingState & OnboardingActions>((set, get) => {
  let generation = 0;
  let active: { controller: AbortController; modelId: string | null } | null = null;
  let cleanup: Promise<void> = Promise.resolve();
  const pendingCleanup = new Set<string>();
  const drainCleanup = (modelId?: string): Promise<void> => {
    if (modelId) pendingCleanup.add(modelId);
    // Failed cancellations remain queued. A retry must stop the prior request before
    // starting another load, even when that request has the same model identity.
    cleanup = cleanup
      .catch(() => undefined)
      .then(async () => {
        for (const pending of pendingCleanup) {
          await cancelSetupModel(pending);
          pendingCleanup.delete(pending);
        }
      });
    return cleanup;
  };
  const invalidate = () => {
    generation += 1;
    const previous = active;
    active = null;
    previous?.controller.abort(new Error("Setup was cancelled."));
    if (previous?.modelId) {
      const modelId = previous.modelId;
      // A new load waits for cancellation to finish, so a delayed unload cannot
      // cancel the new attempt at the same model.
      void drainCleanup(modelId).catch(() => undefined);
    }
    set({
      finishState: "idle",
      finishError: null,
      inferenceVerified: false,
      verifiedBackend: null,
    });
  };
  /** Every mutation persists, because §3.0's "refresh keeps progress" has no other hook. */
  const commit = (patch: Partial<OnboardingState>): void => {
    if (active) invalidate();
    else generation += 1;
    set(patch);
    writeDraft(get());
  };

  return {
    ...applyDraft(initialState(), readDraft()),

    goTo(step) {
      commit({ step, finished: false });
    },

    setRuntime(runtime) {
      // CPU-only means no offload, and leaving 48 layers on the slider would make the estimate
      // claim VRAM that a CPU build never takes.
      const tuning =
        runtime === "cpu"
          ? { ...get().tuning, gpuLayers: 0 }
          : get().tuning.gpuLayers === 0
            ? { ...get().tuning, gpuLayers: modelByName(get().modelName)?.layers ?? 0 }
            : get().tuning;
      commit({ runtime, tuning });
    },

    async chooseLocalModel() {
      if (active) invalidate();
      const mine = ++generation;
      const picked = await pickGgufFile(get().workspacePath || null);
      if (picked === null || generation !== mine) return;
      /* The two are exclusive: choosing a file clears the catalogue selection, so the CTA and `finish()`
       * cannot disagree about which weights this machine is going to load. The tuning maxima are left alone
       * — a GGUF's layer count is not readable before it is loaded, so the slider keeps its own ceiling and
       * `llama-server` clamps an over-large `-ngl` itself. */
      commit({ localPath: picked, modelName: null });
      const fitGeneration = generation;
      // The same guardrail the picker uses, on the file the user just chose. Advisory: a `tight` verdict is
      // still loadable, and refusing here would override a decision the user made deliberately.
      const fit = await localModelHardwareFit(picked, get().tuning.gpuLayers);
      if (generation === fitGeneration && get().localPath === picked) set({ localFit: fit });
    },

    chooseModel(name) {
      const model = modelByName(name);
      commit({
        modelName: model?.name ?? null,
        // Picking from the catalogue drops a manual file, for the same exclusivity reason.
        localPath: null,
        // Both sliders' maxima just changed; a value above either would render off its track, and a
        // context above the model's own would be an `--ctx-size` llama-server refuses.
        tuning: model
          ? {
              ...get().tuning,
              gpuLayers: Math.min(get().tuning.gpuLayers, model.layers),
              contextTokens: snapContext(Math.min(get().tuning.contextTokens, model.contextMax)),
            }
          : get().tuning,
      });
    },

    patchTuning(patch) {
      commit({ tuning: { ...get().tuning, ...patch } });
    },

    setWorktreePerSession(on) {
      commit({ worktreePerSession: on });
    },

    chooseRunMode(runMode) {
      commit({ runMode });
    },

    async probe() {
      if (get().hardwareState === "probing") return;
      if (active) invalidate();
      const mine = ++generation;
      set({ hardwareState: "probing" });
      const hardware = await probeHardware();
      if (generation !== mine) {
        set({ hardwareState: "idle" });
        return;
      }
      /* The recommendation is the probe's, not a default. This used to preselect CUDA for everyone and only
       * move to CPU when no VRAM was found — so an AMD machine was offered NVIDIA's runtime and told it was
       * "detected, not guessed". `recommendedRuntime` reads the bound driver, so amdgpu gets a Vulkan candidate, nvidia
       * gets CUDA, anything else with a card gets Vulkan, and no card gets CPU. */
      const runtime = recommendedRuntime(hardware);
      set({
        hardware,
        hardwareState: hardware === null ? "unavailable" : "ready",
        // Only when the probe answered: outside the desktop shell the user picks by hand, and overwriting
        // their pick with `cpu` on every mount would fight them.
        ...(hardware === null
          ? {}
          : {
              runtime,
              tuning: {
                ...get().tuning,
                gpuLayers:
                  runtime === "cpu"
                    ? 0
                    : (modelByName(get().modelName)?.layers ?? get().tuning.gpuLayers),
              },
            }),
      });
      if (runtime === "cpu" && hardware !== null) get().patchTuning({ gpuLayers: 0 });
    },

    async chooseWorkspace(path) {
      const trimmed = path.trim().replace(/[/\\]+$/, "") || path.trim();
      const changed = trimmed !== get().workspacePath;
      commit({ workspacePath: trimmed, repo: null, repoState: "detecting", workspaceError: null });
      const mine = generation;
      try {
        await acceptSetupWorkspace(trimmed);
        if (generation !== mine) return;
        const [status, entries] = await Promise.all([isTauri() ? gitStatus() : null, fsListDir(trimmed, 1)]);
        if (generation !== mine) return;
        const dirty = status === null ? null : status.staged.length + status.unstaged.length + status.untracked.length > 0;
        set({
          repoState: "ready",
          ...(changed ? { worktreePerSession: getSetting(NEW_SESSION_WORKTREE_KEY) !== false } : {}),
          repo: {
            isRepo: status?.is_repo ?? false,
            branch: status?.branch ?? null,
            clean: dirty === null ? null : !dirty,
            stack: detectStack(entries),
          },
        });
        writeDraft(get());
      } catch (error) {
        if (generation === mine) set({ repoState: "error", workspaceError: describeFailure(error) });
      }
    },

    async beginDownload() {
      const model = modelByName(get().modelName);
      if (!model || get().downloadStarting || get().downloadId !== null) return;
      set({ downloadStarting: true, downloadError: null });
      try {
        // Pressing a button labelled "Download" is the consent for the one outbound request this
        // app makes. `catalog_enabled` defaults to false precisely so that it takes a decision.
        const config = await desktopConfigGet();
        if (config.catalog_enabled !== true) {
          await desktopConfigSet({ ...config, catalog_enabled: true });
        }
        const file = await resolveModelFile(model);
        if (file === null) {
          set({
            downloadStarting: false,
            downloadError: `No single-file ${model.quant} build in ${model.repoId}. Pick one in Settings → Models.`,
          });
          return;
        }
        const downloadId = await startDownload(file.repo_id, file.filename, file.size_bytes);
        set({ downloadId, downloadStarting: false });
      } catch (error) {
        set({ downloadStarting: false, downloadError: describeFailure(error) });
      }
    },

    async pauseDownload() {
      const downloadId = get().downloadId;
      if (downloadId === null) return;
      await cancelDownload(downloadId);
    },

    async resumeActiveDownload() {
      const download = get().download;
      // Nothing partial to resume from — a Retry before the first progress event ever arrived is
      // just the download starting again, so hand it back to the one function that can.
      if (!download) {
        set({ downloadId: null, downloadError: null });
        await get().beginDownload();
        return;
      }
      set({ downloadError: null });
      try {
        const downloadId = await resumeDownload(download.repo_id, download.filename);
        set({ downloadId });
      } catch (error) {
        set({ downloadError: describeFailure(error) });
      }
    },

    async cancelActiveDownload() {
      const downloadId = get().downloadId;
      if (downloadId === null) return;
      await cancelDownload(downloadId);
      // The `.part` is deliberately left on disk: only `discard_paused` deletes one, and throwing
      // away several gigabytes the user already fetched is not what dismissing a card means. It
      // surfaces in Settings → Models as resumable.
      set({ downloadId: null, download: null, downloadError: null });
    },

    async finish() {
      if (active) return false;
      const mine = ++generation;
      const controller = new AbortController();
      active = { controller, modelId: null };
      const check = () => {
        controller.signal.throwIfAborted();
        if (generation !== mine) throw new Error("Setup was superseded.");
      };
      const state = get();
      const model = modelByName(state.modelName);
      set({
        finished: false,
        finishState: "loading",
        finishError: null,
        inferenceVerified: false,
        verifiedBackend: null,
      });

      /* Two ways to arrive with weights, and both persist the same `LocalModel` record:
       *
       *   - the catalogue card, whose file `beginDownload` fetched — `download.path` is where it landed;
       *   - a `.gguf` the user picked off their own disk, which needs no download at all.
       *
       * The manual path is the one that used to be impossible: with the catalogue unreachable (Privacy's
       * `catalog_enabled` is off by default) the only way through this step was "Skip for now", which left a
       * configured machine with no model. */
      const weights =
        state.localPath !== null
          ? { name: localModelName(state.localPath), path: state.localPath }
          : model && state.download?.state === "complete" && state.download.path
            ? {
                /* `catalogModelName` rather than the card's own name — `lib/model-catalog-register.ts`,
                 * which was written for exactly this and had no caller. Two things it fixes: the quant
                 * belongs in the picker's label (two quantizations of one model are otherwise the same
                 * row), and a shard set's first file is `…-00001-of-00003.gguf`, which is not a name. The
                 * quant comes from the downloaded filename when it encodes one, and from the card
                 * otherwise. */
                name: catalogModelName(
                  model.repoId,
                  quantFromFilename(state.download.filename ?? "") ?? model.quant,
                ),
                path: state.download.path,
              }
            : null;
      try {
        if (!weights)
          throw new Error("Choose a local GGUF or finish its download, or continue without AI.");
        if (!isTauri())
          throw new Error(
            "Local model setup needs the desktop app. You can continue without AI in this preview.",
          );
        await drainCleanup();
        check();
        const models = mergeModel(loadLocalModels(), state, weights.name, weights.path);
        const record = models.find((entry) => entry.id === makeModelId(weights.path))!;
        const ngl = state.runtime === "cpu" ? 0 : (record.n_gpu_layers ?? state.tuning.gpuLayers);
        const devices = await llamacppDevices();
        check();
        if (
          ngl > 0 &&
          state.runtime !== "cpu" &&
          !devices?.some((device) => device.name.toLowerCase().startsWith(state.runtime))
        ) {
          throw new Error(
            `The selected engine cannot use ${RUNTIME_LABEL[state.runtime]}. Choose CPU only or install a compatible engine in Settings → Runtime.`,
          );
        }
        active!.modelId = record.id;
        const status = await llamacppLoad(
          record.id,
          record.path,
          ngl,
          record.n_ctx,
          record.n_threads,
          record.n_batch,
          record.flash_attn,
          record.temperature,
          record.top_p,
          record.top_k,
          record.repeat_penalty,
          record.max_tokens,
          record.host,
          record.port,
          record.readiness_deadline_secs,
          record.devices,
          record.kv_offload,
          record.n_cpu_moe,
          record.kv_cache_type,
          record.jinja,
        );
        check();
        if (status.loaded_model_id !== record.id || status.loaded_model_path !== record.path)
          throw new Error("The local engine returned a different model. Retry setup.");
        set({ finishState: "verifying" });
        await verifyLocalInference(status, controller.signal);
        check();
        set({ finishState: "saving" });
        await persistLocalModels(models);
        check();
        const written = await localModelsGet();
        check();
        if (
          !Array.isArray(written) ||
          !written.some((entry) => {
            const saved = entry as Partial<LocalModel>;
            return (
              saved.id === record.id &&
              saved.path === record.path &&
              saved.n_gpu_layers === record.n_gpu_layers &&
              saved.n_ctx === record.n_ctx
            );
          })
        )
          throw new Error("The model configuration could not be saved. Retry setup.");
        if (state.workspacePath) {
          await acceptSetupWorkspace(state.workspacePath);
          check();
          await saveSetupWorktreePreference(state);
        }
        const { useApp } = await import("@/lib/store");
        check();
        setTrustWorkspace(state.workspacePath || null);
        setTrust("trusted");
        setRunMode(state.runMode);
        useApp.setState({
          selectedModel: { provider: "llamacpp", model: record.id },
          llamaCppStatus: status,
        });
        active = null;
        setSetting("user", ONBOARDED_KEY, true);
        commit({
          finished: true,
          finishState: "idle",
          inferenceVerified: true,
          verifiedBackend:
            status.n_gpu_layers === 0 || status.gpu_offload_unsupported
              ? "CPU"
              : status.n_gpu_layers !== null && status.n_gpu_layers > 0
                ? RUNTIME_LABEL[state.runtime]
                : "the local engine",
        });
        return true;
      } catch (error) {
        if (generation === mine) {
          const loaded = active?.modelId;
          active = null;
          if (loaded) void drainCleanup(loaded).catch(() => undefined);
          set({
            finishState: "failed",
            finishError: describeFailure(error),
            inferenceVerified: false,
          });
        }
        return false;
      }
    },

    cancelFinish() {
      if (active) invalidate();
    },

    async finishWithoutAI() {
      invalidate();
      const mine = generation;
      const controller = new AbortController();
      active = { controller, modelId: null };
      const check = () => {
        controller.signal.throwIfAborted();
        if (generation !== mine) throw new Error("Setup was superseded.");
      };
      const state = get();
      set({ finished: false, finishState: "saving", finishError: null });
      try {
        await drainCleanup();
        check();
        if (state.workspacePath) {
          await acceptSetupWorkspace(state.workspacePath);
          check();
          await saveSetupWorktreePreference(state);
        }
        check();
        const { useApp } = await import("@/lib/store");
        check();
        setTrustWorkspace(state.workspacePath || null);
        setTrust("trusted");
        setRunMode(state.runMode);
        useApp.setState({
          selectedModel: { provider: "llamacpp", model: "" },
          llamaCppStatus: null,
        });
        active = null;
        setSetting("user", ONBOARDED_KEY, true);
        commit({
          finished: true,
          finishState: "idle",
          inferenceVerified: false,
          verifiedBackend: null,
        });
        return true;
      } catch (error) {
        if (generation === mine) {
          active = null;
          set({ finishState: "failed", finishError: describeFailure(error) });
        }
        return false;
      }
    },

    reset() {
      invalidate();
      storage()?.removeItem?.(DRAFT_KEY);
      set(initialState());
    },
  };
});

async function acceptSetupWorkspace(path: string): Promise<void> {
  const desktop = isTauri();
  const previous = desktop ? (await desktopConfigGet())?.workspace_root : null;
  if (desktop) await flushSettings();
  if (!(await setWorkspaceRoot(path))) throw new Error("Could not open that workspace. Choose a folder or retry.");
  if (desktop && previous !== path) await reloadWorkspaceScope(true);
}

async function saveSetupWorktreePreference(state: OnboardingState): Promise<void> {
  if (!isTauri() || !state.repo?.isRepo) return;
  setSetting("workspace", NEW_SESSION_WORKTREE_KEY, state.worktreePerSession);
  await flushSettings();
}

/**
 * A display name for a manually picked file: its basename without the `.gguf`.
 *
 * The filename is what the user recognises — it is what they navigated to — and it is what
 * `llamacpp_status` will report back as the resident model. Deriving a prettier name would mean guessing at
 * a naming convention Hugging Face does not enforce.
 */
export function localModelName(path: string): string {
  const base = path.split(/[/\\]/u).filter(Boolean).pop() ?? path;
  return base.replace(/\.gguf$/iu, "");
}

/** The registry key §3.0 persists on finish, and `App.tsx` gates the shell on. */
export const ONBOARDED_KEY = "app.onboarded";

/**
 * The first-run gate — §3.0 and §3.8, as one readable value.
 *
 * Two inputs because they answer two different questions: `app.onboarded` is whether this machine has
 * been set up, and an `/onboarding/...` route is whether the user asked for the flow anyway — "every
 * step is reachable by URL" has to keep working after setup, for §3.8's "rerun this setup".
 *
 * Here rather than inline in `App.tsx` so the key and the rule that reads it sit together, and so the
 * gate is assertable without mounting the whole shell. Pass it to `useSyncExternalStore` with
 * `subscribeSettings` and finishing the flow flips it on the beat `setSetting` lands.
 */
export function showsOnboarding(route: string): boolean {
  return getSetting(ONBOARDED_KEY) !== true || stepFromRoute(route) !== null;
}

/**
 * A thrown value turned into a sentence for the download card.
 *
 * Two producers, so two describers. The Rust side rejects with a `CatalogError` union, which
 * `describeCatalogError` renders and which carries no paths by construction; anything failing between
 * here and there is an ordinary JS throw, and `normalizeError` is the repo's own redacting path for
 * those. A bare cast to `CatalogError` would have printed `undefined` for the second kind.
 */
function describeFailure(error: unknown): string {
  return isCatalogError(error)
    ? describeCatalogError(error)
    : formatUserError(normalizeError(error));
}

/**
 * The `LocalModel` record the tuning becomes.
 *
 * Setup does not edit residency or cache precision. The pool manages residency, and existing
 * cache, MoE, device and template settings survive a wizard rerun.
 */
export function mergeModel(
  existing: readonly LocalModel[],
  state: Pick<OnboardingState, "tuning"> & Partial<Pick<OnboardingState, "runtime">>,
  /** The display name. A catalogue card's own name, or the filename for a manually picked `.gguf`. */
  name: string,
  path: string,
): LocalModel[] {
  const next: LocalModel = {
    ...existing.find((entry) => entry.id === makeModelId(path)),
    id: makeModelId(path),
    name,
    path,
    n_gpu_layers: state.runtime === "cpu" ? 0 : state.tuning.gpuLayers,
    n_ctx: state.tuning.contextTokens,
    n_threads: state.tuning.threads,
    n_batch: DEFAULT_N_BATCH,
    flash_attn: state.tuning.flashAttention,
  };
  return [...existing.filter((entry) => entry.id !== next.id), next];
}

/**
 * The file to fetch for `model`, pinned repo first and the Hub's own search second.
 *
 * The fallback is not defensive padding: a pinned repo id is a fact about someone else's account,
 * and when it moves the alternative to searching is a first-run flow that cannot download anything.
 */
async function resolveModelFile(model: OnboardingModel): Promise<CatalogFile | null> {
  const pinned = await filesOrNull(model.repoId);
  const direct = pinned && pickCatalogFile(pinned, model.quant);
  if (direct) return direct;

  const hits = await searchCatalog(`${model.name} GGUF`, 3).catch(() => []);
  for (const hit of hits) {
    const files = await filesOrNull(hit.repo_id);
    const found = files && pickCatalogFile(files, model.quant);
    if (found) return found;
  }
  return null;
}

async function filesOrNull(repoId: string): Promise<CatalogFile[] | null> {
  try {
    return await repoFiles(repoId);
  } catch {
    return null;
  }
}

/**
 * Subscribe the store to `modelcatalog://download-progress`.
 *
 * Outside the store because it is one listener for the app's lifetime rather than per render, and
 * `subscribeDownloadProgress` returns a no-op unsubscribe outside Tauri — so the flow mounts the
 * same way in a browser, with a download that simply never progresses.
 */
export async function watchDownloadProgress(): Promise<() => void> {
  return subscribeDownloadProgress((progress) => {
    const { downloadId } = useOnboarding.getState();
    if (downloadId !== null && progress.download_id !== downloadId) return;
    useOnboarding.setState({
      download: progress,
      downloadId: progress.download_id,
      downloadError: progress.error,
    });
  });
}

/* ── Derived copy (§3.2, §3.3, §3.5) ───────────────────────────────────────── */

/** VRAM in bytes, or `null` when the probe could not read a card. */
export function vramBytes(hardware: HardwareProfile | null): number | null {
  const gb = hardware?.gpu_memory_gb ?? null;
  return gb === null ? null : gb * 1024 * 1024 * 1024;
}

/**
 * §3.3's third meta cell, and §3.2's sub-headline number.
 *
 * The export hardcodes "fits in 12 GB VRAM" on all three cards. The card in this machine is whatever
 * the probe read, so the figure is substituted — and when there was no reading the chip says so
 * rather than claiming a fit nobody checked.
 */
export function fitLabel(
  model: OnboardingModel,
  hardware: HardwareProfile | null,
  runtime: RuntimeBackend = "vulkan",
): { text: string; tone: "add" | "warn" | "muted" } {
  const ram = hardware?.system_memory_gb ?? null;
  const cpu = runtime === "cpu";
  const memory = cpu ? (ram === null ? null : ram * 1024 ** 3) : vramBytes(hardware);
  if (!memory || !Number.isFinite(memory)) return { text: "Fit unknown", tone: "muted" };
  const capacity = `${formatBytes(memory)} ${cpu ? "RAM" : "VRAM"}`;
  return model.sizeBytes <= memory
    ? { text: `Model weights fit in ${capacity}`, tone: "add" }
    : { text: `Model weights exceed ${capacity}`, tone: "warn" };
}
