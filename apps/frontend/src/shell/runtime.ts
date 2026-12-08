import { create } from "zustand";

import { NO_CONNECTIONS, readConnections } from "@/shell/connections";
import {
  DEFAULT_N_GPU_LAYERS,
  loadLocalModels,
  readinessDeadlineSecs,
  type LocalModel,
} from "@/lib/local-models";
import type { HardwareSnapshot } from "@/lib/status-bar";
import {
  gitStatus,
  llamacppLoad,
  llamacppStatus,
  onLlamaCppStatus,
  type LlamaCppStatus,
} from "@/lib/tauri-bridge";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";

/* The shell's data feed — 01-shell.md §1.2 "Data".
 *
 * The brief names two Tauri event channels, `runtime://stats` and
 * `runtime://connections`. **Neither exists.** `apps/desktop/src` emits exactly
 * seven events and these are not among them, so a `listen("runtime://stats")`
 * written today would compile, subscribe, and stay silent for ever.
 *
 * ## What the feed reads now
 *
 * | Region | Producer | Real? |
 * |---|---|---|
 * | RAM used/total, VRAM used/total, CPU % | `GET /v1/hardware` (Python, 3001) | yes |
 * | resident model + quant | `llamacpp://status`, quant parsed from the filename | yes |
 * | branch | `git_status` (Desktop_Core), read once per start | yes |
 * | GPU util/temp/name, CPU cores, RAM breakdown, VRAM segments | nothing | **no** |
 * | connections | nothing | **no — still `fixtures/runtime.ts`** |
 *
 * The unproducible readings are published as `null`/absent rather than zero, so
 * the bar draws §1.2's em-dash state for them instead of inventing a cold GPU.
 * `HardwareProfile` needs four new fields (gpu_name, gpu_util, gpu_temp,
 * cpu_cores) before that block can say anything.
 *
 * `GET /v1/hardware/stream` pushes the same payload over SSE every 2s and is the
 * better shape on paper. It is not used for one reason that outranks that: jsdom
 * has no `EventSource`, so subscribing would make every test that mounts the shell
 * depend on a global shim, while `fetch` is already mocked by the house pattern.
 * A 1s poll against a 2s server cadence is not less fresh than subscribing.
 *
 * ## Why the hooks return primitives
 *
 * §1.2: "never re-render the whole bar per sample: each Meter subscribes to its
 * own selector". A selector returning `stats.vram` re-renders on every sample
 * regardless of the reading, because each sample is a fresh object and
 * `Object.is` compares references. Selecting a `number` instead makes the
 * comparison exact, so a steady VRAM reading costs zero renders. That is the
 * whole reason `useVramFraction()` exists rather than a `useStats().vram`.
 */

export interface RamStat {
  usedGb: number;
  totalGb: number;
  /**
   * The panel's breakdown line, when something can attribute the usage. Sums to
   * `usedGb`.
   *
   * Optional rather than zeroed: `hardware_probe` reads total and used and
   * nothing else, and "ZOC 0.0 GB · models 0.0 GB · other 0.0 GB" under an 18.9 GB
   * bar is a worse answer than no line at all.
   */
  zocGb?: number;
  modelsGb?: number;
  otherGb?: number;
}

export interface VramStat {
  usedGb: number;
  totalGb: number;
  /** Optional for the same reason as the RAM breakdown: no probe reports it. */
  gpuName?: string;
  /** The stacked bar's segments. Sum to `usedGb`; the remainder is Free. */
  modelWeightsGb?: number;
  kvCacheGb?: number;
  otherAppsGb?: number;
}

export interface CpuStat {
  percent: number;
  cores?: number;
}

/**
 * What the probe can say about the GPU.
 *
 * `utilPercent` is optional and `tempC` is not, because the two have different producers and only one of
 * them exists: `temp1_input` is a hwmon file every DRM driver publishes, and a busy-percentage is not in
 * sysfs at all — it needs `nvidia-smi`/`rocm-smi` or the amdgpu `gpu_busy_percent` node, which is not
 * universally present. Making the missing half optional is what let the temperature reach the three
 * surfaces already built for it; a `utilPercent: 0` would have drawn an idle GPU instead of an absent
 * reading, which is the mistake this file warns about elsewhere.
 */
export interface GpuStat {
  utilPercent?: number;
  tempC: number;
}

export interface LoadedModel {
  name: string;
  /** Absent when the filename carries no recognisable quantisation stamp. */
  quant?: string;
}

