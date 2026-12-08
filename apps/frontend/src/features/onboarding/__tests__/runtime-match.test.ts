/**
 * The runtime the probe picks, and the four cards it picks from — 03-onboarding.md §3.2.
 *
 * §3.2's own sentence is the contract: "ZOC picked a runtime that matches your GPU. Everything below is
 * detected, not guessed." It was neither. The probe returned a VRAM byte count and nothing else, so the step
 * hardcoded CUDA as `recommended` and only fell back to CPU when no VRAM was found — which means an AMD
 * machine was shown NVIDIA's runtime, told it was detected, and would have failed to load. There was no
 * ROCm card at all.
 *
 * These assertions are about the decision, not the rendering: `recommendedRuntime` is pure, so the
 * interesting machines (AMD, NVIDIA-on-nouveau, Intel, headless) are four objects rather than four fixtures.
 */
import { describe, expect, it } from "vitest";

import type { HardwareProfile } from "@/lib/tauri-bridge";

import { recommendedRuntime, RUNTIME_LABEL } from "../store";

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
    cpu_model: "Test CPU",
    cpu_threads: 12,
    cpu_cores: 6,
    ...patch,
  };
}

describe("the runtime matches the GPU that was detected (§3.2)", () => {
  it("picks a Vulkan candidate for an AMD card without claiming ROCm compatibility", () => {
    // The bug this whole change is about: this machine used to be offered CUDA.
    expect(
      recommendedRuntime(
        profile({ gpu_vendor: "amd", gpu_driver: "amdgpu", gpu_count: 2, gpu_memory_gb: 12 }),
      ),
    ).toBe("vulkan");
  });

  it("picks CUDA for an NVIDIA card on the proprietary driver", () => {
    expect(
      recommendedRuntime(
        profile({ gpu_vendor: "nvidia", gpu_driver: "nvidia", gpu_count: 1, gpu_memory_gb: 24 }),
      ),
    ).toBe("cuda");
  });

  it("picks Vulkan for an NVIDIA card on nouveau, because that card has no CUDA", () => {
    /* The driver outranks the vendor id, and this is why: nouveau is a real, common configuration on which
     * the CUDA runtime cannot initialise. Keying off the vendor alone would recommend a runtime that fails
     * at load and blame the model. */
    expect(
      recommendedRuntime(
        profile({ gpu_vendor: "nvidia", gpu_driver: "nouveau", gpu_count: 1, gpu_memory_gb: 8 }),
      ),
    ).toBe("vulkan");
  });

  it("picks Vulkan for Intel graphics", () => {
    expect(
      recommendedRuntime(
        profile({ gpu_vendor: "intel", gpu_driver: "i915", gpu_count: 1, gpu_memory_gb: 2 }),
      ),
    ).toBe("vulkan");
  });

  it("picks CPU when no card was found at all", () => {
    expect(recommendedRuntime(profile({}))).toBe("cpu");
    expect(recommendedRuntime(profile({ gpu_count: 0 }))).toBe("cpu");
  });

  it("picks CPU when the probe itself did not answer", () => {
    // Outside the desktop shell there is no probe. CPU is the only backend that is certainly available.
    expect(recommendedRuntime(null)).toBe("cpu");
  });

  it("recommends a GPU runtime for a card whose VRAM could not be read", () => {
    /* A driver that exposes no `mem_info_vram_total` still has a compute stack — the card is there, and the
     * VRAM figure is what is missing. Falling back to CPU here would throw away a working GPU. */
    expect(
      recommendedRuntime(
        profile({ gpu_vendor: "amd", gpu_driver: "amdgpu", gpu_count: 1, gpu_memory_gb: null }),
      ),
    ).toBe("vulkan");
  });
});

describe("every backend has a label", () => {
  it("names all four, so no surface can draw a raw key", () => {
    // The union and the map are separate declarations; this is what keeps a fifth backend from shipping
    // half-labelled.
    expect(RUNTIME_LABEL.cuda).toBe("CUDA");
    expect(RUNTIME_LABEL.rocm).toBe("ROCm");
    expect(RUNTIME_LABEL.vulkan).toBe("Vulkan");
    expect(RUNTIME_LABEL.cpu).toBe("CPU only");
  });
});
