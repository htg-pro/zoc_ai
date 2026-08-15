/**
 * Turning a finished download into a `LocalModel` (doc/requirements.md R4).
 *
 * Two pure functions, kept out of `ModelCatalog.tsx` so both are testable
 * without a renderer. Neither creates a *new* registration path: the caller
 * feeds their output into the same `addLocalModel` handler a hand-browsed file
 * goes through (R4.1), which is why there is no "catalog model" type here — the
 * result is an ordinary {@link LocalModel}.
 */

import { DEFAULT_CONTEXT_WINDOW, DEFAULT_N_GPU_LAYERS, type LocalModel } from "./local-models";
import { makeModelId } from "./local-models";
import { modelCatalogContextLength, type DownloadProgress } from "./model-catalog";

/**
 * The name a downloaded model appears under in the picker (R4.1).
 *
 * Built from the **repo name plus quantization**, not from the filename, for two
 * reasons that only show up on real Hub repos:
 *
 * - A shard set's first file is named `…-Q8_0-00001-of-00003.gguf`, and
 *   `deriveNameFromPath` would surface that whole suffix as the model's name.
 * - Two quantizations of the same model must be distinguishable in the picker,
 *   so the quant belongs in the name — but appending it to a filename that
 *   *already* contains it yields `Model-Q4_K_M (Q4_K_M)`.
 *
 * The trailing `-GGUF` that nearly every quantized repo carries is dropped: it
 * describes the format, and every model in this list is a GGUF.
 *
 * @example catalogModelName("bartowski/Meta-Llama-3.1-8B-Instruct-GGUF", "Q4_K_M")
 *          // → "Meta-Llama-3.1-8B-Instruct (Q4_K_M)"
 */
export function catalogModelName(repoId: string, quant: string | null): string {
  const bare = repoId.slice(repoId.indexOf("/") + 1).replace(/[-_.]?GGUF$/i, "");
  const base = bare.length > 0 ? bare : repoId;
  return quant ? `${base} (${quant})` : base;
}

/**
 * The quantization a GGUF filename encodes, or `null` when it encodes none.
 *
 * The shard counter is stripped first: `-Q8_0-00001-of-00003` puts the counter exactly where the quant
 * would otherwise sit, so reading the trailing token without stripping yields `00003`. Mirrors
 * `parse_gguf_name` in `model_catalog.rs` — deliberately a small duplicate rather than a round trip to
 * Rust for a string the renderer already holds.
 */
export function quantFromFilename(filename: string): string | null {
  const stem = filename.replace(/\.gguf$/i, "").replace(/-\d+-of-\d+$/, "");
  const token = stem.split(/[-.]/).pop()?.toUpperCase() ?? "";
  return /^(I?Q\d[_A-Z0-9]*|TQ\d_\d|BF16|F16|F32)$/.test(token) ? token : null;
}

/**
 * A finished download as an ordinary {@link LocalModel} (R4.1).
 *
 * Synchronous and total, so a caller can register in the same render pass the terminal event arrives
 * in: `n_ctx` starts at {@link DEFAULT_CONTEXT_WINDOW} and the caller patches it from
 * {@link contextWindowFor} afterwards. Awaiting the Hub first would leave a downloaded model missing
 * from the picker for as long as an optional metadata request takes.
 *
 * Lives here rather than in Settings → Models because first run registers downloads too (ui-rebuild
 * 5.4), and two copies of this function is exactly how one of the two surfaces comes to name models
 * differently from the other.
 */
export function localModelFromDownload(progress: DownloadProgress): LocalModel {
  return {
    id: makeModelId(progress.path),
    name: catalogModelName(progress.repo_id, quantFromFilename(progress.filename)),
    path: progress.path,
    n_gpu_layers: DEFAULT_N_GPU_LAYERS,
    n_ctx: DEFAULT_CONTEXT_WINDOW,
  };
}

/**
 * The `n_ctx` to register a downloaded model with (R4.3).
 *
 * Asks the Hub for `config.max_position_embeddings` and falls back to
 * {@link DEFAULT_CONTEXT_WINDOW}. The fallback is the *expected* path, not the
 * error path: GGUF-only repos usually publish no `config` block at all, because
 * the context length lives inside the GGUF's own metadata.
 *
 * Never throws. A model that has finished downloading must register even if this
 * lookup fails — refusing to add it because an optional metadata request 429'd
 * would strand a file the user already has on disk.
 */
export async function contextWindowFor(repoId: string): Promise<number> {
  try {
    return (await modelCatalogContextLength(repoId)) ?? DEFAULT_CONTEXT_WINDOW;
  } catch {
    return DEFAULT_CONTEXT_WINDOW;
  }
}