/** `null` means "could not be read", which the UI must draw differently from zero. */
export interface RuntimeStats {
  ram: RamStat | null;
  vram: VramStat | null;
  cpu: CpuStat | null;
  gpu: GpuStat | null;
  model: LoadedModel | null;
}

export type HealthTone = "add" | "warn" | "del";

export interface ConnectionRow {
  id: string;
  name: string;
  /** "3 ms" · "key needed" · "handshake failed". Tone-coloured unless the row is healthy. */
  meta: string;
  tone: HealthTone;
  /**
   * Counted by the head's "8 of 10 online". Separate from `tone` because the two
   * disagree: the design's ten rows contain three non-`add` tones but read
   * "8 of 10", so `playwright — starting…` is warn *and* online while
   * `Google Gemini — key needed` is warn and not. Deriving the count from tone
   * cannot produce 8; this field is what makes the drawn number true.
   */
  online: boolean;
  /** Set on a failed row; the inline Retry reveals it. */
  error?: string;
}

export interface ConnectionGroup {
  id: string;
  /** Rendered uppercase by the panel, so stored in its natural case. */
  label: string;
  rows: ConnectionRow[];
}

export interface Connections {
  groups: ConnectionGroup[];
  state: "connected" | "reconnecting" | "offline";
}

/**
 * Status-bar items 7–9: not runtime stats, but the same 26px strip draws them.
 *
 * `problems`/`errors` used to live here too, seeded from `fixtures/runtime.ts` — which is why every
 * machine drew "2 problems · 0 errors" for ever, two problems that existed in no file and came from no
 * tool. They are `shell/problems-store.ts`'s now: real diagnostics from a real check. Nothing seeds them.
 */
export interface EditorStatus {
  branch: string | null;
  /** Encoding and language hide together — §1.2 item 9, "no editor context". */
  encoding: string | null;
  language: string | null;
}

/**
 * What is known before anything has been read.
 *
 * `branch` is filled by `git_status` and `language` by whichever file the viewer opens. `encoding` is the
 * one constant, and it is a fact rather than a fixture: `fs_read_text` decodes as UTF-8 and refuses
 * anything else, so every file this app can open *is* UTF-8.
 */
const NO_EDITOR: EditorStatus = { branch: null, encoding: "UTF-8", language: null };

interface RuntimeState {
  stats: RuntimeStats;
  connections: Connections;
  editor: EditorStatus;
  engine?: LlamaCppStatus | null;
}

/**
 * Nothing is known until something has been read.
 *
 * The seed used to be `fixtures/runtime.ts`'s numbers, so a machine with no gateway drew "18.9 / 32 GB" and
 * "11.4 / 24 GB VRAM" — real-looking readings from the design brief — until the first probe answered, and
 * for ever if it never did. §1.2's own rule is the em-dash for a value with no reading, and `RuntimeStats`
 * is nullable field by field precisely so this can be honest.
 */
const NO_STATS: RuntimeStats = { ram: null, vram: null, cpu: null, gpu: null, model: null };

const useRuntimeStore = create<RuntimeState>(() => ({
  stats: NO_STATS,
  connections: NO_CONNECTIONS,
  editor: NO_EDITOR,
  engine: null,
}));

/** §1.2 "1Hz max" and the ResourcePanel foot's "sampled 1s". */
export const SAMPLE_INTERVAL_MS = 1000;

// ── Selectors ───────────────────────────────────────────────────────────────
// Each returns a primitive or a stable reference, so an unchanged reading is a
// no-op render. The panels use `useRuntimeStats()` because they redraw wholly
// anyway and are only mounted while open.

/** 0–1, or `null` when there is no reading. Clamping is the Meter's job. */
export function useRamFraction(): number | null {
  return useRuntimeStore((s) => (s.stats.ram ? s.stats.ram.usedGb / s.stats.ram.totalGb : null));
}

export function useVramFraction(): number | null {
  return useRuntimeStore((s) => (s.stats.vram ? s.stats.vram.usedGb / s.stats.vram.totalGb : null));
}

export function useGpuFraction(): number | null {
  return useRuntimeStore((s) =>
    s.stats.gpu?.utilPercent === undefined ? null : s.stats.gpu.utilPercent / 100,
  );
}

export function useGpuTemp(): number | null {
  return useRuntimeStore((s) => s.stats.gpu?.tempC ?? null);
}

