/** Feature: zoc-agent-chat-rebuild, task 21, R5.1, R25.1. */
import { describe, expect, it, vi } from "vitest";
import {
  assertLocalTaskStatus,
  modelFetchThrough,
  qualifyLocalModelStatus,
  qualifySavedTaskModel,
} from "../task-model-qualification.ts";

const model = {
  provider: "local-llamacpp",
  modelId: "local:parser",
  baseUrl: "http://127.0.0.1:12345/v1",
};
const state = {
  state: "ready",
  running: true,
  inference_verified: true,
  loaded_model_id: model.modelId,
  base_url: "http://127.0.0.1:12345",
};
describe("saved task model qualification", () => {
  it("pins the unique reloaded endpoint for a fresh task attempt and rejects any later change", async () => {
    const other = { ...state, base_url: "http://127.0.0.1:54321" };
    const pin = await qualifySavedTaskModel(model, (candidate) =>
      qualifyLocalModelStatus(candidate, other, "task"),
    );
    expect(pin.baseUrl).toBe(other.base_url + "/v1");
    expect(() => qualifyLocalModelStatus(pin, state, "task")).toThrow();
    await expect(
      qualifySavedTaskModel(model, (candidate) =>
        qualifyLocalModelStatus(candidate, { resident_models: [state, other] }, "task"),
      ),
    ).rejects.toThrow();
  });
  it("accepts the exact native model and endpoint", () => {
    expect(() => assertLocalTaskStatus(model, state)).not.toThrow();
    expect(() => assertLocalTaskStatus({ ...model, baseUrl: null }, state)).not.toThrow();
  });
  it.each([
    null,
    {},
    { ...state, state: "starting" },
    { ...state, running: false },
    { ...state, inference_verified: false },
    { ...state, inference_verified: undefined },
    { ...state, loaded_model_id: "local:other" },
    { ...state, base_url: "http://127.0.0.1:54321" },
    { ...state, base_url: "https://remote.example" },
  ])("refuses missing, evicted, switched or mismatched native evidence", (status) => {
    expect(() => assertLocalTaskStatus(model, status)).toThrow("no longer qualified");
  });
  it("does not use native local status to qualify cloud models", () => {
    expect(() =>
      assertLocalTaskStatus({ provider: "openai", modelId: "test" }, null),
    ).not.toThrow();
  });
});

describe("all resident model identity qualification", () => {
  it("pins a selected secondary resident endpoint even when the primary is another model", () => {
    const qualified = qualifyLocalModelStatus(
      { ...model, baseUrl: null },
      {
        ...state,
        loaded_model_id: "local:primary",
        base_url: "http://127.0.0.1:54321",
        resident_models: [
          {
            model_id: model.modelId,
            state: "ready",
            running: true,
            inference_verified: true,
            base_url: "http://127.0.0.1:12345",
          },
        ],
      },
    );
    expect(qualified.baseUrl).toBe(model.baseUrl);
  });
  it("never falls back to stale primary identity when the authoritative pool is empty", () => {
    expect(() => qualifyLocalModelStatus(model, { ...state, resident_models: [] })).toThrow();
  });
  it.each([
    { ...state, model_id: model.modelId, running: false },
    { ...state, model_id: model.modelId, inference_verified: false },
    { ...state, model_id: "local:other" },
    { ...state, model_id: model.modelId, base_url: "http://127.0.0.1:54321" },
  ])("rejects evicted, reused or changed pinned endpoints", (resident) => {
    expect(() =>
      qualifyLocalModelStatus(model, { ...state, resident_models: [resident] }),
    ).toThrow();
  });
  it("rechecks the same selected identity immediately before every provider fetch", async () => {
    let current = state;
    const dispatch = vi.fn(async () => new Response("{}"));
    const transport = modelFetchThrough(model, dispatch, (selected) =>
      qualifyLocalModelStatus(selected, current),
    );
    await transport(`${model.baseUrl}/chat/completions`);
    expect(dispatch).toHaveBeenCalledWith(`${model.baseUrl}/chat/completions`, {
      redirect: "error",
    });
    await expect(transport("http://127.0.0.1:9999/v1/chat/completions")).rejects.toThrow(
      "selected local model",
    );
    current = { ...state, loaded_model_id: "local:reused-port" };
    await expect(transport(`${model.baseUrl}/chat/completions`)).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
