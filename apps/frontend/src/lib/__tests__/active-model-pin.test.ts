/**
 * The Session's pinned background model — ui-rebuild UR10.4, task 11.9's guard.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.9 (UR10.4).
 *
 * `activeSessionModelPin` is the one place the store's pin becomes a wire value, and it is read by a
 * caller with no React context to reach the store through (`commit-message-client.ts`, called from a
 * button handler). Three things can go wrong here and none of them are visible from either side:
 *
 * - **The provider id.** The renderer calls llama.cpp `llamacpp`; the runtime resolves
 *   `local-llamacpp`. An untranslated pin is not a fallback to the policy — the runtime cannot
 *   resolve it, so the auxiliary call fails outright, silently, because nobody asked for the summary.
 * - **Whose pin it is.** The map is keyed by Session, so reading the wrong key hands one Session
 *   another's choice. `setModelPin` refuses the empty id for the same reason.
 * - **Automatic.** Absent must stay absent all the way to the body. The caller's omission guard
 *   lives in `commit-message-client.test.ts`; this one asserts the value it omits on is `null`.
 *
 * ## Why persistence is asserted against a stub
 *
 * The Vitest environment's `localStorage` is a bare object with no `Storage` methods at all — see
 * [[settings-had-no-storage-in-tests]]. `persistModelPins` guards with a `catch`, so every write in
 * this process is swallowed, and a test that set a pin and read the key back would assert `null`
 * either way. So the storage half installs a working `Storage` and asserts what was written to it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { activeSessionModelPin } from "../active-model-context";
import { LOCAL_PROVIDER_ID, LOCAL_PROVIDER_WIRE_ID } from "../providers";
import { useApp } from "../store";

/** The store's own key. Named here so a rename has to change this file and be noticed. */
const KEY = "zoc-studio.model-pins.v1";

const setPins = (
  activeSessionId: string,
  modelPins: Record<string, { provider: string; modelId: string }>,
): void => {
  useApp.setState({ activeSessionId, modelPins });
};

/** The two methods `store.ts` uses, over a Map. Enough to make a write observable. */
function stubStorage(): Map<string, string> {
  const cells = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => {
      cells.set(key, value);
    },
  });
  return cells;
}

beforeEach(() => {
  setPins("", {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Feature: zoc-agent-chat-rebuild, task 11.9: the pin reaches the wire as the runtime names it", () => {
  it("is null for a Session on Automatic", () => {
    setPins("session-a", {});
    expect(activeSessionModelPin()).toBeNull();
  });

  it("reads the active Session's pin and nobody else's", () => {
    setPins("session-a", {
      "session-a": { provider: "anthropic", modelId: "claude-haiku-4-5" },
      "session-b": { provider: "openai", modelId: "gpt-4o-mini" },
    });
    expect(activeSessionModelPin()).toEqual({
      provider: "anthropic",
      modelId: "claude-haiku-4-5",
      baseUrl: "https://api.anthropic.com/v1",
    });

    setPins("session-b", useApp.getState().modelPins);
    expect(activeSessionModelPin()).toEqual({
      provider: "openai",
      modelId: "gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
    });
  });

  it("translates the local provider id, because the runtime resolves the other name", () => {
    setPins("session-a", { "session-a": { provider: LOCAL_PROVIDER_ID, modelId: "qwen3-8b" } });
    expect(activeSessionModelPin()).toEqual({
      provider: LOCAL_PROVIDER_WIRE_ID,
      modelId: "qwen3-8b",
    });
  });
});

describe("Feature: zoc-agent-chat-rebuild, task 11.9: a pin belongs to a Session (UR10.4)", () => {
  it("records the pin under its Session, for the next boot to read", () => {
    const cells = stubStorage();
    useApp.getState().setModelPin("session-a", { provider: "openai", modelId: "gpt-4o-mini" });

    expect(useApp.getState().modelPins).toEqual({
      "session-a": { provider: "openai", modelId: "gpt-4o-mini" },
    });
    // The persisted shape, not just the in-memory one: a pin the user set once should not need
    // setting again, and the loader reads this exact JSON.
    expect(JSON.parse(cells.get(KEY) ?? "null") as unknown).toEqual({
      "session-a": { provider: "openai", modelId: "gpt-4o-mini" },
    });
  });

  it("leaves another Session's pin alone when one is set", () => {
    stubStorage();
    const { setModelPin } = useApp.getState();
    setModelPin("session-a", { provider: "openai", modelId: "gpt-4o-mini" });
    setModelPin("session-b", { provider: "anthropic", modelId: "claude-haiku-4-5" });
    expect(useApp.getState().modelPins).toEqual({
      "session-a": { provider: "openai", modelId: "gpt-4o-mini" },
      "session-b": { provider: "anthropic", modelId: "claude-haiku-4-5" },
    });
  });

  it("clears a pin rather than recording Automatic as a value", () => {
    const cells = stubStorage();
    useApp.getState().setModelPin("session-a", { provider: "openai", modelId: "gpt-4o-mini" });
    useApp.getState().setModelPin("session-a", null);

    expect(useApp.getState().modelPins).toEqual({});
    // Deleted, not set to `null`: a `null` entry would have to be recognised and dropped by the
    // loader, and a loader that repairs entries is a loader that can invent a pin.
    expect(cells.get(KEY)).toBe("{}");
  });

  it("refuses to record a pin with no Session open", () => {
    const cells = stubStorage();
    setPins("", {});
    useApp.getState().setModelPin("", { provider: "openai", modelId: "gpt-4o-mini" });

    // Under `""` the next Session to open would inherit it, which is the one way a per-Session
    // override becomes a global one.
    expect(useApp.getState().modelPins).toEqual({});
    expect(cells.has(KEY)).toBe(false);
    expect(activeSessionModelPin()).toBeNull();
  });
});