/** The bar's meter captions. Strings, so they compare exactly. */
export function useRamText(): string | null {
  return useRuntimeStore((s) =>
    s.stats.ram ? `${s.stats.ram.usedGb.toFixed(1)} / ${Math.round(s.stats.ram.totalGb)} GB` : null,
  );
}

export function useVramText(): string | null {
  return useRuntimeStore((s) =>
    s.stats.vram
      ? `${s.stats.vram.usedGb.toFixed(1)} / ${Math.round(s.stats.vram.totalGb)} GB`
      : null,
  );
}

/** `"78% · 62°C"`, or just `"62°C"` when only the temperature has a producer. */
export function useGpuText(): string | null {
  return useRuntimeStore((s) => {
    const gpu = s.stats.gpu;
    if (!gpu) return null;
    const temp = `${Math.round(gpu.tempC)}°C`;
    return gpu.utilPercent === undefined ? temp : `${Math.round(gpu.utilPercent)}% · ${temp}`;
  });
}

/** "qwen3-coder-30b · Q4_K_M", or `null` for §1.2 item 5's idle "No model" state. */
export function useModelText(): string | null {
  return useRuntimeStore((s) =>
    s.stats.model
      ? s.stats.model.quant
        ? `${s.stats.model.name} · ${s.stats.model.quant}`
        : s.stats.model.name
      : null,
  );
}

export function useRuntimeStats(): RuntimeStats {
  return useRuntimeStore((s) => s.stats);
}

/** Native engine state and failure reason, observed independently from hardware meter readings. */
export function useEngineStatus(): LlamaCppStatus | null {
  return useRuntimeStore((s) => s.engine ?? null);
}

export function useConnections(): Connections {
  return useRuntimeStore((s) => s.connections);
}

export function useEditorStatus(): EditorStatus {
  return useRuntimeStore((s) => s.editor);
}

// ── Derivations ─────────────────────────────────────────────────────────────

/** "8 of 10 online" — the ConnectionsPanel head. Counted, never stored. */
export function onlineSummary(connections: Connections): string {
  const rows = connections.groups.flatMap((g) => g.rows);
  return `${rows.filter((r) => r.online).length} of ${rows.length} online`;
}

/** "5 servers" — the status bar's MCP item counts servers, not tools. */
export function serverCount(connections: Connections): number {
  return connections.groups.find((g) => g.id === "mcp")?.rows.length ?? 0;
}

/**
 * "18.9 / 32 GB" → "18.9 of 32 gigabytes"; "78% · 62°C" → "78 percent, 62 degrees".
 *
 * §1.2 wants each status bar item's `aria-label` to spell its value out ("VRAM 11.4
 * of 24 gigabytes used"). Derived from the drawn string rather than re-formatted from
 * the numbers, and living beside the selectors that produce that string, so the
 * spoken and visible values cannot drift apart.
 */
export function speak(text: string): string {
  return text
    .replace(" / ", " of ")
    .replace("GB", "gigabytes")
    .replace("%", " percent")
    .replace(" · ", ", ")
    .replace("°C", " degrees");
}

/**
 * The stacked VRAM bar, as fractions of total capacity — or `null` when nothing
 * reported the segments.
 *
 * §1.2: "Segment widths come from the same numbers, computed — never
 * hand-tuned." Free is the remainder rather than a fourth reading, so the four
 * legend rows always sum to exactly 100% even when the segments do not sum to
 * `usedGb`.
 *
 * `null` is the live-probe case: `hardware_probe` reports used and total VRAM and
 * cannot say which process holds what. The panel then draws one plain bar, the way
 * it does for RAM, instead of a three-segment breakdown of numbers nobody measured.
 */
export function vramSegments(vram: VramStat): {
  modelWeights: number;
  kvCache: number;
  otherApps: number;
  /** The same three as GB, so a caller that drew the bar can label it without
   *  re-reading (and re-narrowing) the optional fields. */
  modelWeightsGb: number;
  kvCacheGb: number;
  otherAppsGb: number;
  freeGb: number;
} | null {
  const { modelWeightsGb, kvCacheGb, otherAppsGb } = vram;
  if (modelWeightsGb === undefined || kvCacheGb === undefined || otherAppsGb === undefined) {
    return null;
  }
  const total = vram.totalGb > 0 ? vram.totalGb : 1;
  return {
    modelWeights: modelWeightsGb / total,
    kvCache: kvCacheGb / total,
    otherApps: otherAppsGb / total,
    modelWeightsGb,
    kvCacheGb,
    otherAppsGb,
    freeGb: Math.max(0, vram.totalGb - vram.usedGb),
  };
}

