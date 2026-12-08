import { describe, expect, it } from "vitest";

import type { HardwareSnapshot } from "@/lib/status-bar";
import {
  modelFromPath,
  ramBreakdown,
  toRuntimeStats,
  vramSegments,
  type VramStat,
} from "@/shell/runtime";

/* The feed's two pieces of real logic: the probe payload → the shell's stats, and
 * a GGUF filename → a model name and quant.
 *
 * Neither is exercised by `shell.test.tsx`, which drives the bar through
 * `publishRuntime` and so would pass with the mapping deleted. What these guard is
 * the honesty rule the mapping exists for: a field with no producer must arrive as
 * `null`/absent and never as a zero, because the panel draws zero as a reading and
 * absent as an em dash.
 */

const READING: HardwareSnapshot = {
  cpu_percent: 34,
  ram_used_gb: 18.9,
  ram_total_gb: 32,
  gpu_vram_used_mb: 11673.6,
  gpu_vram_total_mb: 24576,
  gpu_temp_c: 62,
  llm_tokens_per_second: 38,
  llm_inference_active: true,
};

const BLIND: HardwareSnapshot = {
  cpu_percent: null,
  ram_used_gb: null,
  ram_total_gb: null,
  gpu_vram_used_mb: null,
  gpu_vram_total_mb: null,
  gpu_temp_c: null,
  llm_tokens_per_second: null,
  llm_inference_active: false,
};

describe("toRuntimeStats", () => {
  it("converts VRAM from the probe's MB to the panel's GB", () => {
    const { vram } = toRuntimeStats(READING, null);
    expect(vram).toEqual({ usedGb: 11.4, totalGb: 24 });
  });

  it("passes RAM and CPU through as read", () => {
    const stats = toRuntimeStats(READING, null);
    expect(stats.ram).toEqual({ usedGb: 18.9, totalGb: 32 });
    expect(stats.cpu).toEqual({ percent: 34 });
  });

  it("passes the GPU temperature through and still invents no utilisation", () => {
    // The temperature has a producer now — `_drm_gpu_temp_c` reads `temp1_input` from each DRM card's
    // `device/hwmon` directory, the same tree the VRAM figures come from — so `gpu` is no longer
    // hardcoded null. A busy-percentage is still in no sysfs node, and `{utilPercent: 0}` would draw an
    // idle GPU, which is a claim. This is the assertion that fails if someone "fills in" the
    // utilisation block later.
    const stats = toRuntimeStats(READING, null);
    expect(stats.gpu).toEqual({ tempC: 62 });
    expect(stats.gpu).not.toHaveProperty("utilPercent");
    expect(stats.gpu).not.toHaveProperty("gpuName");
  });

  it("draws no GPU block at all when the temperature could not be read", () => {
    // Off Linux, and on a driver with no hwmon node. `null`, not a zero: 0 °C is a reading.
    expect(toRuntimeStats(BLIND, null).gpu).toBeNull();
    expect(toRuntimeStats({ ...READING, gpu_temp_c: null }, null).gpu).toBeNull();
  });

  it("omits the breakdowns the probe cannot attribute", () => {
    const stats = toRuntimeStats(READING, null);
    expect(stats.ram).not.toHaveProperty("zocGb");
    expect(stats.vram).not.toHaveProperty("modelWeightsGb");
    expect(stats.vram).not.toHaveProperty("gpuName");
    expect(stats.cpu).not.toHaveProperty("cores");
    // …and the panel's two helpers agree, so the legend and the mono line are
    // skipped instead of printing 0.0 GB rows.
    expect(vramSegments(stats.vram as VramStat)).toBeNull();
    expect(ramBreakdown({ usedGb: 18.9, totalGb: 32 })).toBeNull();
  });

  it("nulls every meter when the probe reads nothing", () => {
    const stats = toRuntimeStats(BLIND, null);
    expect(stats).toEqual({ ram: null, vram: null, cpu: null, gpu: null, model: null });
  });

  it("treats a zero VRAM capacity as no GPU, not a full one", () => {
    // A machine with no GPU reports 0/0. Dividing by it would hand the Meter NaN.
    const stats = toRuntimeStats({ ...READING, gpu_vram_used_mb: 0, gpu_vram_total_mb: 0 }, null);
    expect(stats.vram).toBeNull();
  });

  it("carries the model through untouched", () => {
    expect(toRuntimeStats(READING, { name: "x", quant: "Q4_K_M" }).model).toEqual({
      name: "x",
      quant: "Q4_K_M",
    });
  });
});

describe("modelFromPath", () => {
  it("splits a GGUF filename into a name and its quant", () => {
    expect(modelFromPath("/models/qwen3-coder-30b-Q4_K_M.gguf")).toEqual({
      name: "qwen3-coder-30b",
      quant: "Q4_K_M",
    });
  });

  it("handles the other stamp shapes llama.cpp ships", () => {
    expect(modelFromPath("gemma-3-27b-it-q4_0.gguf")).toEqual({
      name: "gemma-3-27b-it",
      quant: "Q4_0",
    });
    expect(modelFromPath("phi-4-IQ3_XXS.gguf")).toEqual({ name: "phi-4", quant: "IQ3_XXS" });
    expect(modelFromPath("tiny.f16.gguf")).toEqual({ name: "tiny", quant: "F16" });
  });

  it("keeps the whole basename when there is no stamp", () => {
    // A bare id from the pool rather than a path. Reporting a made-up quant here
    // would put "Q4_K_M" in the status bar for a model nobody quantised.
    expect(modelFromPath("qwen3-coder-30b")).toEqual({ name: "qwen3-coder-30b" });
  });

  it("does not mistake a version number for a quant", () => {
    // The trap: `\bQ\d` against "Qwen3", and a lowercase-insensitive match against
    // any "q" in the name. Both would strip half the model's name away.
    expect(modelFromPath("/m/Qwen3-30B-A3B.gguf")).toEqual({ name: "Qwen3-30B-A3B" });
  });

  it("takes the basename off a Windows path", () => {
    expect(modelFromPath("C:\\models\\llama-3.1-8b-Q5_K_S.gguf")).toEqual({
      name: "llama-3.1-8b",
      quant: "Q5_K_S",
    });
  });
});
