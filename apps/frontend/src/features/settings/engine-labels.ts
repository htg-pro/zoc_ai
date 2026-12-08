/**
 * The engine registry's label and state logic — the pure half of `EngineBuilds.tsx`.
 *
 * Separate module for the reason `local-model-edit.ts` is one: these are the parts worth asserting
 * (what a row says while an install is verifying, whether a row's install is still running, why a
 * recommended backend is missing), and a `.tsx` that exports functions beside a component cannot be
 * hot-reloaded. Same numbers, same words as the model catalog's rows — `formatBytes` and `formatEta`
 * come from `lib/model-catalog.ts` rather than being written twice.
 */

import { MISSING } from "@/lib/format-elapsed";
import { formatBytes, formatEta } from "@/lib/model-catalog";

import type { BadgeTone } from "@/components/ui";
import type {
  EngineBackend,
  EngineBuild,
  EngineCatalog,
  EngineInstallProgress,
  HardwareProfile,
  InstalledEngine,
  LlamaCppStatus,
} from "@/lib/tauri-bridge";

/** All seven backends llama.cpp publishes.
 *
 * Not `RUNTIME_LABEL`: that one is the wizard's four, and it spells the CPU option "CPU only" — right
 * for a runtime choice, wrong as the name of a build. */
export const BACKEND_LABEL: Readonly<Record<EngineBackend, string>> = {
  cpu: "CPU",
  vulkan: "Vulkan",
  cuda: "CUDA",
  rocm: "ROCm",
  sycl: "SYCL",
  openvino: "OpenVINO",
  opencl: "OpenCL",
};

/** `CUDA 12.4`, `SYCL fp16`, `Vulkan`. */
export function backendLabel(backend: EngineBackend, variant: string | null): string {
  const name = BACKEND_LABEL[backend];
  return variant === null ? name : `${name} ${variant}`;
}

/** The progress line, in the words the model catalog's rows use for the same numbers. */
export function progressLine(progress: EngineInstallProgress): string {
  switch (progress.state) {
    case "downloading":
      return [
        `${formatBytes(progress.bytes_downloaded)} of ${formatBytes(progress.bytes_total)}`,
        `${formatBytes(progress.bytes_per_sec)}/s`,
        `${formatEta(progress.eta_seconds)} left`,
      ].join(" · ");
    // Neither of the next two has a byte count of its own to report, and naming the step is what stops
    // a bar that has stopped moving from reading as a hang.
    case "verifying":
      return `Checking the SHA-256 of ${formatBytes(progress.bytes_total)}`;
    case "unpacking":
      return "Unpacking the archive";
    case "queued":
      return "Queued";
    case "complete":
      return "Installed";
    case "cancelled":
      return "Cancelled";
    case "error":
      return progress.error ?? "The install failed";
  }
}

/** Is this row's install still running? A terminal row keeps its text but loses the cancel button. */
export function isRunning(progress: EngineInstallProgress | null, id: string): boolean {
  return (
    progress !== null &&
    progress.id === id &&
    !["complete", "cancelled", "error"].includes(progress.state)
  );
}

/**
 * Why the recommended backend is absent, in one sentence the user can act on.
 *
 * Built from the catalog rather than hardcoded, because the reason is upstream's build matrix and it
 * moves: b10566 shipped no Ubuntu ROCm build and b10621 does, so an AMD Linux machine that saw this
 * strip stopped seeing it without a line changing here. CUDA on Linux is the gap that remains — there
 * is no `ubuntu-cuda` asset in any release, so an NVIDIA Linux machine is the one this now speaks for.
 */
export function recommendationGap(catalog: EngineCatalog): string {
  const wanted = BACKEND_LABEL[catalog.recommended];
  return (
    `This machine's GPU wants ${wanted}, and llama.cpp ${catalog.build} publishes no ${wanted} build ` +
    `for ${catalog.os}-${catalog.arch}. Vulkan is the accelerated build that exists.`
  );
}