/** "ZOC 6.2 GB · models 4.1 GB · other 8.6 GB", or `null` when unattributed. */
export function ramBreakdown(ram: RamStat): string | null {
  const { zocGb, modelsGb, otherGb } = ram;
  if (zocGb === undefined || modelsGb === undefined || otherGb === undefined) return null;
  return `ZOC ${zocGb.toFixed(1)} GB · models ${modelsGb.toFixed(1)} GB · other ${otherGb.toFixed(1)} GB`;
}

// ── The feed ────────────────────────────────────────────────────────────────

/**
 * What the next tick will publish.
 *
 * Starts empty rather than seeded: the first probe answer replaces the whole object, and three consecutive
 * failures blank it again (see below). A preview with no gateway therefore draws em-dashes, which is what
 * §1.2 asks for and what is actually true of that machine.
 */
let latest: RuntimeStats = NO_STATS;
let latestEditor: EditorStatus = NO_EDITOR;
/** Held separately because its producer is an event channel, not the 1Hz poll. */
let residentModel: LoadedModel | null = null;
let latestEngine: LlamaCppStatus | null = null;

let timer: ReturnType<typeof setInterval> | null = null;
let unlistenModel: (() => void) | null = null;
/** The `visibilitychange` handler, held so `stopRuntimeFeed` can remove the one it added. */
let onVisible: (() => void) | null = null;
let failures = 0;

/**
 * Probe failures tolerated before the sampler gives up asking.
 *
 * `resolveWorkspaceServicesEndpoint` performs no health check outside Tauri — it
 * returns port 3001 whether or not anything is listening. Without a cut-off the
 * shell would open a socket to a dead port every second for as long as the window
 * is open, which in the browser preview is for ever. After three strikes the
 * meters read "no reading from the hardware probe", which is the truth.
 */
const MAX_CONSECUTIVE_FAILURES = 3;

/** The probe reports VRAM in MB and the panel draws GB. */
const fromMb = (mb: number | null): number | null => (mb === null ? null : mb / 1024);

/**
 * One `hardware_probe.HardwareSnapshot` as the shell's stats.
 *
 * `gpu` used to be hardcoded `null` with a comment saying the probe reads six fields and a temperature is
 * not one of them. It is now: `_drm_gpu_temp_c` reads `temp1_input` out of each DRM card's `device/hwmon`
 * directory — the same sysfs tree the VRAM figures already come from. That one producer lit up three
 * surfaces that had been built and starved: the status bar's GPU cell, `ResourcePanel`'s "GPU temp" row,
 * and Settings → Hardware's thermal row.
 *
 * A busy-percentage still has no producer, so `utilPercent` is left off rather than zeroed: `0 %` would
 * draw an idle GPU, and `undefined` is what the meters render an em dash for.
 */
export function toRuntimeStats(
  snapshot: HardwareSnapshot,
  model: LoadedModel | null,
): RuntimeStats {
  const vramUsed = fromMb(snapshot.gpu_vram_used_mb);
  const vramTotal = fromMb(snapshot.gpu_vram_total_mb);
  return {
    ram:
      snapshot.ram_used_gb === null || snapshot.ram_total_gb === null
        ? null
        : { usedGb: snapshot.ram_used_gb, totalGb: snapshot.ram_total_gb },
    // A zero capacity is a machine with no GPU, not a full one — and dividing by
    // it would hand the Meter a NaN fraction.
    vram:
      vramUsed === null || vramTotal === null || vramTotal <= 0
        ? null
        : { usedGb: vramUsed, totalGb: vramTotal },
    cpu: snapshot.cpu_percent === null ? null : { percent: snapshot.cpu_percent },
    gpu: snapshot.gpu_temp_c === null ? null : { tempC: snapshot.gpu_temp_c },
    model,
  };
}

/** The quantisation stamped into a GGUF filename: `-Q4_K_M`, `-IQ3_XXS`, `.f16`. */
const QUANT = /\b(I?Q\d+(?:_[A-Za-z0-9]+)*|BF16|F16|F32)\b/i;

/**
 * `/models/qwen3-coder-30b-Q4_K_M.gguf` → `{name: "qwen3-coder-30b", quant: "Q4_K_M"}`.
 *
 * `LlamaCppStatus` has no quantisation field — the pool publishes the model's id
 * and path and nothing else — so the one place the quant exists is the filename
 * llama.cpp was pointed at. A name with no recognisable stamp keeps its full
 * basename and reports no quant, which the status bar draws as the name alone.
 */
