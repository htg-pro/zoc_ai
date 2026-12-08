import { expect, it } from "vitest";
import { selectedModelAvailability } from "../model-availability";
import type { LlamaCppStatus } from "../tauri-bridge";

const status: LlamaCppStatus = {
  running: true,
  state: "ready",
  inference_verified: true,
  host: "127.0.0.1",
  port: 18080,
  base_url: "http://127.0.0.1:18080",
  loaded_model_id: "primary",
  loaded_model_path: null,
  n_gpu_layers: 0,
  n_ctx: 4096,
  n_threads: 4,
  n_batch: 128,
  temperature: 0.7,
  top_p: 0.9,
  top_k: 40,
  repeat_penalty: 1.1,
  max_tokens: 512,
  flash_attn: false,
  last_error: null,
  resident_models: [
    {
      model_id: "primary",
      state: "ready",
      running: true,
      inference_verified: true,
      base_url: "http://127.0.0.1:18080",
    },
    {
      model_id: "secondary",
      state: "ready",
      running: true,
      inference_verified: true,
      base_url: "http://127.0.0.1:18081",
    },
  ],
};

it("uses the selected resident's readiness and endpoint", () => {
  expect(selectedModelAvailability({ provider: "llamacpp", model: "secondary" }, status)).toEqual({
    kind: "ready",
    baseUrl: "http://127.0.0.1:18081",
  });
});

it("does not advertise a health-only resident as ready", () => {
  const primary = status.resident_models![0]!;
  for (const inference_verified of [false, undefined]) {
    expect(
      selectedModelAvailability(
        { provider: "llamacpp", model: "primary" },
        { ...status, resident_models: [{ ...primary, inference_verified }] },
      ),
    ).toEqual({ kind: "stopped" });
  }
});

it("cannot reuse the primary endpoint after the selected identity is evicted", () => {
  expect(
    selectedModelAvailability(
      { provider: "llamacpp", model: "secondary" },
      { ...status, resident_models: status.resident_models!.slice(0, 1) },
    ),
  ).toEqual({ kind: "stopped" });
  expect(
    selectedModelAvailability(
      { provider: "llamacpp", model: "primary" },
      { ...status, resident_models: [] },
    ),
  ).toEqual({ kind: "stopped" });
});

it("refuses inconsistent ready/running state and retains legacy primary status", () => {
  const selected = { provider: "llamacpp", model: "primary" };
  expect(
    selectedModelAvailability(selected, {
      ...status,
      resident_models: [
        { model_id: "primary", state: "ready", running: false, base_url: status.base_url },
      ],
    }),
  ).toEqual({ kind: "stopped" });
  expect(selectedModelAvailability(selected, { ...status, resident_models: undefined })).toEqual({
    kind: "ready",
    baseUrl: status.base_url,
  });
  expect(
    selectedModelAvailability(selected, { ...status, resident_models: undefined, running: false }),
  ).toEqual({ kind: "stopped" });
});
