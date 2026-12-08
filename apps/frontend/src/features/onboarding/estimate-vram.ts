/**
 * The VRAM estimate §3.5's strip renders — 03-onboarding.md §3.5.
 *
 * "Sliders recompute the estimate live (pure function `estimateVram(model, settings)` with unit
 * tests)." Pure, so the strip has no state of its own and the arithmetic can be exercised without a
 * GPU — which is the only way the CPU-only and no-VRAM branches ever get tested.
 *
 * ## The design's own figure is not reproducible, and this does not try
 *
 * The Runtime frame reads "11.4 GB of 12 GB VRAM" for a 17.2 GB download at 48/48 layers. A model
 * cannot hold 17.2 GB of weights in 11.4 GB of VRAM, so that pairing is an illustration rather than
 * a measurement, and fitting a formula to it would encode the inconsistency. What is here is the
 * arithmetic llama.cpp actually implies — weights and KV cache scale with the offload fraction,
 * because llama.cpp places each layer's cache where the layer is — and the tests assert its
 * *properties* (monotonic in layers and context, Q8 halves the cache, clamped at both ends) rather
 * than a designer's number.
 *
 * ## Speed is not estimated here, and that is deliberate
 *
 * The same strip draws "about 38 tokens/s · first token in 0.4 s". Nothing on this machine has
 * measured either figure before the first run, so the step renders `MISSING` for them. A throughput
 * number derived from a layer count would be a guess dressed as a reading, which is the one thing
 * the repo's honesty rule forbids.
 *
 * ponytail: three named constants stand in for the model's real KV geometry (`n_kv_head` ×
 * `head_dim`), which no producer here reads — `model_catalog_context_length` returns a context
 * length and nothing else. They are calibration knobs, not physics: a GGUF metadata read is the
 * upgrade path, and `KV_BYTES_PER_TOKEN_PER_LAYER` is the one number it would replace.
 */

/** What the estimate needs to know about the weights. */
export interface EstimateModel {
  /** The GGUF's size on disk, in bytes. `model_catalog_repo_files` reports this. */
  sizeBytes: number;
  /** Transformer layers in the model. The offload slider's maximum. */
  layers: number;
}

/** The tunings §3.5's card collects. */
export interface EstimateSettings {
  gpuLayers: number;
  contextTokens: number;
  flashAttention: boolean;
  /** "Quantize the K/V cache to Q8" — halves the cache, costs a little accuracy. */
  quantizeKvCache: boolean;
}

export interface VramEstimate {
  /** Weights resident in VRAM: the file, scaled by the offloaded fraction. */
  weightBytes: number;
  /** K/V cache for the offloaded layers at the chosen context length. */
  kvCacheBytes: number;
  /** Compute buffers and the attention workspace. */
  overheadBytes: number;
  /** The three summed — what the strip's left cell renders. */
  totalBytes: number;
  /** `totalBytes / vramBytes`, or `null` when no VRAM reading exists. */
  fraction: number | null;
  /**
   * Over `THIN_HEADROOM_FRACTION` of a *known* VRAM figure.
   *
   * `false` when VRAM is unknown, because "thin" is a comparison and there is nothing to compare
   * against — the strip says so with `MISSING` rather than warning about a card it never saw.
   */
  thin: boolean;
}

/**
 * K/V cache cost per token, per layer, at fp16.
 *
 * 2 KiB is the figure a 30B-class GQA model lands near (2 tensors × 8 kv heads × 128 dims × 2 bytes
 * ≈ 4 KiB for a dense model, roughly halved by grouped-query attention). See the ponytail note above.
 */
export const KV_BYTES_PER_TOKEN_PER_LAYER = 2048;

/** Compute buffers that exist regardless of context: 384 MiB. */
export const COMPUTE_FLOOR_BYTES = 384 * 1024 * 1024;

/**
 * Attention workspace per context token.
 *
 * Flash attention's whole point is that it never materialises the scores matrix, so it pays a much
 * smaller per-token cost. Both numbers are the calibration knobs the ponytail note names.
 */
export const ATTENTION_BYTES_PER_TOKEN = 512;
export const ATTENTION_BYTES_PER_TOKEN_FLASH = 96;

/** Above this share of VRAM, §3.5 asks for the warn tag instead of the add one. */
export const THIN_HEADROOM_FRACTION = 0.85;

export function estimateVram(
  model: EstimateModel,
  settings: EstimateSettings,
  vramBytes: number | null,
): VramEstimate {
  // A model with no layers would divide by zero; treat it as fully offloaded, which is what
  // llama.cpp's `-ngl 99` sentinel means and what an unknown layer count should not understate.
  const offload =
    model.layers > 0 ? clamp(settings.gpuLayers / model.layers, 0, 1) : settings.gpuLayers > 0 ? 1 : 0;
  const layersOnGpu = model.layers > 0 ? clamp(settings.gpuLayers, 0, model.layers) : 0;
  const context = Math.max(0, settings.contextTokens);

  const weightBytes = Math.max(0, model.sizeBytes) * offload;
  const kvCacheBytes =
    context *
    layersOnGpu *
    KV_BYTES_PER_TOKEN_PER_LAYER *
    (settings.quantizeKvCache ? 0.5 : 1);
  // No layers on the GPU means no kernels on the GPU: the floor is a cost of offloading, not of
  // having a card. Without this an all-CPU configuration reports 384 MiB of VRAM it never takes.
  const overheadBytes =
    offload === 0
      ? 0
      : COMPUTE_FLOOR_BYTES +
        context *
          (settings.flashAttention ? ATTENTION_BYTES_PER_TOKEN_FLASH : ATTENTION_BYTES_PER_TOKEN);

  const totalBytes = weightBytes + kvCacheBytes + overheadBytes;
  const fraction =
    vramBytes !== null && Number.isFinite(vramBytes) && vramBytes > 0 ? totalBytes / vramBytes : null;

  return {
    weightBytes,
    kvCacheBytes,
    overheadBytes,
    totalBytes,
    fraction,
    thin: fraction !== null && fraction > THIN_HEADROOM_FRACTION,
  };
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/**
 * Context lengths the slider snaps to — §3.5: "4k…262k snapped to powers of two".
 *
 * An array rather than an exponent computed from the slider's raw value, because the slider then has
 * an integer index domain and cannot land between two legal values. 262144 is the top because that
 * is the context the export's own model card advertises ("262k context").
 */
export const CONTEXT_STEPS: readonly number[] = [
  4096, 8192, 16384, 32768, 65536, 131072, 262144,
];

/** The nearest legal context length at or below `tokens`, for hydrating a saved value. */
export function snapContext(tokens: number): number {
  let best = CONTEXT_STEPS[0];
  for (const step of CONTEXT_STEPS) {
    if (step <= tokens) best = step;
  }
  return best;
}
