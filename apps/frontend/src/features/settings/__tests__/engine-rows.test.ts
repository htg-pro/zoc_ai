/**
 * Settings → Runtime's engine list — `features/settings/engine-labels.ts`'s row model, §5.9.
 *
 * Three things here are logic rather than layout, and each one was a real gap:
 *
 * * **A backend upstream does not publish here still gets a row.** There is no `ubuntu-cuda` asset in
 *   any llama.cpp release (verified against `b10632`, whose Ubuntu x64 set is cpu / vulkan / rocm-7.14 /
 *   openvino / sycl-fp32 / sycl-fp16), so the CUDA row used to be *absent* on Linux — which reads as a
 *   page that forgot about CUDA rather than a platform upstream does not build for.
 * * **Compatibility is the bound driver's answer, not the vendor id's.** An NVIDIA card on `nouveau` has
 *   no CUDA, and offering that 210 MB download is offering bandwidth for a build that cannot load a
 *   layer. Same rule as `recommendedRuntime`, and it has to stay the same rule.
 * * **An installed row survives "Compatible only".** It is on this disk taking up space whether or not
 *   it can load, so filtering it out would leave a user unable to find the thing they need to remove.
 *
 * The machine modelled is the one this was written on: two amdgpu cards, so ROCm is recommended, Vulkan
 * is the accelerated fallback and CUDA is present-but-not-for-this-platform.
 */
import { describe, expect, it } from "vitest";

import type {
  EngineBackend,
  EngineBuild,
  EngineCatalog,
  HardwareProfile,
  InstalledEngine,
} from "@/lib/tauri-bridge";

import {
  engineCompatibility,
  engineRowAction,
  engineRows,
  filterEngineRows,
  HEADLINE_BACKENDS,
} from "../engine-labels";

/** A probe answer. Every field is nullable in the real one, so every case says what it read. */
function profile(patch: Partial<HardwareProfile>): HardwareProfile {
  return {
    gpu_memory_gb: null,
    system_memory_gb: 32,
    available_memory_gb: 16,
    gpu_vendor: null,
    gpu_driver: null,
    gpu_count: null,
    gpus: [],
    cpu_model: "AMD Ryzen 7 7800X3D",
    cpu_threads: 16,
    cpu_cores: 8,
    ...patch,
  };
}

/** This machine: an RX 7800 XT and a Raphael iGPU, both on amdgpu. */
const AMD = profile({
  gpu_vendor: "amd",
  gpu_driver: "amdgpu",
  gpu_count: 2,
  gpu_memory_gb: 11.98,
});
const NVIDIA = profile({ gpu_vendor: "nvidia", gpu_driver: "nvidia", gpu_count: 1, gpu_memory_gb: 24 });
const NOUVEAU = profile({ gpu_vendor: "nvidia", gpu_driver: "nouveau", gpu_count: 1 });
const HEADLESS = profile({ gpu_count: 0 });

function build(backend: EngineBackend, variant: string | null, patch: Partial<EngineBuild> = {}): EngineBuild {
  const suffix = variant === null ? "" : `-${variant}`;
  return {
    id: `b10632-${backend}${suffix}-x64`,
    build: "b10632",
    asset: `llama-b10632-bin-ubuntu-${backend}${suffix}-x64.tar.gz`,
    backend,
    backend_variant: variant,
    os: "ubuntu",
    arch: "x64",
    size_bytes: 33_296_263,
    sha256: "a".repeat(64),
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b10632/x.tar.gz",
    archive: "tar-gz",
    ...patch,
  };
}

/** Release `b10632`'s real Ubuntu x64 set, minus the SYCL pair for brevity. Note: no CUDA. */
const CATALOG: EngineCatalog = {
  build: "b10632",
  recommended: "rocm",
  recommended_available: true,
  os: "ubuntu",
  arch: "x64",
  builds: [build("rocm", "7.14"), build("vulkan", null), build("openvino", "2026.3"), build("cpu", null)],
};