/**
 * Did the *shipped* engine put layers on a GPU? — the second of the page's two acceleration readings.
 *
 * Five branches because they are five different things to tell a user whose model is slow, and none is
 * inferable from another: Desktop_Core never answered; this build has no GPU backend at all; nothing is
 * loaded so the engine has not said yet; N layers are on the card; the load asked for none.
 *
 * `gpu_offload_unsupported` is tested first because it is the only one the engine states outright — the
 * others are read from what it loaded. It is also why `false` is never treated as "GPU works": the field
 * is what `llama-server` printed when it was handed `-ngl`, so before a load it means "not said".
 */
export function offloadReading(engine: LlamaCppStatus | null): {
  tone: BadgeTone;
  label: string;
  detail: string;
} {
  if (engine === null) {
    return { tone: "neutral", label: MISSING, detail: "Desktop_Core did not answer." };
  }
  if (engine.gpu_offload_unsupported === true) {
    return {
      tone: "del",
      label: "no GPU backend",
      detail:
        "This llama-server build cannot offload at all: it accepted -ngl, warned once, and kept every layer in system memory. CPU-only is the shipping default off macOS.",
    };
  }
  if (engine.loaded_model_id === null) {
    return {
      tone: "neutral",
      label: "not loaded",
      detail:
        "The engine reports the offload it performed, so there is nothing to report until a model is resident.",
    };
  }
  const layers = engine.n_gpu_layers;
  if (layers === null) {
    return {
      tone: "neutral",
      label: MISSING,
      detail: "The supervisor reported no layer count for the resident model.",
    };
  }
  return layers > 0
    ? {
        tone: "add",
        label: `${String(layers)} layers on GPU`,
        detail: `What the engine placed on the card for ${engine.loaded_model_id} — its own reading, not the count that was requested.`,
      }
    : {
        tone: "warn",
        label: "0 layers",
        detail: `${engine.loaded_model_id} is resident with nothing on the GPU. Hardware sets the layer count for the next load.`,
      };
}

// ── Which builds this machine can actually load ────────────────────────────

/** Can this machine load a build compiled against this backend? */
export type EngineCompatibility = "compatible" | "incompatible" | "unknown";

/**
 * What each backend needs from the machine, in the words a row can print after "Needs ".
 *
 * `cpu` is empty because it needs nothing, which is the whole point of shipping it as the fallback.
 * The rest are the vendor gates that make a 1.66 GB download either the right one or wasted bandwidth:
 * a ROCm build on an NVIDIA box loads no layers, and a CUDA build on an AMD box does not start.
 */
export const BACKEND_REQUIREMENT: Readonly<Record<EngineBackend, string>> = {
  cpu: "",
  vulkan: "any GPU with a Vulkan driver",
  cuda: "an NVIDIA card on the proprietary driver",
  rocm: "an AMD card on the amdgpu driver",
  sycl: "an Intel GPU with the oneAPI runtime",
  openvino: "Intel hardware with the OpenVINO runtime",
  opencl: "a Qualcomm Adreno GPU",
};

/**
 * Whether a backend's build can run here — from the probe's reading, never from the vendor id alone.
 *
 * The driver outranks the vendor for the reason `recommendedRuntime` gives and this must agree with:
 * an NVIDIA card bound to `nouveau` has no CUDA, so offering the CUDA build would be offering a
 * 210 MB download that cannot load a layer. `unknown` is a third state rather than a lean toward
 * either: outside the desktop shell, and on a platform whose cards the probe cannot read, "we did not
 * check" is the honest label and the download stays enabled.
 */
