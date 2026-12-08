/**
 * Persisted list of locally-installed llama.cpp `.gguf` weights and the
 * per-task default model assignments.
 *
 * ## Two stores, one of them authoritative — zoc-agent-chat-rebuild R13.6, task 22.1
 *
 * The list now lives in **Desktop_Core config** (`~/.zoc-studio/desktop.json`,
 * through `local_models_get` / `local_models_set`). R13.6 requires the
 * hardware-fit state to come from Desktop_Core, and two stores for one list
 * guarantees they disagree — the picker would offer a model the fit probe has
 * never seen, or hide one it can measure.
 *
 * `localStorage` survives for two jobs and neither of them is durability:
 *
 *   1. **The synchronous snapshot.** `getLocalModelsSnapshot` feeds
 *      `useSyncExternalStore`, which cannot await. Desktop_Core is read once at
 *      boot by {@link hydrateLocalModels} and the answer is cached here.
 *   2. **The browser preview**, which has no Desktop_Core at all.
 *
 * So the ordering rule is: Desktop_Core wins when it answers, the cache answers
 * when it cannot, and a first boot with a `localStorage` list and an empty
 * Desktop_Core list migrates rather than discards (R23.5).
 *
 * The task-default assignments stay in `localStorage`: they are a UI preference,
 * no other process reads them, and nothing about them is a fact about this
 * machine.
 */

import {
  isTauri,
  localModelHardwareFit,
  localModelsGet,
  localModelsSet,
  type HardwareFit,
} from "./tauri-bridge";

export type { HardwareFit };

