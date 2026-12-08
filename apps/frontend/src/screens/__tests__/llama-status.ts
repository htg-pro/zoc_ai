import type { LlamaCppStatus } from "@/lib/tauri-bridge";

/**
 * A `llamacpp://status` payload, for the three §2.2 suites.
 *
 * The mirror has nineteen fields and the Working Page reads four of them, so every case
 * that needs a resident model would otherwise carry fourteen `null`s it does not care
 * about. Shared rather than copied per file, and typed rather than cast: `LlamaCppStatus`
 * gains fields as the supervisor reports more, and a cast here would hide that.
 */
export function readyStatus(overrides: Partial<LlamaCppStatus> = {}): LlamaCppStatus {
  return {
    running: true,
    state: "ready",
    host: "127.0.0.1",
    port: 8080,
    base_url: "http://127.0.0.1:8080",
    loaded_model_id: "qwen3-coder-30b",
    loaded_model_path: "/models/qwen3-coder-30b-Q4_K_M.gguf",
    n_gpu_layers: 99,
    n_ctx: 8192,
    n_threads: null,
    n_batch: null,
    temperature: null,
    top_p: null,
    top_k: null,
    repeat_penalty: null,
    max_tokens: null,
    flash_attn: null,
    last_error: null,
    ...overrides,
  };
}