export function engineCompatibility(
  backend: EngineBackend,
  profile: HardwareProfile | null,
): { state: EngineCompatibility; note: string } {
  if (backend === "cpu") {
    return { state: "compatible", note: "Runs on any machine — no driver and no GPU required." };
  }
  if (profile === null) {
    return { state: "unknown", note: "Hardware could not be probed, so compatibility is unchecked." };
  }
  const driver = (profile.gpu_driver ?? "").toLowerCase();
  const vendor = (profile.gpu_vendor ?? "").toLowerCase();
  const cards = profile.gpu_count ?? 0;
  const read =
    cards === 0
      ? "no GPU was detected"
      : `this machine reads ${vendor === "" ? MISSING : vendor} on ${driver === "" ? MISSING : driver}`;

  const wanted = (ok: boolean) =>
    ok
      ? { state: "compatible" as const, note: `Matches this machine: ${read}.` }
      : {
          state: "incompatible" as const,
          note: `Needs ${BACKEND_REQUIREMENT[backend]} — ${read}.`,
        };

  switch (backend) {
    case "cuda":
      return wanted(driver === "nvidia" || driver === "nvidia_drm");
    case "rocm":
      return wanted(driver === "amdgpu");
    // Vendor-neutral: any card with a Vulkan driver, which is every card the probe can see.
    case "vulkan":
      return wanted(cards > 0);
    case "sycl":
      return wanted(vendor === "intel");
    // OpenVINO also targets Intel CPUs and NPUs, so the CPU brand counts as a match.
    case "openvino":
      return wanted(vendor === "intel" || (profile.cpu_model ?? "").toLowerCase().includes("intel"));
    // Adreno is not in DRM sysfs under any name the probe reads, so this is genuinely unchecked
    // rather than refused.
    case "opencl":
      return { state: "unknown", note: `Needs ${BACKEND_REQUIREMENT.opencl}, which the probe cannot detect.` };
  }
}

/**
 * The backends that always get a row, whether or not upstream publishes one for this platform.
 *
 * The four the app names, and the reason they are pinned is the gap they would otherwise leave: there
 * is no `ubuntu-cuda` asset in any llama.cpp release, so an NVIDIA Linux machine that only saw
 * published builds would find the CUDA row simply absent — indistinguishable from a page that forgot
 * to list it. A row that says "not published for linux-x64" is an answer; a missing row is not.
 *
 * Everything else llama.cpp ships (SYCL, OpenVINO, OpenCL) appears when a release publishes it here
 * and stays out of the list otherwise. Naming seven backends on a machine that can use two is how a
 * list stops being read.
 */
export const HEADLINE_BACKENDS: readonly EngineBackend[] = ["cpu", "vulkan", "cuda", "rocm"];

/** One engine the page can offer, install, update or explain. */
export interface EngineRow {
  /** `cuda|12.4` — stable across refreshes, and the React key. */
  key: string;
  backend: EngineBackend;
  variant: string | null;
  /** `CUDA 12.4` */
  label: string;
  /** The published asset for this backend on this platform, or `null` when upstream ships none. */
  build: EngineBuild | null;
  installed: InstalledEngine | null;
  compatibility: EngineCompatibility;
  /** Why it is or is not compatible, in one sentence a row can print. */
  note: string;
  /** Installed, and the release the catalog came from carries a newer build. */
  updatable: boolean;
  /** The build the next load will use. */
  selected: boolean;
  /** The backend this machine's GPU wants, per the probe. */
  recommended: boolean;
}

/** `b10632` → `10632`; `NaN` for anything that is not a build tag, which sorts last. */
function buildNumber(tag: string): number {
  return Number.parseInt(tag.replace(/^b/u, ""), 10);
}

const rowKey = (backend: EngineBackend, variant: string | null) => `${backend}|${variant ?? ""}`;

/**
 * Merge the three sources into one list of engines: what upstream publishes for this platform, what is
 * on disk, and what this machine can load.
 *
 * Pure, and that is the point — the compatibility verdict, the update comparison and the ordering are
 * the parts worth asserting, and none of them needs a rendered component or a live request to check.
 */
