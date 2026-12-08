import { invoke } from "@tauri-apps/api/core";

import { isTauri, type LlamaCppStatus } from "@/lib/tauri-bridge";

/** A health response alone cannot prove that the chosen weights can generate. */
export async function verifyLocalInference(
  status: LlamaCppStatus,
  signal: AbortSignal,
): Promise<void> {
  if (
    !status.running ||
    (status.state !== undefined && status.state !== "ready") ||
    !status.loaded_model_id ||
    !status.base_url
  ) {
    throw new Error(status.last_error || "The local model did not become ready.");
  }
  signal.throwIfAborted();
  if (status.inference_verified === true) return;
  if (status.inference_verified === false)
    throw new Error("The native engine did not verify inference for this model.");

  // Older shells report health only. Keep an inference check when using them.
  const endpoint = new URL(status.base_url);
  if (
    endpoint.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error(
      "Setup verifies local inference on a loopback address. Choose a local engine endpoint.",
    );
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timeout = setTimeout(
    () =>
      controller.abort(
        new Error("The local inference check timed out. Try a smaller context or another model."),
      ),
    45_000,
  );
  try {
    controller.signal.throwIfAborted();
    const response = await fetch(`${endpoint.origin}/v1/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        model: status.loaded_model_id,
        messages: [{ role: "user", content: "Reply briefly with OK." }],
        max_tokens: 64,
        temperature: 0,
        stream: false,
      }),
    });
    if (!response.ok)
      throw new Error(`The local inference check failed (HTTP ${response.status}).`);
    const result = (await response.json()) as {
      model?: unknown;
      choices?: { message?: { content?: unknown; reasoning_content?: unknown } }[];
    } | null;
    if (result?.model !== status.loaded_model_id)
      throw new Error("The local engine did not confirm the selected model's identity.");
    const message = result.choices?.[0]?.message;
    if (
      ![message?.content, message?.reasoning_content].some(
        (text) => typeof text === "string" && text.trim().length > 0,
      )
    ) {
      throw new Error(
        "The local model returned no generated text. Check the model's chat template and try again.",
      );
    }
    controller.signal.throwIfAborted();
  } catch (cause) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error)
      throw controller.signal.reason;
    throw cause;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

/** Cancel only the setup-owned model, including a native load still waiting for admission. */
export async function cancelSetupModel(modelId: string): Promise<void> {
  if (isTauri()) await invoke("llamacpp_unload", { modelId, pendingOnly: true });
}
