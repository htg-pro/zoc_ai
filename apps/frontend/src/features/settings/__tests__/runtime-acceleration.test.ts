/**
 * Settings → Runtime's pure logic — 05-settings-pages.md §5.9, `features/settings/engine-labels.ts`.
 *
 * Two groups, because the page answers two questions with the same module.
 *
 * **What the engine did.** Acceleration is a pair of readings: what the machine could run
 * (`recommendedRuntime`, asserted in `features/onboarding/__tests__/runtime-match.test.ts`) and what the
 * engine actually did, which is `offloadReading`. The branch worth a test of its own is the one that is
 * easiest to get wrong: `gpu_offload_unsupported` is `false` on an engine that has never been handed a
 * model, because the field is what `llama-server` printed on stderr when it was given `-ngl` — so
 * `false` means "has not said", and reading it as "GPU offload works" would put an accelerated claim on
 * a page whose whole job is to not make one.
 *
 * **What the registry offers.** The build rows' labels and install states. `progressLine` is asserted
 * against real figures from release `b10566` so a swapped unit or a dropped step shows up here rather
 * than mid-download.
 */
import { describe, expect, it } from "vitest";

import { MISSING } from "@/lib/format-elapsed";

import type { EngineInstallProgress, LlamaCppStatus } from "@/lib/tauri-bridge";

import {
  backendLabel,
  isRunning,
  offloadReading,
  progressLine,
  recommendationGap,
} from "../engine-labels";

/** A ready supervisor with nothing loaded — every reading below is a patch of this. */
const READY: LlamaCppStatus = {
  running: true,
  state: "ready",
  host: "127.0.0.1",
  port: 8080,
  base_url: "http://127.0.0.1:8080",
  loaded_model_id: null,
  loaded_model_path: null,
  n_gpu_layers: null,
  n_ctx: null,
  n_threads: null,
  n_batch: null,
  temperature: null,
  top_p: null,
  top_k: null,
  repeat_penalty: null,
  max_tokens: null,
  flash_attn: null,
  last_error: null,
};

function status(patch: Partial<LlamaCppStatus>): LlamaCppStatus {
  return { ...READY, ...patch };
}

describe("the offload reading", () => {
  it("says nothing at all when Desktop_Core did not answer", () => {
    const reading = offloadReading(null);
    expect(reading.label).toBe(MISSING);
    expect(reading.tone).toBe("neutral");
  });

  it("never reads an unloaded engine's false as a working GPU", () => {
    // The regression this file exists for: `gpu_offload_unsupported` is absent here, exactly as it is on
    // a shell that has started the engine and loaded nothing.
    const reading = offloadReading(status({ n_gpu_layers: null }));
    expect(reading.label).toBe("not loaded");
    expect(reading.tone).toBe("neutral");
    expect(reading.detail).not.toMatch(/GPU/u);
  });

  it("reports a CPU-only build as the engine's own statement", () => {
    // What `scripts/build_llamacpp.py` ships off macOS: `-ngl` accepted, one warning, zero layers moved.
    const reading = offloadReading(
      status({ loaded_model_id: "qwen3-30b", n_gpu_layers: 0, gpu_offload_unsupported: true }),
    );
    expect(reading.label).toBe("no GPU backend");
    expect(reading.tone).toBe("del");
  });

  it("reports the layers the engine placed, not the ones requested", () => {
    const reading = offloadReading(status({ loaded_model_id: "qwen3-30b", n_gpu_layers: 48 }));
    expect(reading.label).toBe("48 layers on GPU");
    expect(reading.tone).toBe("add");
    expect(reading.detail).toContain("qwen3-30b");
  });

  it("separates a load that asked for no offload from a build that cannot", () => {
    const reading = offloadReading(status({ loaded_model_id: "qwen3-30b", n_gpu_layers: 0 }));
    expect(reading.label).toBe("0 layers");
    // `warn`, not `del`: the model is serving and the layer count is a setting, not a broken build.
    expect(reading.tone).toBe("warn");
  });

  it("draws the em-dash when a resident model has no layer count", () => {
    const reading = offloadReading(status({ loaded_model_id: "qwen3-30b", n_gpu_layers: null }));
    expect(reading.label).toBe(MISSING);
    expect(reading.tone).toBe("neutral");
  });
});

describe("the engine registry's rows", () => {
  const progress = (patch: Partial<EngineInstallProgress>): EngineInstallProgress => ({
    id: "b10566-vulkan-x64",
    build: "b10566",
    asset: "llama-b10566-bin-ubuntu-vulkan-x64.tar.gz",
    state: "downloading",
    bytes_downloaded: 0,
    bytes_total: 33_296_263,
    bytes_per_sec: 0,
    eta_seconds: null,
    error: null,
    server_path: null,
    ...patch,
  });

  it("names a build the way the release does", () => {
    // The variant is part of the name because two CUDA builds ship per release and "CUDA" alone would
    // make the 12.4 and 13.3 rows identical.
    expect(backendLabel("cuda", "12.4")).toBe("CUDA 12.4");
    expect(backendLabel("vulkan", null)).toBe("Vulkan");
    expect(backendLabel("sycl", "fp16")).toBe("SYCL fp16");
    expect(backendLabel("rocm", "7.14")).toBe("ROCm 7.14");
    // Not "CPU only" — that is the wizard's word for a runtime choice, not the name of a build.
    expect(backendLabel("cpu", null)).toBe("CPU");
  });

  it("reports the bytes while downloading and the step when there are no bytes to report", () => {
    const downloading = progressLine(
      progress({ bytes_downloaded: 16_648_131, bytes_per_sec: 4_100_000, eta_seconds: 4 }),
    );
    expect(downloading).toContain("16.6 MB of 33.3 MB");
    expect(downloading).toContain("4.1 MB/s");
    expect(downloading).toContain("4s left");

    // Verifying and unpacking move no bytes; naming the step is what stops a still bar reading as a hang.
    expect(progressLine(progress({ state: "verifying" }))).toBe(
      "Checking the SHA-256 of 33.3 MB",
    );
    expect(progressLine(progress({ state: "unpacking" }))).toBe("Unpacking the archive");
    // An error shows the reason Desktop_Core gave, not a generic failure.
    expect(progressLine(progress({ state: "error", error: "failed its checksum" }))).toBe(
      "failed its checksum",
    );
    expect(progressLine(progress({ state: "error", error: null }))).toBe("The install failed");
  });

  it("keeps the cancel button only while the install is actually running", () => {
    for (const state of ["queued", "downloading", "verifying", "unpacking"] as const) {
      expect(isRunning(progress({ state }), "b10566-vulkan-x64"), state).toBe(true);
    }
    for (const state of ["complete", "cancelled", "error"] as const) {
      expect(isRunning(progress({ state }), "b10566-vulkan-x64"), state).toBe(false);
    }
    // Another row's install is not this row's.
    expect(isRunning(progress({}), "b10566-cpu-x64")).toBe(false);
    expect(isRunning(null, "b10566-vulkan-x64")).toBe(false);
  });

  it("explains a recommended backend upstream does not publish", () => {
    // The AMD Linux case: the probe says ROCm, and release b10566 ships no Ubuntu ROCm build.
    const message = recommendationGap({
      build: "b10566",
      recommended: "rocm",
      recommended_available: false,
      os: "ubuntu",
      arch: "x64",
      builds: [],
    });
    expect(message).toContain("ROCm");
    expect(message).toContain("b10566");
    expect(message).toContain("ubuntu-x64");
    // And it names what to do instead, rather than only what is missing.
    expect(message).toContain("Vulkan");
  });
});
