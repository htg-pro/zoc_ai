import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryStorage } from "@/__tests__/memory-storage";
import {
  BUILTIN_PROVIDERS,
  getProvider,
  loadProviders,
  makeProviderId,
  parseModelList,
  removeProvider,
  saveProviders,
  subscribeProviders,
  upsertProvider,
  type ProviderConfig,
} from "../providers";

describe("providers catalogue", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    saveProviders(BUILTIN_PROVIDERS.map((p) => ({ ...p, models: [...p.models] })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("ships the expected built-in cloud providers", () => {
    const ids = loadProviders().map((p) => p.id);
    expect(ids).toEqual(
      expect.arrayContaining(["openai", "google-ai-studio", "groq", "xai", "anthropic"]),
    );
  });

  it("every built-in is OpenAI-compatible (has a base URL and at least one model)", () => {
    for (const p of BUILTIN_PROVIDERS) {
      expect(p.baseUrl).toMatch(/^https?:\/\//);
      expect(p.models.length).toBeGreaterThan(0);
    }
  });

  it("adds, looks up, and removes a custom provider", () => {
    const id = makeProviderId("My Local Gateway");
    expect(id).toMatch(/^custom-my-local-gateway-/);
    const custom: ProviderConfig = {
      id,
      name: "My Local Gateway",
      baseUrl: "https://gw.example.com/v1",
      requiresKey: true,
      builtin: false,
      models: parseModelList("model-a, model-b"),
    };
    upsertProvider(custom);
    expect(getProvider(id)?.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);

    removeProvider(id);
    expect(getProvider(id)).toBeUndefined();
  });

  it("does not delete built-in providers", () => {
    removeProvider("openai");
    expect(getProvider("openai")).toBeDefined();
  });

  it("parses comma and newline separated model lists", () => {
    expect(parseModelList("a, b\n c ,,").map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(parseModelList("")).toEqual([]);
  });

  it("persists edits to a built-in provider's models and base URL", () => {
    const openai = getProvider("openai")!;
    upsertProvider({
      ...openai,
      baseUrl: "https://proxy.local/v1",
      models: parseModelList("gpt-x"),
    });
    const reloaded = getProvider("openai")!;
    expect(reloaded.baseUrl).toBe("https://proxy.local/v1");
    expect(reloaded.models.map((m) => m.id)).toEqual(["gpt-x"]);
  });

  it("keeps the published catalogue and the saved bytes when storage rejects an edit", () => {
    const cached = loadProviders();
    const before = localStorage.getItem("zoc-studio.providers.v1");
    const observed = vi.fn();
    const unsubscribe = subscribeProviders(observed);
    const reject = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    try {
      expect(() => upsertProvider({ ...getProvider("openai")!, name: "New name" })).toThrow();
      expect(loadProviders()).toBe(cached);
      expect(localStorage.getItem("zoc-studio.providers.v1")).toBe(before);
      expect(observed).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      reject.mockRestore();
    }
  });

  it("preserves unreadable provider bytes when a save is attempted", () => {
    const key = "zoc-studio.providers.v1";
    const before = localStorage.getItem(key)!;
    localStorage.setItem(key, "{truncated settings");
    try {
      expect(() => saveProviders(loadProviders())).toThrow();
      expect(localStorage.getItem(key)).toBe("{truncated settings");
    } finally {
      localStorage.setItem(key, before);
    }
  });

  it("reloads a built-in provider's edited name and explicitly empty model list", async () => {
    upsertProvider({ ...getProvider("openai")!, name: "Work account", models: [] });
    vi.resetModules();
    const reopened = await import("../providers");
    expect(reopened.getProvider("openai")).toMatchObject({
      name: "Work account",
      builtin: true,
      models: [],
    });
  });
});
