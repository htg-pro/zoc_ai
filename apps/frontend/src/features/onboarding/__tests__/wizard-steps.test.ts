import { describe, expect, it } from "vitest";
import type { CatalogFile } from "@zoc-studio/shared-types";
import {
  CATALOG_PICKS,
  CATALOG_REPOS,
  FIRST_TASK_PROMPT,
  INITIAL_WIZARD_STATE,
  WIZARD_STEPS,
  canAdvance,
  catalogRepoFor,
  describeHardware,
  describeRecommendation,
  nextStep,
  pickCatalogFile,
  previousStep,
  stepIndex,
  type HardwareInfo,
  type WizardState,
} from "../wizard-steps";

const state = (over: Partial<WizardState> = {}): WizardState => ({
  ...INITIAL_WIZARD_STATE,
  ...over,
});

const hardware = (over: Partial<HardwareInfo> = {}): HardwareInfo => ({
  detected: true,
  gpu_memory_gb: 12,
  system_memory_gb: 32,
  recommendation: {
    model: "Qwen2.5-Coder-14B-Instruct",
    quantization: "Q4_K_M",
    approx_size_gb: 9,
    gpu_layers: 999,
    reason: "plenty of VRAM",
  },
  ...over,
});

describe("wizard steps", () => {
  it("has the six documented steps in order", () => {
    expect([...WIZARD_STEPS]).toEqual([
      "welcome",
      "workspace",
      "model",
      "hardware",
      "telemetry",
      "ready",
    ]);
  });

  it("advances and retreats without running off either end", () => {
    expect(nextStep("welcome")).toBe("workspace");
    expect(nextStep("ready")).toBe("ready");
    expect(previousStep("workspace")).toBe("welcome");
    expect(previousStep("welcome")).toBe("welcome");
  });

  it("reports a monotonic step index", () => {
    const indexes = WIZARD_STEPS.map(stepIndex);
    expect(indexes).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("starts with nothing selected", () => {
    expect(INITIAL_WIZARD_STATE.step).toBe("welcome");
    expect(INITIAL_WIZARD_STATE.modelChoice).toBeNull();
  });
});

describe("canAdvance", () => {
  it("blocks the model step until a model is actually configured", () => {
    expect(canAdvance(state({ step: "model" }))).toBe(false);
    expect(canAdvance(state({ step: "model", modelChoice: "local" }))).toBe(false);
    expect(canAdvance(state({ step: "model", modelChoice: "local", modelPath: "/m.gguf" }))).toBe(
      true,
    );
    expect(canAdvance(state({ step: "model", modelChoice: "cloud" }))).toBe(false);
    expect(canAdvance(state({ step: "model", modelChoice: "cloud", cloudKey: "sk-x" }))).toBe(true);
  });

  it("treats whitespace-only input as unset", () => {
    expect(canAdvance(state({ step: "model", modelChoice: "local", modelPath: "   " }))).toBe(
      false,
    );
    expect(canAdvance(state({ step: "model", modelChoice: "cloud", cloudKey: "  " }))).toBe(false);
  });

  it("never blocks the other steps", () => {
    for (const step of WIZARD_STEPS) {
      if (step === "model") continue;
      expect(canAdvance(state({ step })), step).toBe(true);
    }
  });
});

describe("describeHardware", () => {
  it("summarises GPU and RAM", () => {
    expect(describeHardware(hardware())).toBe("GPU: 12.0 GB VRAM · RAM: 32.0 GB");
  });

  it("says so when there is no GPU", () => {
    expect(describeHardware(hardware({ gpu_memory_gb: null }))).toContain("none detected");
  });

  it("is honest when nothing was detected", () => {
    expect(describeHardware(null)).toMatch(/couldn't detect/i);
    expect(describeHardware(hardware({ detected: false }))).toMatch(/couldn't detect/i);
  });
});

describe("describeRecommendation", () => {
  it("names the model and quantisation", () => {
    expect(describeRecommendation(hardware())).toBe("Qwen2.5-Coder-14B-Instruct (Q4_K_M)");
  });

  it("is empty without hardware info", () => {
    expect(describeRecommendation(null)).toBe("");
  });
});

describe("pickCatalogFile", () => {
  const file = (over: Partial<CatalogFile> = {}): CatalogFile => ({
    repo_id: "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
    filename: "qwen2.5-coder-7b-instruct-q4_k_m.gguf",
    quant: "Q4_K_M",
    size_bytes: 4_700_000_000,
    shard_index: null,
    shard_count: null,
    fit: "fits",
    ...over,
  });

  it("prefers the recommended quantization", () => {
    const picked = pickCatalogFile(
      [file({ filename: "a.gguf", quant: "Q8_0", size_bytes: 8_000_000_000 }), file()],
      "Q4_K_M",
    );
    // Not the largest: the tier was chosen *for* Q4_K_M, and picking Q8_0 discards that arithmetic.
    expect(picked?.quant).toBe("Q4_K_M");
  });

  it("matches a quantization case-insensitively", () => {
    expect(pickCatalogFile([file({ quant: "q4_k_m" })], "Q4_K_M")).not.toBeNull();
  });

  it("refuses a shard set, even when it is the recommended quantization", () => {
    // `model_catalog_download_start` takes one filename, so a shard set's first file is a fifth of a
    // model — and a `LocalModel` pointing at it is worse than no download at all.
    const sharded = file({
      filename: "…-Q4_K_M-00001-of-00005.gguf",
      shard_index: 1,
      shard_count: 5,
    });
    expect(pickCatalogFile([sharded], "Q4_K_M")).toBeNull();
  });

  it("falls back to the largest that will run, never to one that exceeds the machine", () => {
    const picked = pickCatalogFile(
      [
        file({ filename: "small.gguf", quant: "Q3_K_S", size_bytes: 3_000_000_000, fit: "fits" }),
        file({ filename: "mid.gguf", quant: "Q5_K_M", size_bytes: 5_000_000_000, fit: "tight" }),
        file({ filename: "big.gguf", quant: "Q8_0", size_bytes: 8_000_000_000, fit: "exceeds" }),
      ],
      "Q4_K_M",
    );
    expect(picked?.filename).toBe("mid.gguf");
  });

  it("treats an unmeasured fit as eligible", () => {
    // `null` is "Rust did not measure", not "too large". Refusing it would make every download
    // impossible on a machine whose hardware probe failed.
    expect(pickCatalogFile([file({ quant: "Q6_K", fit: null })], "Q4_K_M")?.quant).toBe("Q6_K");
  });

  it("reports nothing rather than something wrong", () => {
    expect(pickCatalogFile([], "Q4_K_M")).toBeNull();
    expect(pickCatalogFile([file({ quant: "Q8_0", fit: "exceeds" })], "Q4_K_M")).toBeNull();
  });
});

describe("constants", () => {
  it("offers the documented models as catalog coordinates, not as browser links", () => {
    // ui-rebuild 5.4: the three picks survived; their `url` became a repo id, because the download
    // happens in the app now. A pick whose repo is not in `CATALOG_REPOS` is a download that 404s.
    expect(CATALOG_PICKS.length).toBeGreaterThanOrEqual(2);
    const names = CATALOG_PICKS.map((m) => m.name).join(" ");
    expect(names).toContain("Qwen2.5-Coder-7B");
    expect(names).toContain("Llama-3.1-8B");
    for (const entry of CATALOG_PICKS) {
      expect(entry.repoId).toContain("/");
      expect(Object.values(CATALOG_REPOS)).toContain(entry.repoId);
      expect(entry.quant.length).toBeGreaterThan(0);
    }
  });

  it("has a repo for every model the hardware probe can recommend", () => {
    // The five tiers plus the fallback in `hardware_probe.py`'s `PROFILE_TIERS` / `_SMALLEST_MODEL`.
    // A name missing here is not a crash — it is a first run that silently falls back to asking the
    // user to find a `.gguf` themselves, which is the defect UR3.5 is about.
    for (const model of [
      "Qwen2.5-Coder-32B-Instruct",
      "Qwen2.5-Coder-14B-Instruct",
      "Qwen2.5-Coder-7B-Instruct",
      "Qwen2.5-Coder-1.5B-Instruct",
      "Llama-3.1-8B-Instruct",
    ]) {
      expect(catalogRepoFor(model)).not.toBeNull();
    }
    expect(catalogRepoFor("Some-Model-Nobody-Ships")).toBeNull();
  });

  it("pre-fills the documented first task", () => {
    expect(FIRST_TASK_PROMPT).toBe("Explain the main entry point of this workspace.");
  });
});
