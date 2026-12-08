/**
 * Registering a local model from Settings — 05-settings-pages.md §5.4, `features/settings/LocalModels.tsx`.
 *
 * The list arithmetic is what carries the risk, so it is what is asserted here. Two rules matter more than
 * the rest, and both are silent when broken:
 *
 *   - **Index 0 is "the default".** `useResidentModel`, the "No model is loaded · Load …" banner and the
 *     picker all read `loadLocalModels()[0]`. A promote that appended instead of moving would leave the
 *     user's chosen model registered and unused, with every surface still naming the old one.
 *   - **Re-picking a file must not reset its tuning.** `makeModelId` is derived from the path, so choosing
 *     the same `.gguf` twice hits the same record — one that may carry an `n_gpu_layers` set on Hardware or
 *     an `n_ctx` set on Advanced. Overwriting those with defaults would undo the user's work through a
 *     control that looks like it only adds a row.
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_HYBRID_GPU_LAYERS,
  DEFAULT_N_GPU_LAYERS,
  gpuLayersForExecutionMode,
  localExecutionMode,
  makeModelId,
  type LocalModel,
} from "@/lib/local-models";

import {
  addLocalModel,
  deriveModelName,
  deriveQuant,
  promoteToDefault,
  removeLocalModel,
  shortPath,
} from "../local-model-add";

const QWEN = "/home/u/models/qwen3-coder-30b-Q4_K_M.gguf";
const GEMMA = "/home/u/models/gemma-4-e2b-it.Q8_0.gguf";

function record(path: string, over: Partial<LocalModel> = {}): LocalModel {
  return { id: makeModelId(path), name: "existing", path, ...over };
}

describe("naming a picked file", () => {
  it("takes the filename without its directory or quantisation stamp", () => {
    // The same parse the status bar uses, so Settings and the bar cannot name one file two ways.
    expect(deriveModelName(QWEN)).toBe("qwen3-coder-30b");
    expect(deriveQuant(QWEN)).toBe("Q4_K_M");
    expect(deriveModelName(GEMMA)).toBe("gemma-4-e2b-it");
    expect(deriveQuant(GEMMA)).toBe("Q8_0");
  });

  it("keeps something usable for a file with no stamp at all", () => {
    expect(deriveModelName("/models/my-finetune.gguf")).toBe("my-finetune");
    expect(deriveQuant("/models/my-finetune.gguf")).toBeNull();
    // Windows separators, because a picked path comes from the OS dialog.
    expect(deriveModelName("C:\\models\\phi-4-Q6_K.gguf")).toBe("phi-4");
  });

  it("shows the tail of a path and leaves the whole one for the tooltip", () => {
    // The row shares its width with four controls; an absolute weights path wraps to three lines and
    // pushes them out of alignment, which is what the screenshot that prompted this showed.
    expect(shortPath(QWEN)).toBe("…/models/qwen3-coder-30b-Q4_K_M.gguf");
    expect(shortPath("C:\\models\\phi-4-Q6_K.gguf")).toBe("…/models/phi-4-Q6_K.gguf");
    // Nothing to shorten: no ellipsis, because a bare filename is not truncated.
    expect(shortPath("model.gguf")).toBe("model.gguf");
    expect(shortPath("/model.gguf")).toBe("/model.gguf");
  });
});

describe("adding a picked file", () => {
  it("registers it first, with the tuning defaults spelled out", () => {
    const next = addLocalModel([], QWEN);
    expect(next).toHaveLength(1);
    const added = next[0];
    expect(added?.id).toBe(makeModelId(QWEN));
    expect(added?.name).toBe("qwen3-coder-30b");
    expect(added?.path).toBe(QWEN);
    // Absent fields render as the em-dash on three pages until something writes them, so a new record
    // carries the defaults rather than nothing.
    expect(added?.n_gpu_layers).toBe(DEFAULT_N_GPU_LAYERS);
    expect(added?.n_ctx).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(added?.n_threads).toBeDefined();
    expect(added?.n_batch).toBeDefined();
    expect(added?.flash_attn).toBeDefined();
  });

  it("puts a new pick ahead of what was there", () => {
    const next = addLocalModel([record(GEMMA)], QWEN);
    expect(next.map((entry) => entry.path)).toEqual([QWEN, GEMMA]);
  });

  it("promotes an already-registered file instead of resetting its tuning", () => {
    // The regression this file exists for: the user tuned this model to 12 layers and a 128k context on
    // Hardware, then re-picked the same file. Both must survive.
    const tuned = record(QWEN, { name: "my tuned qwen", n_gpu_layers: 12, n_ctx: 131_072 });
    const next = addLocalModel([record(GEMMA), tuned], QWEN);
    expect(next.map((entry) => entry.path)).toEqual([QWEN, GEMMA]);
    expect(next[0]?.n_gpu_layers).toBe(12);
    expect(next[0]?.n_ctx).toBe(131_072);
    expect(next[0]?.name).toBe("my tuned qwen");
    // And no duplicate: one path is one record, whatever the name says.
    expect(next).toHaveLength(2);
  });
});

describe("promoting and removing", () => {
  it("moves the chosen model to index 0 rather than appending it", () => {
    const list = [record(GEMMA), record(QWEN)];
    const next = promoteToDefault(list, makeModelId(QWEN));
    expect(next.map((entry) => entry.path)).toEqual([QWEN, GEMMA]);
    expect(next).toHaveLength(2);
  });

  it("leaves the list alone when the id is not in it", () => {
    const list = [record(GEMMA)];
    expect(promoteToDefault(list, "local:nothing").map((entry) => entry.path)).toEqual([GEMMA]);
  });

  it("removes only the named registration", () => {
    const list = [record(GEMMA), record(QWEN)];
    const next = removeLocalModel(list, makeModelId(GEMMA));
    expect(next.map((entry) => entry.path)).toEqual([QWEN]);
    // Removing the default promotes whatever is next, because index 0 *is* the default.
    expect(next[0]?.path).toBe(QWEN);
  });

  it("never mutates the array it was given", () => {
    // These lists come straight from `loadLocalModels()`, which returns a cached array every other surface
    // is holding — mutating it would change what they render without a store notification.
    const list = [record(GEMMA), record(QWEN)];
    const before = list.map((entry) => entry.path);
    addLocalModel(list, "/models/new-Q4_K_M.gguf");
    promoteToDefault(list, makeModelId(QWEN));
    removeLocalModel(list, makeModelId(QWEN));
    expect(list.map((entry) => entry.path)).toEqual(before);
  });
});

describe("model execution choices", () => {
  it("maps CPU, hybrid, and GPU-first to the one persisted layer value", () => {
    expect(localExecutionMode(0)).toBe("cpu");
    expect(localExecutionMode(12)).toBe("hybrid");
    expect(localExecutionMode(99)).toBe("gpu");
    expect(gpuLayersForExecutionMode("cpu", 12)).toBe(0);
    expect(gpuLayersForExecutionMode("gpu", 12)).toBe(DEFAULT_N_GPU_LAYERS);
    expect(gpuLayersForExecutionMode("hybrid", 12)).toBe(12);
    expect(gpuLayersForExecutionMode("hybrid", 99)).toBe(DEFAULT_HYBRID_GPU_LAYERS);
  });
});