export function engineRows(args: {
  catalog: EngineCatalog | null;
  installed: readonly InstalledEngine[];
  profile: HardwareProfile | null;
  selected: string | null;
}): EngineRow[] {
  const { catalog, installed, profile, selected } = args;
  const latest = catalog === null ? Number.NaN : buildNumber(catalog.build);
  const rows = new Map<string, EngineRow>();

  const seed = (backend: EngineBackend, variant: string | null) => {
    const key = rowKey(backend, variant);
    const existing = rows.get(key);
    if (existing) return existing;
    const { state, note } = engineCompatibility(backend, profile);
    const row: EngineRow = {
      key,
      backend,
      variant,
      label: backendLabel(backend, variant),
      build: null,
      installed: null,
      compatibility: state,
      note,
      updatable: false,
      selected: false,
      recommended: catalog !== null && catalog.recommended === backend,
    };
    rows.set(key, row);
    return row;
  };

  // Published first, so a row's `build` is the asset the Download button resolves.
  for (const build of catalog?.builds ?? []) {
    seed(build.backend, build.backend_variant).build = build;
  }
  // Then what is on disk, which may be a backend or a toolkit version the current release no longer
  // publishes — an installed build must never vanish from the list because upstream moved on.
  for (const entry of installed) {
    const row = seed(entry.backend, entry.backend_variant);
    row.installed = entry;
    row.selected = selected === entry.id;
    const mine = buildNumber(entry.build);
    row.updatable = Number.isFinite(latest) && Number.isFinite(mine) && mine < latest;
  }
  // Finally the pinned backends — but only the ones nothing above already produced a row for. A
  // published `ROCm 7.14` must not be joined by an empty `ROCm` row: the pin exists to answer "where is
  // CUDA", not to add a variant-less duplicate beside every build that carries a toolkit version.
  for (const backend of HEADLINE_BACKENDS) {
    if (![...rows.values()].some((row) => row.backend === backend)) seed(backend, null);
  }

  return [...rows.values()].sort(compareRows);
}

/** Recommended, then loadable, then unchecked, then the ones that cannot run here. */
function tierOf(row: EngineRow): number {
  if (row.recommended) return 0;
  if (row.installed !== null) return 1;
  if (row.compatibility === "compatible") return row.backend === "cpu" ? 3 : 2;
  return row.compatibility === "unknown" ? 4 : 5;
}

function compareRows(a: EngineRow, b: EngineRow): number {
  const tier = tierOf(a) - tierOf(b);
  if (tier !== 0) return tier;
  // A published build outranks a row that exists only to say nothing is published.
  const published = Number(b.build !== null) - Number(a.build !== null);
  if (published !== 0) return published;
  // Newest toolkit first within a backend — `cuda 13.3` above `cuda 12.4`.
  if (a.backend === b.backend && a.variant !== b.variant) {
    return (b.variant ?? "").localeCompare(a.variant ?? "");
  }
  return a.label.localeCompare(b.label);
}

/**
 * Apply the page's two filters — the export's search box and its "Compatible only" select.
 *
 * An **installed** row survives `compatibleOnly` even when it is incompatible: it is on this disk and
 * takes up space, so hiding it would leave a user unable to find the thing they need to remove.
 */
export function filterEngineRows(
  rows: readonly EngineRow[],
  query: string,
  compatibleOnly: boolean,
): EngineRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (compatibleOnly && row.compatibility === "incompatible" && row.installed === null) {
      return false;
    }
    if (needle === "") return true;
    return [row.label, row.backend, row.build?.asset ?? "", row.installed?.build ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(needle);
  });
}

/** The row's right-hand state, which is also which button it draws. */
export function engineRowAction(
  row: EngineRow,
): "download" | "update" | "installed" | "unpublished" | "blocked" {
  if (row.installed !== null) return row.updatable ? "update" : "installed";
  if (row.build === null) return "unpublished";
  // No digest, no install — the same refusal `engine_install` makes, surfaced before the click.
  if (row.build.sha256 === null) return "blocked";
  return "download";
}