export interface LocalModel {
  /** Stable id used as the value in selects and the dedup key. */
  id: string;
  /** User-facing display name. */
  name: string;
  /** Absolute path to the `.gguf` file on disk. */
  path: string;
  /**
   * Number of transformer layers to offload to GPU when llama-server loads
   * this model. Higher = more VRAM, faster inference. `99` is the llama.cpp
   * convention for "offload everything". Treated as `99` when missing so
   * pre-existing entries upgrade transparently.
   */
  n_gpu_layers?: number;
  /**
   * Context window in tokens. Surfaced to the memory indicator and
   * passed to llama-server as `--ctx-size`. Treated as
   * `DEFAULT_CONTEXT_WINDOW` (8192) when missing so old localStorage
   * entries keep working — pick a higher value in Settings → Models if
   * the model supports it (e.g. 32768 for Qwen2.5-Coder).
   */
  n_ctx?: number;
  /**
   * Number of CPU threads for computation. Passed to llama-server as
   * `--threads`. Defaults to `DEFAULT_N_THREADS` (8) when missing.
   */
  n_threads?: number;
  /**
   * Logical batch size for prompt processing. Passed to llama-server as
   * `--batch-size`. Defaults to `DEFAULT_N_BATCH` (2048) when missing.
   */
  n_batch?: number;
  /**
   * Enable Flash Attention optimization. Passed to llama-server as
   * `--flash-attn on` when true. Absent → `--flash-attn auto`, which is llama.cpp's own per-backend
   * judgement rather than a refusal: `off` would forbid the feature on a card that supports it.
   *
   * Worth knowing before turning it on: llama.cpp needs flash attention to quantise the **V** half of
   * the KV cache, so `kv_cache_type` below only pays off fully with this enabled — Settings → Hardware's
   * precision row says so on the same page.
   */
  flash_attn?: boolean;
  /**
   * Host address for llama-server to bind. Defaults to `DEFAULT_HOST`
   * ("127.0.0.1") when missing.
   */
  host?: string;
  /**
   * Port to pin llama-server to, or absent for "let the OS choose one"
   * (ui-rebuild UR10.1). A *request*, not a fact: the supervisor allocates
   * another port when a resident model already holds this one, so the port a
   * model actually got is only ever the one on its reported `base_url`.
   */
  port?: number;
  /** Default sampling temperature sent to `/v1/chat/completions`. */
  temperature?: number;
  /** Default nucleus sampling value sent to `/v1/chat/completions`. */
  top_p?: number;
  /** Default top-k sampling value sent to llama-server. */
  top_k?: number;
  /** Default repetition penalty sent to `/v1/chat/completions`. */
  repeat_penalty?: number;
  /** Default completion cap sent as `max_tokens`. */
  max_tokens?: number;
  /**
   * The per-model Readiness_Deadline override, in seconds (R3.4, R3.10). Absent
   * means the 120-second default applies (R3.11). This is the exact key the
   * deadline-expiry error names; 300 suits a 70B Q4 cold load
   * (`RECOMMENDED_LARGE_MODEL_DEADLINE_SECS` in `llama_server.rs`).
   */
  readiness_deadline_secs?: number;
  /**
   * Which accelerators this model offloads to — a comma-separated list of the
   * names `llama-server --list-devices` prints (`Vulkan1`, `ROCm0`), passed
   * straight through as `--device`.
   *
   * Absent means the engine default, which is **not** llama.cpp's own. llama.cpp offloads to every
   * device it finds, and on a machine with an integrated GPU beside a discrete one that is the wrong
   * answer: a 512 MB iGPU is usually device 0, so an unrestricted `-ngl 99` splits layers onto it and
   * the load either fails on its VRAM or crawls. `default_devices` in `llama_server.rs` narrows the
   * default to the cards that can hold a share, and {@link defaultDeviceNames} is the renderer's copy of
   * that rule so the toggles show what the load will actually do. Settings → Hardware writes this per
   * device when the user overrides it.
   *
   * A stale list no longer reaches the engine. `reconcile_devices` in `llama_server.rs` filters this
   * against what `--list-devices` actually enumerates before the load, so swapping an installed build
   * from ROCm to Vulkan falls back to the narrowed default instead of failing with llama-server's own
   * "invalid device". The probe that makes that possible is cached per resolved binary, so it costs one
   * spawn per engine rather than one per load.
   */
  devices?: string;
  /**
   * Keep this model's KV cache in video memory. Absent → `true`, which is llama.cpp's own default;
   * `false` passes `--no-kv-offload`.
   *
   * The one lever that trades speed for VRAM without touching the weights: a model that fits the card
   * but whose 32k context does not can keep every layer offloaded and hold the cache in system RAM.
   * Settings → Hardware shipped this switch disabled with a tooltip claiming the supervisor took no such
   * flag; `-nkvo` has been in `common/arg.cpp` the whole time.
   */
  kv_offload?: boolean;
  /**
   * Keep the Mixture-of-Experts weights of the first N layers in system RAM (`--n-cpu-moe N`).
   * Absent or `0` = every expert on the accelerator, llama.cpp's own default.
   *
   * Only meaningful for a MoE model, which `ggufMetadata` is what establishes. It is the lever a MoE
   * model has and a dense one does not: attention and the shared tensors stay on the card while the
   * experts — most of the weights, and only a fraction of them active per token — live in RAM.
   *
   * A layer *count*, not a switch, because `--n-cpu-moe <block_count>` is exactly what `--cpu-moe`
   * expands to. So "all of them" needs no sentinel value: the UI passes the model's own depth, which
   * the GGUF header now supplies.
   */
  n_cpu_moe?: number;
  /**
   * KV cache element type for both halves (`--cache-type-k` / `--cache-type-v`). Absent → `f16`,
   * llama.cpp's own default.
   *
   * The cheapest context the app has to sell: `q8_0` halves the cache for a quality cost most users
   * cannot measure, which on a 12 GB card is the difference between an 8k and a 16k window — and
   * context is what an agent run exhausts first. It is also the only setting that grows the window
   * without touching the weights. Validated against llama.cpp's own list in Rust (`KV_CACHE_TYPES`),
   * not here: it reaches an argv.
   */
  kv_cache_type?: string;
  /**
   * Render the chat template with llama.cpp's jinja engine (`--jinja`). Absent → **true**.
   *
   * Deliberately the opposite of llama.cpp's default. Without it the server substitutes a built-in
   * approximation of the model's template, and a tool-calling model whose template encodes its tool
   * grammar emits calls the agent loop cannot parse. Every modern GGUF ships
   * `tokenizer.chat_template`; the only reason to turn this off is a model whose own template is
   * broken, which is why the field exists at all rather than the flag being unconditional.
   */
  jinja?: boolean;
}