function installedEngine(patch: Partial<InstalledEngine> = {}): InstalledEngine {
  return {
    id: "b10566-vulkan-x64",
    build: "b10566",
    asset: "llama-b10566-bin-ubuntu-vulkan-x64.tar.gz",
    backend: "vulkan",
    backend_variant: null,
    dir: "/home/u/.zoc-studio/engines/b10566-vulkan-x64",
    server_path: "/home/u/.zoc-studio/engines/b10566-vulkan-x64/llama-server",
    sha256: "b".repeat(64),
    size_bytes: 33_000_000,
    installed_at: "2026-08-21T10:14:02.481Z",
    ...patch,
  };
}

const rowsFor = (args: Partial<Parameters<typeof engineRows>[0]> = {}) =>
  engineRows({ catalog: CATALOG, installed: [], profile: AMD, selected: null, ...args });

const byBackend = (rows: ReturnType<typeof engineRows>, backend: EngineBackend) =>
  rows.filter((row) => row.backend === backend);

describe("engineCompatibility", () => {
  it("gates CUDA on the bound driver, not the vendor id", () => {
    expect(engineCompatibility("cuda", NVIDIA).state).toBe("compatible");
    // The case that makes this a driver question: an NVIDIA card with no CUDA on it.
    expect(engineCompatibility("cuda", NOUVEAU).state).toBe("incompatible");
    expect(engineCompatibility("cuda", AMD).state).toBe("incompatible");
    // And the reason names both what is needed and what was read, so it is actionable.
    expect(engineCompatibility("cuda", AMD).note).toContain("NVIDIA");
    expect(engineCompatibility("cuda", AMD).note).toContain("amdgpu");
  });

  it("gates ROCm on amdgpu", () => {
    expect(engineCompatibility("rocm", AMD).state).toBe("compatible");
    expect(engineCompatibility("rocm", NVIDIA).state).toBe("incompatible");
  });

  it("treats Vulkan as vendor-neutral but still needs a card", () => {
    for (const machine of [AMD, NVIDIA, NOUVEAU]) {
      expect(engineCompatibility("vulkan", machine).state).toBe("compatible");
    }
    expect(engineCompatibility("vulkan", HEADLESS).state).toBe("incompatible");
    expect(engineCompatibility("vulkan", HEADLESS).note).toContain("no GPU was detected");
  });

  it("says CPU runs anywhere, including on a machine that could not be probed", () => {
    expect(engineCompatibility("cpu", null).state).toBe("compatible");
    expect(engineCompatibility("cpu", HEADLESS).state).toBe("compatible");
  });

  it("is unchecked rather than refused when there is nothing to check against", () => {
    // Outside the desktop shell the download stays enabled: "we did not look" is not "it will not work".
    expect(engineCompatibility("rocm", null).state).toBe("unknown");
    // Adreno is in no node the probe reads, so OpenCL is unchecked on every machine.
    expect(engineCompatibility("opencl", AMD).state).toBe("unknown");
  });

  it("counts an Intel CPU as OpenVINO hardware", () => {
    const intel = profile({ cpu_model: "Intel Core Ultra 9 285K", gpu_count: 0 });
    expect(engineCompatibility("openvino", intel).state).toBe("compatible");
    expect(engineCompatibility("openvino", AMD).state).toBe("incompatible");
  });
});

