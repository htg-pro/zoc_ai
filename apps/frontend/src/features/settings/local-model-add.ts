/**
 * Adding, promoting and removing a local model — the list arithmetic behind Settings → Model Defaults.
 *
 * ## Why "default" means index 0 and nothing else
 *
 * Every surface that asks "which local model is this machine's" reads `loadLocalModels()[0]`:
 * `local-model-edit.ts`'s `useResidentModel`, `shell/runtime.ts`'s `useMissingModel` (the "No model is
 * loaded · Load …" banner), and the picker's own default. So a `default: true` field would be a second
 * source of truth for a question the array order already answers — and the two would disagree the first
 * time something wrote one without the other. Promoting a model is therefore a move, not a flag.
 *
 * ## Why a picked file never overwrites the record it matches
 *
 * `makeModelId` is derived from the absolute path, so choosing the same `.gguf` twice produces the same
 * id. That file may already have a tuned `n_gpu_layers`/`n_ctx` — set in the wizard, or on Advanced, or
 * on Hardware — and re-picking it must not silently reset those to the defaults. It promotes the existing
 * record instead, which is what a user re-picking a file is actually asking for.
 *
 * Pure and separate from the component for the reason `local-model-edit.ts` gives: this is the part worth
 * asserting, and a `.tsx` that exports helpers beside a component cannot be hot-reloaded.
 */

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_FLASH_ATTN,
  DEFAULT_N_BATCH,
  DEFAULT_N_GPU_LAYERS,
  DEFAULT_N_THREADS,
  makeModelId,
  type LocalModel,
} from "@/lib/local-models";
import { modelFromPath } from "@/shell/runtime";

/**
 * The display name for a picked file: the filename, with its quantisation stamp taken out.
 *
 * `modelFromPath` is the status bar's own parser, reused rather than re-written — it is what turns
 * `qwen3-coder-30b-Q4_K_M.gguf` into `qwen3-coder-30b` + `Q4_K_M`, and a second implementation here would
 * be the drift where Settings and the bar name the same weights differently.
 */
export function deriveModelName(path: string): string {
  const parsed = modelFromPath(path);
  // A file called `Q4_K_M.gguf` parses to an empty name; the raw filename is a worse label than nothing
  // only if there is something better, and here there is not.
  return parsed.name.trim() === "" ? (path.split(/[\\/]/u).pop() ?? path) : parsed.name;
}

/** `Q4_K_M`, or `null` when the filename carries no stamp. */
export function deriveQuant(path: string): string | null {
  return modelFromPath(path).quant ?? null;
}

/**
 * `…/models/qwen3-coder-30b-Q4_K_M.gguf` — the tail of a path, for a row that has one line for it.
 *
 * A weights path is routinely 60–90 characters and the row's description shares its width with three
 * controls, so the full string wraps to three lines and pushes the buttons out of alignment. The last two
 * segments are the part that identifies the file to the person who chose it; the full path stays reachable
 * as the row's `title`, which is where the design puts detail that does not fit.
 */
export function shortPath(path: string, keep = 2): string {
  const parts = path.split(/[\\/]/u).filter((part) => part.length > 0);
  if (parts.length <= keep) return path;
  return `…/${parts.slice(-keep).join("/")}`;
}

/**
 * Add a picked `.gguf` as the default, or promote the record that file already has.
 *
 * Returns the same array (by value) when the picked file is already first, so a caller can skip the write
 * — re-picking the current default is a no-op, not a save.
 */
export function addLocalModel(existing: readonly LocalModel[], path: string): LocalModel[] {
  const id = makeModelId(path);
  const already = existing.find((entry) => entry.id === id);
  if (already !== undefined) return promoteToDefault(existing, id);

  const next: LocalModel = {
    id,
    name: deriveModelName(path),
    path,
    // The tuning defaults, spelled out rather than left absent: `llama_server.rs` reads these to build its
    // argv, and Advanced/Hardware edit them from here on. A record with no `n_gpu_layers` renders as the
    // em-dash on three pages until something writes one.
    n_gpu_layers: DEFAULT_N_GPU_LAYERS,
    n_ctx: DEFAULT_CONTEXT_WINDOW,
    n_threads: DEFAULT_N_THREADS,
    n_batch: DEFAULT_N_BATCH,
    flash_attn: DEFAULT_FLASH_ATTN,
  };
  // First, because a user who just chose a file means to use it.
  return [next, ...existing];
}

/** Move one model to the front — the whole meaning of "make this the default". */
export function promoteToDefault(existing: readonly LocalModel[], id: string): LocalModel[] {
  const found = existing.find((entry) => entry.id === id);
  if (found === undefined) return [...existing];
  return [found, ...existing.filter((entry) => entry.id !== id)];
}

/**
 * Drop one model from the list.
 *
 * The weights stay on disk, deliberately: this list is a registration, the `.gguf` is the user's file, and
 * a Settings row that deleted 20 GB because someone tidied a list would be unforgivable. The row says so.
 */
export function removeLocalModel(existing: readonly LocalModel[], id: string): LocalModel[] {
  return existing.filter((entry) => entry.id !== id);
}
