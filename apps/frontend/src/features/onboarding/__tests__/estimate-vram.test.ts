/**
 * The unit tests §3.5 names in the same sentence as the function — 03-onboarding.md §3.5.
 *
 * Every assertion here is a *property*, never one of the design's illustrative figures. The Runtime
 * frame pairs "17.2 GB download" with "11.4 GB of 12 GB VRAM" at 48/48 layers, which is not a thing
 * that can happen; asserting it would pin the arithmetic to a drawing's rounding error. What the
 * strip actually needs to be true is that it moves the right way when a slider moves, and that is
 * what is checked.
 */

import { describe, expect, it } from "vitest";

import {
  ATTENTION_BYTES_PER_TOKEN,
  ATTENTION_BYTES_PER_TOKEN_FLASH,
  COMPUTE_FLOOR_BYTES,
  CONTEXT_STEPS,
  KV_BYTES_PER_TOKEN_PER_LAYER,
  THIN_HEADROOM_FRACTION,
  estimateVram,
  snapContext,
  type EstimateSettings,
} from "../estimate-vram";

const GB = 1024 * 1024 * 1024;

/** The export's own recommended model: 17.2 GB, and a 30B-class layer count. */
const MODEL = { sizeBytes: 17.2 * 1000 * 1000 * 1000, layers: 48 };
const VRAM_12GB = 12 * GB;

const BASE: EstimateSettings = {
  gpuLayers: 48,
  contextTokens: 32768,
  flashAttention: true,
  quantizeKvCache: false,
};

function at(patch: Partial<EstimateSettings>, vram: number | null = VRAM_12GB) {
  return estimateVram(MODEL, { ...BASE, ...patch }, vram);
}