export function modelFromPath(idOrPath: string): LoadedModel {
  const parts = idOrPath.split(/[\\/]/);
  const base = (parts[parts.length - 1] ?? idOrPath).replace(/\.gguf$/i, "");
  const quant = QUANT.exec(base)?.[0];
  if (quant === undefined) return { name: base };
  // Strip the stamp and its separator so the bar does not read
  // "qwen3-coder-30b-Q4_K_M · Q4_K_M". Spliced out by index rather than by a
  // second regex, so a name that happens to repeat the stamp keeps the copy the
  // match did not cover.
  const at = base.indexOf(quant);
  const cut = /[-._]/.test(base.charAt(at - 1)) ? at - 1 : at;
  return { name: base.slice(0, cut) + base.slice(at + quant.length), quant: quant.toUpperCase() };
}

function applyModelStatus(status: LlamaCppStatus | null): void {
  latestEngine = status;
  const id = status?.running ? (status.loaded_model_id ?? status.loaded_model_path) : null;
  residentModel = id ? modelFromPath(id) : null;
  latest = { ...latest, model: residentModel };
}

/**
 * Is the window showing? — the gate on both timers.
 *
 * A hidden window has no meters to update, and both samplers are real work: the 1 Hz probe is an HTTP
 * round trip to Workspace_Services, and the 10 s connections pass is three Tauri commands plus a
 * `GET /v1/mcp/servers` that reconciles every configured peer. A minimised desktop app doing that for
 * a status bar nobody can see is the definition of a background cost with no user.
 *
 * `document.hidden` rather than a Tauri window event, because it is the same answer in the desktop
 * shell and the browser preview and needs no bridge — and jsdom implements it, so the guard is
 * testable. Absent (`undefined`) counts as visible: a host without the API must keep sampling.
 */
function windowIsVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * Sample once, now, and publish it.
 *
 * Shared by the tick and the visibility handler, because "became visible" must not wait up to a second
 * for the next tick to show a fresh reading — a bar that reappears with the numbers it had when the
 * window was minimised is worse than one that was never hidden.
 */
async function sampleNow(): Promise<void> {
  await probe();
  useRuntimeStore.setState({ stats: latest, editor: latestEditor, engine: latestEngine });
}

async function probe(): Promise<void> {
  if (failures >= MAX_CONSECUTIVE_FAILURES) return;
  try {
    const client = await getWorkspaceServicesClient();
    latest = toRuntimeStats((await client.hardware()).snapshot, residentModel);
    failures = 0;
  } catch {
    failures += 1;
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      latest = { ram: null, vram: null, cpu: null, gpu: null, model: residentModel };
    }
  }
}

/**
 * The resident model, from the pool's own `llamacpp://status` channel.
 *
 * Subscribed rather than polled: the pool publishes every load, unload and
 * failure, so a second sampler asking "what is loaded now" every second would be
 * one IPC round trip per second to learn nothing 99% of the time.
 */
async function attachModel(): Promise<void> {
  try {
    applyModelStatus(await llamacppStatus());
    const off = await onLlamaCppStatus(applyModelStatus);
    // Stopped while we were awaiting: drop the listener rather than leak it.
    if (timer === null) off();
    else unlistenModel = off;
  } catch {
    // Not in Tauri, or the pool is down. The bar keeps whatever it had.
  }
}

/**
 * The branch, once per start.
 *
 * Repo context changes on a checkout, not on a clock, and `git_status` spawns a
 * git process — sampling it at 1Hz would spawn 3600 of them an hour to re-read a
 * string that almost never changes.
 */
async function readBranch(): Promise<void> {
  try {
    const status = await gitStatus();
    // `callOrNull` renders a *failed* command as `null` too, so a null here means
    // "could not tell" and deliberately leaves the previous branch alone.
    if (status !== null) {
      latestEditor = { ...latestEditor, branch: status.is_repo ? status.branch : null };
    }
  } catch {
    // Same treatment: an unreachable bridge is not a branch change.
  }
}

/**
 * Starts the 1Hz sampler. Idempotent: a second call is a no-op and returns the
 * same stop function, which is what keeps the 60s soak's listener count flat
 * (§1.2 acceptance) when React mounts the shell twice under StrictMode.
 *
 * The tick is the store's only writer. Everything below it — the probe, the model
 * channel, the branch read — updates `latest` and publishes nothing, so a sample
 * that lands mid-second cannot cost a second commit and the bar holds to §1.2's
 * "1Hz max" however chatty its producers get.
 */