/** The Readiness_Deadline applied when a `LocalModel` carries no override (R3.11). */
export const DEFAULT_READINESS_DEADLINE_SECS = 120;
/** The value the deadline-expiry error recommends for large quantised models. */
export const RECOMMENDED_LARGE_MODEL_DEADLINE_SECS = 300;

/** The effective Readiness_Deadline for a model, in seconds. */
export function readinessDeadlineSecs(model: Pick<LocalModel, "readiness_deadline_secs">): number {
  const override = model.readiness_deadline_secs;
  return typeof override === "number" && override > 0 ? override : DEFAULT_READINESS_DEADLINE_SECS;
}

/** llama.cpp's "offload all layers" sentinel, applied when a LocalModel
 *  doesn't carry an explicit `n_gpu_layers`. */
export const DEFAULT_N_GPU_LAYERS = 99;
/** A useful partial-offload starting point when a model was previously CPU-only or GPU-first. */
export const DEFAULT_HYBRID_GPU_LAYERS = 48;

export type LocalExecutionMode = "cpu" | "hybrid" | "gpu";

/** The persisted layer count is the execution mode; no second setting can drift from it. */
export function localExecutionMode(nGpuLayers?: number): LocalExecutionMode {
  const layers = nGpuLayers ?? DEFAULT_N_GPU_LAYERS;
  if (layers === 0) return "cpu";
  return layers >= DEFAULT_N_GPU_LAYERS ? "gpu" : "hybrid";
}

/** Map the three UI choices back to the single value llama.cpp already consumes. */
export function gpuLayersForExecutionMode(mode: LocalExecutionMode, current?: number): number {
  if (mode === "cpu") return 0;
  if (mode === "gpu") return DEFAULT_N_GPU_LAYERS;
  return current !== undefined && current > 0 && current < DEFAULT_N_GPU_LAYERS
    ? current
    : DEFAULT_HYBRID_GPU_LAYERS;
}

/**
 * Is `name` one of the devices this model offloads to?
 *
 * An absent list means the engine's *default*, which is not the same as "every device" — see
 * {@link defaultDeviceNames}. The engine list is passed in rather than the caller doing the resolution,
 * because a toggle that disagreed with the load about what "unconfigured" means is the exact bug this
 * pair exists to close.
 */
export function deviceEnabled(
  devices: string | undefined,
  engine: readonly DeviceLike[],
  name: string,
): boolean {
  return enabledDeviceNames(devices, engine).includes(name);
}

/** The fields this module needs off an `EngineDevice`. */
export interface DeviceLike {
  readonly name: string;
  readonly total_mib: number | null;
}

/**
 * A device smaller than this fraction of the biggest one is not a card anybody chose to infer on.
 *
 * Mirrors `DEVICE_MIN_SHARE` in `apps/desktop/src/llama_server.rs`, which is where the same number
 * decides the `--device` list an unconfigured load actually gets. Two copies of one constant is a real
 * cost; the alternative is a probe round-trip to render a toggle, and the toggle has to agree with the
 * load or it is lying about what will happen.
 */
export const DEVICE_MIN_SHARE = 0.25;

/**
 * The devices an unconfigured model offloads to — every card that can hold a real share of the weights.
 *
 * llama.cpp's own default is *every* device it enumerates, in PCI order, which is wrong on any machine
 * with an integrated GPU beside a discrete one: a 512 MB Raphael iGPU is `Vulkan0` and a 12 GB RX 7800
 * XT is `Vulkan1`, so `-ngl 99` with no list puts a share of the weights where it cannot fit and the
 * load fails or crawls. A card with no memory reading is kept — it cannot be judged, and dropping a
 * working GPU over a missing byte count is the opposite of the point.
 */