describe("engineRows", () => {
  it("gives CUDA a row on Linux even though no release publishes one", () => {
    const cuda = byBackend(rowsFor(), "cuda");
    expect(cuda).toHaveLength(1);
    expect(cuda[0]?.build).toBeNull();
    expect(engineRowAction(cuda[0]!)).toBe("unpublished");
    // Every backend the app names is present, published or not — that is what the pin is for.
    for (const backend of HEADLINE_BACKENDS) {
      expect(byBackend(rowsFor(), backend)).not.toHaveLength(0);
    }
  });

  it("puts the recommended backend first and what cannot run here last", () => {
    const order = rowsFor().map((row) => row.backend);
    expect(order[0]).toBe("rocm");
    // CUDA is neither compatible nor published on this machine, so it sorts behind everything usable.
    expect(order.indexOf("vulkan")).toBeLessThan(order.indexOf("cuda"));
    expect(order.indexOf("cpu")).toBeLessThan(order.indexOf("cuda"));
  });

  it("carries the published asset onto the row the Download button resolves", () => {
    const rocm = byBackend(rowsFor(), "rocm")[0];
    expect(rocm?.variant).toBe("7.14");
    expect(rocm?.label).toBe("ROCm 7.14");
    expect(rocm?.build?.asset).toBe("llama-b10632-bin-ubuntu-rocm-7.14-x64.tar.gz");
    expect(engineRowAction(rocm!)).toBe("download");
    expect(rocm?.recommended).toBe(true);
  });

  it("does not pin an empty row beside a backend that is published with a toolkit version", () => {
    // `ROCm 7.14` is published, so the pin must not add a variant-less `ROCm` row saying nothing is —
    // one backend, two contradictory rows, and the empty one sorts to the bottom where it reads as a
    // second product.
    expect(byBackend(rowsFor(), "rocm")).toHaveLength(1);
    expect(rowsFor().map((row) => row.key)).toEqual([...new Set(rowsFor().map((row) => row.key))]);
  });

  it("offers Update for an installed build older than the release", () => {
    const rows = rowsFor({ installed: [installedEngine()], selected: "b10566-vulkan-x64" });
    const vulkan = byBackend(rows, "vulkan")[0];
    expect(vulkan?.installed?.build).toBe("b10566");
    expect(vulkan?.updatable).toBe(true);
    expect(vulkan?.selected).toBe(true);
    expect(engineRowAction(vulkan!)).toBe("update");
    // …and nothing to do when it is already the release's build.
    const current = rowsFor({ installed: [installedEngine({ id: "b10632-vulkan-x64", build: "b10632" })] });
    expect(engineRowAction(byBackend(current, "vulkan")[0]!)).toBe("installed");
  });

  it("keeps an installed build the current release no longer publishes", () => {
    // Upstream moves; a build on this disk must not vanish from the list because of it.
    const rows = rowsFor({ installed: [installedEngine({ backend: "sycl", backend_variant: "fp16" })] });
    expect(byBackend(rows, "sycl")).toHaveLength(1);
  });

  it("refuses a build with no published digest before the click", () => {
    const rows = rowsFor({
      catalog: { ...CATALOG, builds: [build("rocm", "7.14", { sha256: null })] },
    });
    expect(engineRowAction(byBackend(rows, "rocm")[0]!)).toBe("blocked");
  });

  it("says nothing is published when no release has been checked yet", () => {
    const rows = engineRows({ catalog: null, installed: [], profile: AMD, selected: null });
    expect(rows).toHaveLength(HEADLINE_BACKENDS.length);
    expect(rows.every((row) => row.build === null)).toBe(true);
    // With no catalog there is no recommendation to draw, so no row claims one.
    expect(rows.some((row) => row.recommended)).toBe(false);
  });
});

describe("filterEngineRows", () => {
  it("hides what this machine cannot load, and keeps it under All types", () => {
    const rows = rowsFor();
    const compatible = filterEngineRows(rows, "", true).map((row) => row.backend);
    expect(compatible).not.toContain("cuda");
    expect(compatible).toContain("rocm");
    expect(filterEngineRows(rows, "", false).map((row) => row.backend)).toContain("cuda");
  });

  it("keeps an incompatible build that is installed, because it is on this disk", () => {
    const rows = rowsFor({
      installed: [installedEngine({ id: "b10566-cuda-12.4-x64", backend: "cuda", backend_variant: "12.4" })],
    });
    const kept = filterEngineRows(rows, "", true).filter((row) => row.backend === "cuda");
    expect(kept).toHaveLength(1);
    expect(kept[0]?.installed).not.toBeNull();
  });

  it("searches the label, the backend and the asset name", () => {
    const rows = rowsFor();
    expect(filterEngineRows(rows, "rocm", false).map((row) => row.backend)).toEqual(["rocm"]);
    expect(filterEngineRows(rows, "  ROCm ", false)).toHaveLength(1);
    expect(filterEngineRows(rows, "ubuntu-vulkan", false).map((row) => row.backend)).toEqual(["vulkan"]);
    expect(filterEngineRows(rows, "nothing-matches-this", false)).toHaveLength(0);
  });
});