export function startRuntimeFeed(intervalMs = SAMPLE_INTERVAL_MS): () => void {
  if (timer === null) {
    failures = 0;
    timer = setInterval(() => {
      // Skipped, not stopped: the interval keeps its cadence so becoming visible again costs nothing to
      // restart, and the tick is the store's only writer either way.
      if (!windowIsVisible()) return;
      useRuntimeStore.setState({ stats: latest, editor: latestEditor, engine: latestEngine });
      void probe();
    }, intervalMs);
    void probe();
    void attachModel();
    void readBranch();
    void refreshConnections();
    /* Connections are read on a much slower cadence than the meters, and deliberately: each pass is three
     * Tauri commands plus an HTTP round-trip to the runtime, against the meters' single probe. A process
     * dying is not a per-second event, and §1.2's "1Hz max" is about the meters. */
    connectionsTimer = setInterval(() => {
      if (!windowIsVisible()) return;
      void refreshConnections();
    }, CONNECTIONS_INTERVAL_MS);
    /* Catch up on the way back in, rather than waiting out the interval that elapsed while hidden. Both
     * reads, because both were skipped — and `refreshConnections` is the cheap one now that
     * `fetchMcpServers` caches, so re-reading it on focus costs a request only if the cache has aged out. */
    onVisible = () => {
      if (!windowIsVisible()) return;
      void sampleNow();
      void refreshConnections();
    };
    document.addEventListener("visibilitychange", onVisible);
  }
  return stopRuntimeFeed;
}

/** Every 10 s, and on demand — `ConnectionsPanel`'s Retry calls this. */
export const CONNECTIONS_INTERVAL_MS = 10_000;

let connectionsTimer: ReturnType<typeof setInterval> | null = null;

export async function refreshConnections(): Promise<void> {
  useRuntimeStore.setState({ connections: await readConnections() });
}

export function stopRuntimeFeed(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  if (connectionsTimer !== null) {
    clearInterval(connectionsTimer);
    connectionsTimer = null;
  }
  if (onVisible !== null) {
    // Removed rather than left attached: §1.2's acceptance criterion is a flat listener count over a
    // 60 s soak, and StrictMode mounts the shell twice.
    document.removeEventListener("visibilitychange", onVisible);
    onVisible = null;
  }
  unlistenModel?.();
  unlistenModel = null;
}

/** Test/dev seam: push a snapshot without waiting for a tick. */
/**
 * 06-polish.md §6.1's fourth state: "Offline / no model loaded".
 *
 * Returns the local model that *would* be loaded when nothing is resident, so the strip can name it —
 * "Load qwen3-coder-30b" is the export's own copy and it has to be a real model id, not a placeholder.
 * `null` means either something is resident (nothing to warn about) or no local model is configured at
 * all (a machine that skipped §3.3, where the answer is onboarding rather than a load button).
 *
 * Reads the feed's `model`, which is `llamacpp://status`'s resident id — not a *selection*. A model
 * chosen on the Working Page is not a model in VRAM, and the composer's send gate cares about the
 * second one.
 */
export function useMissingModel(): LocalModel | null {
  const resident = useRuntimeStore((state) => state.stats.model);
  return resident === null ? (loadLocalModels()[0] ?? null) : null;
}

/**
 * Load that model with the parameters its record carries — the same argv `lib/store.ts` builds.
 *
 * Returns the status rather than `void`: a failure arrives either as a rejection (Desktop_Core) or as a
 * resolved status carrying `last_error` (the browser-preview fallback), and the strip has to be able to
 * read both. Dropping the return value is what made a failed load look like a button that did nothing.
 */
export async function loadMissingModel(model: LocalModel): Promise<LlamaCppStatus> {
  return llamacppLoad(
    model.id,
    model.path,
    model.n_gpu_layers ?? DEFAULT_N_GPU_LAYERS,
    model.n_ctx,
    model.n_threads,
    model.n_batch,
    model.flash_attn,
    model.temperature,
    model.top_p,
    model.top_k,
    model.repeat_penalty,
    model.max_tokens,
    model.host,
    model.port,
    readinessDeadlineSecs(model),
    model.devices,
    model.kv_offload,
    model.n_cpu_moe,
    model.kv_cache_type,
    model.jinja,
  );
}

export function publishRuntime(patch: Partial<RuntimeState>): void {
  useRuntimeStore.setState(patch);
}

export { useRuntimeStore };