export function defaultDeviceNames(engine: readonly DeviceLike[]): string[] {
  const every = engine.map((device) => device.name);
  const largest = Math.max(0, ...engine.map((device) => device.total_mib ?? 0));
  if (largest === 0) return every;
  const floor = largest * DEVICE_MIN_SHARE;
  const kept = engine
    .filter((device) => device.total_mib === null || device.total_mib >= floor)
    .map((device) => device.name);
  return kept.length === 0 ? every : kept;
}

/** The devices this model will actually be handed: its own list, or the default when it has none. */
export function enabledDeviceNames(
  devices: string | undefined,
  engine: readonly DeviceLike[],
): string[] {
  if (devices === undefined) return defaultDeviceNames(engine);
  const chosen = splitDevices(devices);
  const kept = engine.map((device) => device.name).filter((name) => chosen.includes(name));
  // A wholly stale list — every name renamed by an engine swap — is left as it stands rather than
  // silently becoming the default, which is the ceiling `LocalModel.devices` documents.
  return kept.length === 0 ? chosen : kept;
}

/**
 * The `--device` value after flipping one device on or off, or `undefined` for "the engine default".
 *
 * The result is filtered through the engine's own list, in its own order: the flag is positional to
 * nothing but it is read by a human on the Runtime page, and a list that reordered itself on every
 * click would be unreadable. It also drops a name the current engine no longer enumerates, which is
 * what happens when a build is swapped from ROCm to Vulkan.
 *
 * Collapsing to `undefined` when the result *is* the default is what keeps "I changed nothing" and "I
 * turned the small card back off" the same stored state. Turning every device on, including one the
 * default excludes, stores the explicit list — otherwise `undefined` would quietly drop the iGPU the
 * user had just asked for.
 *
 * Turning the last device off is a no-op rather than an empty list: `--device` with nothing in it is
 * not a thing llama.cpp accepts, and "no accelerators" is already the CPU execution mode
 * (`n_gpu_layers: 0` → `--device none`). The UI disables that toggle too; this is the guard that does
 * not depend on it.
 */
export function devicesAfterToggle(
  devices: string | undefined,
  engine: readonly DeviceLike[],
  name: string,
  on: boolean,
): string | undefined {
  const enabled = new Set(enabledDeviceNames(devices, engine));
  if (on) enabled.add(name);
  else enabled.delete(name);
  const kept = engine.map((device) => device.name).filter((device) => enabled.has(device));
  if (kept.length === 0) return devices;
  const fallback = defaultDeviceNames(engine);
  return kept.length === fallback.length && kept.every((device, i) => device === fallback[i])
    ? undefined
    : kept.join(",");
}

