import { afterEach, describe, expect, it, vi } from "vitest";

import type { LlamaCppStatus } from "@/lib/tauri-bridge";

import { verifyLocalInference } from "../setup-validation";

const status = {
  running: true,
  state: "ready",
  loaded_model_id: "local:model",
  base_url: "http://127.0.0.1:8123",
} as LlamaCppStatus;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("local inference qualification", () => {
  it("uses native inference evidence without repeating generation", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await verifyLocalInference(
      { ...status, inference_verified: true },
      new AbortController().signal,
    );
    await expect(
      verifyLocalInference({ ...status, inference_verified: false }, new AbortController().signal),
    ).rejects.toThrow("did not verify inference");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "https://127.0.0.1",
    "http://example.com",
    "http://user:password@localhost",
    "http://localhost?redirect=1",
    "http://localhost#fragment",
  ])("rejects %s without any request", async (url) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      verifyLocalInference({ ...status, base_url: url }, new AbortController().signal),
    ).rejects.toThrow("loopback");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["127.0.0.1", "localhost", "[::1]"])(
    "qualifies %s through a local POST with redirects disabled",
    async (host) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({
          model: status.loaded_model_id,
          choices: [{ message: { content: "OK" } }],
        }),
      );
      vi.stubGlobal("fetch", fetch);
      await verifyLocalInference(
        { ...status, base_url: `http://${host}:8123` },
        new AbortController().signal,
      );
      expect(fetch).toHaveBeenCalledWith(
        `http://${host}:8123/v1/chat/completions`,
        expect.objectContaining({
          method: "POST",
          redirect: "error",
          signal: expect.any(AbortSignal),
        }),
      );
      expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({
        model: "local:model",
        stream: false,
        max_tokens: 64,
      });
    },
  );

  it.each([
    [{ status: "ok" }, "identity"],
    [{ model: "local:other", choices: [{ message: { content: "OK" } }] }, "identity"],
    [{ model: status.loaded_model_id, choices: [{ message: { content: "" } }] }, "generated text"],
  ])("refuses health-only, wrong-model and empty replies", async (payload, reason) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(payload)),
    );
    await expect(verifyLocalInference(status, new AbortController().signal)).rejects.toThrow(
      reason,
    );
  });

  it("does not request generation from a starting engine", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      verifyLocalInference({ ...status, state: "starting" }, new AbortController().signal),
    ).rejects.toThrow("ready");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not send a request after caller cancellation", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(verifyLocalInference(status, controller.signal)).rejects.toThrow("cancelled");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts a hanging local inference check at the deadline", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
    const completion = verifyLocalInference(status, new AbortController().signal);
    const rejected = expect(completion).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(45_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});