describe("estimateVram", () => {
  it("never decreases as layers move onto the GPU, and strictly grows overall", () => {
    let previous = -1;
    for (let layers = 0; layers <= MODEL.layers; layers += 1) {
      const total = at({ gpuLayers: layers }).totalBytes;
      expect(total).toBeGreaterThanOrEqual(previous);
      previous = total;
    }
    // Non-decreasing alone would pass for a constant. The endpoints must differ.
    expect(at({ gpuLayers: 48 }).totalBytes).toBeGreaterThan(at({ gpuLayers: 0 }).totalBytes);
  });

  it("never decreases as the context grows, and strictly grows overall", () => {
    let previous = -1;
    for (const contextTokens of CONTEXT_STEPS) {
      const total = at({ contextTokens }).totalBytes;
      expect(total).toBeGreaterThanOrEqual(previous);
      previous = total;
    }
    expect(at({ contextTokens: 262144 }).totalBytes).toBeGreaterThan(
      at({ contextTokens: 4096 }).totalBytes,
    );
  });

  it("weights scale with the offloaded fraction and nothing else", () => {
    expect(at({ gpuLayers: 0 }).weightBytes).toBe(0);
    expect(at({ gpuLayers: 24 }).weightBytes).toBeCloseTo(MODEL.sizeBytes / 2, 0);
    expect(at({ gpuLayers: 48 }).weightBytes).toBe(MODEL.sizeBytes);
    // Context has no say in how much of the file is resident.
    expect(at({ gpuLayers: 24, contextTokens: 4096 }).weightBytes).toBe(
      at({ gpuLayers: 24, contextTokens: 262144 }).weightBytes,
    );
  });

  it("quantizing the K/V cache to Q8 halves exactly the cache", () => {
    const fp16 = at({ quantizeKvCache: false });
    const q8 = at({ quantizeKvCache: true });
    expect(q8.kvCacheBytes).toBe(fp16.kvCacheBytes / 2);
    expect(q8.kvCacheBytes).toBeGreaterThan(0);
    // …and leaves the other two terms alone, so the saving is attributable.
    expect(q8.weightBytes).toBe(fp16.weightBytes);
    expect(q8.overheadBytes).toBe(fp16.overheadBytes);
  });

  it("the cache is per offloaded layer, not per model layer", () => {
    const half = at({ gpuLayers: 24 });
    const full = at({ gpuLayers: 48 });
    expect(half.kvCacheBytes).toBe(full.kvCacheBytes / 2);
    expect(full.kvCacheBytes).toBe(BASE.contextTokens * 48 * KV_BYTES_PER_TOKEN_PER_LAYER);
  });

  it("flash attention lowers the per-token workspace and only that", () => {
    const on = at({ flashAttention: true });
    const off = at({ flashAttention: false });
    expect(on.overheadBytes).toBeLessThan(off.overheadBytes);
    expect(off.overheadBytes - on.overheadBytes).toBe(
      BASE.contextTokens * (ATTENTION_BYTES_PER_TOKEN - ATTENTION_BYTES_PER_TOKEN_FLASH),
    );
    expect(on.kvCacheBytes).toBe(off.kvCacheBytes);
  });

  it("takes no VRAM at all with nothing offloaded", () => {
    const cpuOnly = at({ gpuLayers: 0 });
    expect(cpuOnly).toMatchObject({
      weightBytes: 0,
      kvCacheBytes: 0,
      overheadBytes: 0,
      totalBytes: 0,
      thin: false,
    });
    // The compute floor is a cost of offloading, so it must not appear here.
    expect(cpuOnly.totalBytes).toBeLessThan(COMPUTE_FLOOR_BYTES);
  });

  it("charges the compute floor as soon as one layer is offloaded", () => {
    expect(at({ gpuLayers: 1 }).overheadBytes).toBeGreaterThanOrEqual(COMPUTE_FLOOR_BYTES);
  });

  it("clamps the layer slider at both ends", () => {
    expect(at({ gpuLayers: 999 }).totalBytes).toBe(at({ gpuLayers: 48 }).totalBytes);
    expect(at({ gpuLayers: -7 }).totalBytes).toBe(at({ gpuLayers: 0 }).totalBytes);
    expect(at({ contextTokens: -4096 }).kvCacheBytes).toBe(0);
  });

  it("survives a non-finite slider value instead of reporting NaN", () => {
    const nan = at({ gpuLayers: Number.NaN });
    expect(Number.isFinite(nan.totalBytes)).toBe(true);
    expect(nan.totalBytes).toBe(at({ gpuLayers: 0 }).totalBytes);
  });

  it("reports no fraction and no warning when VRAM was never read", () => {
    for (const vram of [null, 0, Number.NaN]) {
      const unknown = at({}, vram);
      expect(unknown.fraction).toBeNull();
      // "thin" is a comparison, and there is nothing to compare against.
      expect(unknown.thin).toBe(false);
      expect(unknown.totalBytes).toBeGreaterThan(0);
    }
  });

  it("flips to thin exactly at the headroom threshold", () => {
    const estimate = at({});
    // Size the card so the estimate lands just under, then just over the threshold.
    const roomy = estimate.totalBytes / (THIN_HEADROOM_FRACTION - 0.01);
    const tight = estimate.totalBytes / (THIN_HEADROOM_FRACTION + 0.01);
    expect(at({}, roomy).thin).toBe(false);
    expect(at({}, tight).thin).toBe(true);
    expect(at({}, tight).fraction).toBeGreaterThan(THIN_HEADROOM_FRACTION);
  });

  it("treats an unknown layer count as fully offloaded rather than as zero", () => {
    const noLayers = estimateVram({ sizeBytes: MODEL.sizeBytes, layers: 0 }, BASE, VRAM_12GB);
    expect(noLayers.weightBytes).toBe(MODEL.sizeBytes);
    // No layer count means no per-layer cache figure either — the cache term drops out.
    expect(noLayers.kvCacheBytes).toBe(0);
    expect(estimateVram({ sizeBytes: MODEL.sizeBytes, layers: 0 }, { ...BASE, gpuLayers: 0 }, VRAM_12GB))
      .toMatchObject({ weightBytes: 0, totalBytes: 0 });
  });

  it("ignores a negative model size instead of crediting VRAM back", () => {
    expect(estimateVram({ sizeBytes: -1e9, layers: 48 }, BASE, VRAM_12GB).weightBytes).toBe(0);
  });
});

describe("snapContext", () => {
  it("only ever returns a legal step", () => {
    for (const tokens of [0, 1, 4095, 4096, 5000, 32767, 32768, 200000, 1e9]) {
      expect(CONTEXT_STEPS).toContain(snapContext(tokens));
    }
  });

  it("rounds down, so a saved value never silently grows the context", () => {
    expect(snapContext(32767)).toBe(16384);
    expect(snapContext(32768)).toBe(32768);
    expect(snapContext(32769)).toBe(32768);
  });

  it("clamps below the floor and above the ceiling", () => {
    expect(snapContext(0)).toBe(CONTEXT_STEPS[0]);
    expect(snapContext(-1)).toBe(CONTEXT_STEPS[0]);
    expect(snapContext(1e9)).toBe(CONTEXT_STEPS.at(-1));
  });

  it("is idempotent, which is what makes it safe on every hydration", () => {
    for (const step of CONTEXT_STEPS) expect(snapContext(snapContext(step))).toBe(step);
  });
});

describe("CONTEXT_STEPS", () => {
  it("is strictly increasing powers of two, so the slider index is the exponent", () => {
    for (let i = 1; i < CONTEXT_STEPS.length; i += 1) {
      expect(CONTEXT_STEPS[i]).toBe(CONTEXT_STEPS[i - 1]! * 2);
    }
    expect(CONTEXT_STEPS[0]).toBe(4096);
    expect(CONTEXT_STEPS.at(-1)).toBe(262144);
  });
});