function splitDevices(devices: string): string[] {
  return devices
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Default context window when a `LocalModel` doesn't pin one. Most
 *  llama.cpp builds default to 4096–8192 unless the user opts higher. */
export const DEFAULT_CONTEXT_WINDOW = 8192;
export const DEFAULT_N_THREADS = 8;
export const DEFAULT_N_BATCH = 2048;
/**
 * What an absent {@link LocalModel.flash_attn} means.
 *
 * `false` here does **not** reach llama.cpp as `off` — `build_server_args` sends `--flash-attn auto`,
 * so the engine decides per backend. The distinction matters because the flag is not a boolean in
 * current llama.cpp: it is `[on|off|auto]`, and a bare `--flash-attn` consumes the next argument as its
 * value, which is how every load with it enabled used to fail before it started.
 */
export const DEFAULT_FLASH_ATTN = false;
/** llama.cpp keeps the KV cache on the card unless told otherwise, and so does this. */
export const DEFAULT_KV_OFFLOAD = true;

/** llama.cpp's own KV element type, and what an absent {@link LocalModel.kv_cache_type} means. */
export const DEFAULT_KV_CACHE_TYPE = "f16";

/**
 * The KV cache types worth putting in front of a user, cheapest context last.
 *
 * A subset of llama.cpp's nine (`KV_CACHE_TYPES` in `llama_server.rs` holds the full list, because it
 * is the validator). `f32` is omitted — it doubles the cache to buy precision nobody generating text
 * can perceive — and so are `bf16` (same size as `f16`), `q4_1`, `q5_0` and `iq4_nl`, which sit
 * between these rungs without giving a user a reason to choose one over its neighbour. A dropdown of
 * nine near-identical options is a dropdown nobody reads.
 *
 * `halves` is how many times smaller than `f16` the cache is — the number the row turns into "roughly
 * 1/2 the context memory". Approximate by design: the real ratio moves with head dimensions.
 */
export const KV_CACHE_CHOICES = [
  { value: "f16", label: "f16 — full precision (default)", halves: 1 },
  { value: "q8_0", label: "q8_0 — half the cache", halves: 2 },
  { value: "q5_1", label: "q5_1 — ~⅓ the cache", halves: 3 },
  { value: "q4_0", label: "q4_0 — a quarter the cache", halves: 4 },
] as const;

export const DEFAULT_HOST = "127.0.0.1";
/**
 * The port the Add-model form seeds, and what a browser preview assumes for a
 * hand-started llama-server. Not what an unpinned model gets: UR10.1 asks the OS
 * for that, so nothing may derive an endpoint from this value.
 */
export const DEFAULT_PORT = 8080;
export const DEFAULT_TEMPERATURE = 0.2;
export const DEFAULT_TOP_P = 0.95;
export const DEFAULT_TOP_K = 40;
export const DEFAULT_REPEAT_PENALTY = 1.1;
export const DEFAULT_MAX_TOKENS = 4096;

const MODELS_KEY = "zoc-studio.local-models.v1";

// Pub/sub so other surfaces (e.g. the right-panel ModelPicker) can react
// when the Settings page adds or removes a local model. localStorage only
// fires `storage` events in *other* tabs, so we publish manually too.
const modelListeners = new Set<() => void>();

export function subscribeLocalModels(cb: () => void): () => void {
  modelListeners.add(cb);
  if (typeof window !== "undefined") {
    const onStorage = (e: StorageEvent) => {
      if (e.key === MODELS_KEY) {
        cachedModels = readModels();
        cb();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      modelListeners.delete(cb);
      window.removeEventListener("storage", onStorage);
    };
  }
  return () => {
    modelListeners.delete(cb);
  };
}

function emitLocalModelsChanged(): void {
  for (const cb of modelListeners) cb();
}

function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function storage(): Storage | null {
  if (typeof localStorage === "undefined") return null;
  if (typeof localStorage.getItem !== "function" || typeof localStorage.setItem !== "function") {
    return null;
  }
  return localStorage;
}

// Cached snapshot so `useSyncExternalStore` gets a stable reference between
// reads — re-parsing localStorage on every call would return a new array
// each time and crash the consumer with "getSnapshot should be cached".
let cachedModels: LocalModel[] | null = null;

function readModels(): LocalModel[] {
  const store = storage();
  if (!store) return [];
  return safeParse<LocalModel[]>(store.getItem(MODELS_KEY), []);
}

export function loadLocalModels(): LocalModel[] {
  if (cachedModels === null) cachedModels = readModels();
  return cachedModels;
}

/** Snapshot getter for `useSyncExternalStore`. */
export function getLocalModelsSnapshot(): LocalModel[] {
  return loadLocalModels();
}

export function saveLocalModels(models: LocalModel[]): void {
  cachedModels = models;
  writeCache(models);
  // Durability is Desktop_Core's now (R13.6). Scheduled rather than awaited so
  // the existing synchronous callers — Settings → Models, the onboarding wizard —
  // keep their signature and their optimistic UI, and `localModelsSet` swallows
  // its own failures, so nothing here can reject unhandled. A caller that needs
  // to know the write landed awaits {@link persistLocalModels} instead.
  void localModelsSet(models);
  emitLocalModelsChanged();
}

// ── Desktop_Core-backed persistence (R13.6, R23.5, task 22.1) ──────────────

/**
 * Is this a `LocalModel`? The three fields a row cannot render without.
 *
 * Narrowing at the boundary rather than trusting the file: `desktop.json` is a
 * plain text file a user can edit, and a malformed entry should cost that entry
 * rather than the whole list — which is what an unchecked cast would do the
 * moment a component read `.path` off `undefined`.
 */
export function isLocalModel(value: unknown): value is LocalModel {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<LocalModel>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.name === "string" &&
    typeof candidate.path === "string" &&
    candidate.path.length > 0
  );
}

/**
 * Load the list from Desktop_Core, seeding the synchronous cache.
 *
 * Called once at boot. Three cases, and the third is the one that needs stating:
 *
 * - Desktop_Core has entries → they win, and the cache is replaced.
 * - Not in the desktop shell → the `localStorage` cache stands as-is.
 * - Desktop_Core is empty **and** the cache is not → a pre-22.1 install, whose
 *   models only exist in `localStorage`. They are written up to Desktop_Core
 *   rather than dropped (R23.5): a user who installed a 30 GB model should not
 *   have to find it again because the store moved.
 *
 * An empty answer on both sides is not a migration and not an error; it is a
 * fresh install.
 */
export async function hydrateLocalModels(): Promise<LocalModel[]> {
  if (!isTauri()) return loadLocalModels();

  const raw = await localModelsGet();
  if (raw === null) return loadLocalModels();

  const stored = raw.filter(isLocalModel);
  if (stored.length > 0) {
    cachedModels = stored;
    writeCache(stored);
    emitLocalModelsChanged();
    return stored;
  }

  const shadowed = loadLocalModels();
  if (shadowed.length > 0) {
    await localModelsSet(shadowed);
    return shadowed;
  }

  cachedModels = [];
  writeCache([]);
  return [];
}

/**
 * Write the list to Desktop_Core and await the result.
 *
 * The awaited counterpart to {@link saveLocalModels}, for the caller that has to
 * report whether the write landed — Settings' "model added" confirmation, and
 * the onboarding step that cannot move on from a model it failed to record.
 */
export async function persistLocalModels(models: LocalModel[]): Promise<LocalModel[]> {
  cachedModels = models;
  writeCache(models);
  const written = await localModelsSet(models);
  emitLocalModelsChanged();
  return written === null ? models : written.filter(isLocalModel);
}

function writeCache(models: LocalModel[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(MODELS_KEY, JSON.stringify(models));
  } catch {
    /* quota etc — the Desktop_Core copy is the durable one */
  }
}

/**
 * Desktop_Core's fit verdict for one model on this machine (R13.6).
 *
 * `null` outside the desktop shell, and `null` is rendered as *no fit state* by
 * the picker rather than as an optimistic one — a guess presented as a
 * measurement is the failure mode this probe exists to remove.
 *
 * The offload count passed is the model's effective one, so the verdict is
 * judged against video memory exactly when the model would actually use it.
 */
export async function localModelFit(
  model: Pick<LocalModel, "path" | "n_gpu_layers">,
): Promise<HardwareFit | null> {
  return localModelHardwareFit(model.path, model.n_gpu_layers ?? DEFAULT_N_GPU_LAYERS);
}

/** Fit verdicts by model id, for the picker's one-pass render. */
export async function localModelFits(
  models: readonly LocalModel[],
): Promise<Map<string, HardwareFit>> {
  const entries = await Promise.all(
    models.map(async (model) => [model.id, await localModelFit(model)] as const),
  );
  const fits = new Map<string, HardwareFit>();
  for (const [id, fit] of entries) {
    if (fit !== null) fits.set(id, fit);
  }
  return fits;
}

/** Derive a friendly default name from a path, e.g.
 *  `/models/Qwen2.5-Coder-32B-Q4_K_M.gguf` → `Qwen2.5-Coder-32B-Q4_K_M`. */
export function deriveNameFromPath(path: string): string {
  const sep = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const base = path.split(sep).pop() ?? path;
  return base.replace(/\.gguf$/i, "");
}

export function makeModelId(path: string): string {
  // Hashing is overkill — the absolute path itself is already unique. We
  // just base64-ish encode it so it survives use as a Select item value.
  if (typeof btoa === "function") {
    try {
      return `local:${btoa(unescape(encodeURIComponent(path)))}`;
    } catch {
      /* fall through */
    }
  }
  return `local:${path}`;
}
