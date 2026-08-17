/**
 * `[Guard]` The auxiliary generator routes, times and reports — ui-rebuild UR10.2,
 * UR10.3, task 11.8.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.3).
 *
 * `task-routing.property.test.ts` proves the policy is right. This proves the
 * generator *obeys* it, which is a different failure: a policy module that is
 * imported and then not consulted looks identical in review and identical to the
 * type-checker. So every assertion here is about the model the provider call was
 * actually made with, not about what `routeTask` returns.
 *
 * The three things a caller of this module depends on:
 *
 *   1. The class decides the model, and the *selection* is only an input to that
 *      decision — a summarisation on Opus asks Haiku.
 *   2. The duration is wall time around the provider call, so UR10.3's "how long it
 *      took" is not the transcript's opinion of when parts arrived.
 *   3. The key is resolved for the model that is going to be asked, not for the one
 *      the Session named — a substitution that resolved the wrong provider's key
 *      would fail with `no_key_configured` on a Session that has a key.
 */

import { describe, expect, it, vi } from "vitest";

import {
  buildCommitMessagePrompt,
  buildSummarisePrompt,
  createAuxGenerator,
  type AuxGeneratorDeps,
} from "../aux-generate.ts";
import type { SecretSource } from "../../providers/keys.ts";

// Two scanners guard this repo and a fixture has to satisfy both. `scan_secrets.py`
// allowlists the `sk-test` marker; `gitleaks` runs its default rules with no config, so
// it judges by entropy and a hex-looking key trips `generic-api-key` whatever it is
// called. Short and hyphenated clears both, which is why every other fake key here is
// spelled like `sk-live-key`. The high-entropy `CANARY` spellings are for the leak
// assertions specifically — that marker is what buys them their exemption.
const KEY = "sk-test-key";

/** Records every name asked for, so "which provider's key" is assertable. */
function secretSource(): SecretSource & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async get(name) {
      asked.push(name);
      return KEY;
    },
  };
}

/** A `generateText` stand-in that reports the model it was handed. */
function fakeGenerate(text = "the answer") {
  return vi.fn(async (options: { model: { modelId: string } }) => ({
    text,
    usage: { inputTokens: 11, outputTokens: 3 },
    __modelId: options.model.modelId,
  })) as unknown as NonNullable<AuxGeneratorDeps["generateImpl"]>;
}

/** A clock that advances a fixed amount across the call it is measuring. */
function clockOf(...readings: readonly number[]): () => number {
  let index = 0;
  return () => readings[Math.min(index++, readings.length - 1)] as number;
}

describe("[Guard] createAuxGenerator (UR10.2)", () => {
  it("asks the routed model, not the selected one, for an auxiliary class", async () => {
    const generateImpl = fakeGenerate();
    const secrets = secretSource();
    const aux = createAuxGenerator({ secrets, generateImpl });

    const result = await aux({
      taskClass: "summarisation",
      selected: { provider: "anthropic", modelId: "claude-opus-5" },
      system: "sys",
      prompt: "body",
    });

    // The mock was exercised, and with the substituted model: an assertion on the
    // returned `modelId` alone would pass if routing were applied to the report and
    // not to the call.
    expect(generateImpl).toHaveBeenCalledTimes(1);
    const call = vi.mocked(generateImpl).mock.calls[0]?.[0] as unknown as {
      model: { modelId: string };
      system: string;
      prompt: string;
    };
    expect(call.model.modelId).toBe("claude-haiku-4-5-20251001");
    expect(call.system).toBe("sys");
    expect(call.prompt).toBe("body");

    expect(result.modelId).toBe("claude-haiku-4-5-20251001");
    expect(result.provider).toBe("anthropic");
    expect(result.reason).toBe("cheaper-on-provider");
    expect(result.text).toBe("the answer");
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 3 });

    // Rule 3: the key belongs to the provider that was asked.
    expect(secrets.asked).toEqual(["provider.anthropic.api_key"]);
  });

  it("runs the reasoning class on the selected model", async () => {
    const generateImpl = fakeGenerate();
    const aux = createAuxGenerator({ secrets: secretSource(), generateImpl });

    const result = await aux({
      taskClass: "reasoning",
      selected: { provider: "anthropic", modelId: "claude-opus-5" },
      system: "sys",
      prompt: "body",
    });

    expect(result.modelId).toBe("claude-opus-5");
    expect(result.reason).toBe("selected");
    const call = vi.mocked(generateImpl).mock.calls[0]?.[0] as unknown as {
      model: { modelId: string };
    };
    expect(call.model.modelId).toBe("claude-opus-5");
  });

  it("measures wall time around the provider call (UR10.3)", async () => {
    const aux = createAuxGenerator({
      secrets: secretSource(),
      generateImpl: fakeGenerate(),
      now: clockOf(1_000, 2_237.6),
    });

    const result = await aux({
      taskClass: "commit-message",
      selected: { provider: "openai", modelId: "gpt-4o" },
      system: "sys",
      prompt: "body",
      maxOutputTokens: 64,
    });

    expect(result.durationMs).toBe(1238);
    expect(result.modelId).toBe("gpt-4o-mini");
  });

  it("never reports a negative duration, whatever the clock says", async () => {
    const aux = createAuxGenerator({
      secrets: secretSource(),
      generateImpl: fakeGenerate(),
      now: clockOf(50, 10),
    });

    const result = await aux({
      taskClass: "commit-message",
      selected: { provider: "openai", modelId: "gpt-4o" },
      system: "sys",
      prompt: "body",
    });

    expect(result.durationMs).toBe(0);
  });

  it("passes through the token bound and the abort signal", async () => {
    const generateImpl = fakeGenerate();
    const aux = createAuxGenerator({ secrets: secretSource(), generateImpl });
    const controller = new AbortController();

    await aux({
      taskClass: "commit-message",
      selected: { provider: "openai", modelId: "gpt-4o" },
      system: "sys",
      prompt: "body",
      maxOutputTokens: 256,
      signal: controller.signal,
    });

    const call = vi.mocked(generateImpl).mock.calls[0]?.[0] as unknown as {
      maxOutputTokens?: number;
      abortSignal?: AbortSignal;
    };
    expect(call.maxOutputTokens).toBe(256);
    expect(call.abortSignal).toBe(controller.signal);
  });

  it("trims the answer and reports no usage when the provider reported none", async () => {
    const generateImpl = vi.fn(async () => ({
      text: "  spaced  \n",
    })) as unknown as NonNullable<AuxGeneratorDeps["generateImpl"]>;
    const aux = createAuxGenerator({ secrets: secretSource(), generateImpl });

    const result = await aux({
      taskClass: "commit-message",
      selected: { provider: "openai", modelId: "gpt-4o" },
      system: "sys",
      prompt: "body",
    });

    expect(result.text).toBe("spaced");
    expect(result.usage).toBeNull();
  });

  it("refuses a provider that names no real model, without calling out", async () => {
    const generateImpl = fakeGenerate();
    const aux = createAuxGenerator({ secrets: secretSource(), generateImpl });

    await expect(
      aux({
        taskClass: "summarisation",
        selected: { provider: "mock", modelId: "mock" },
        system: "sys",
        prompt: "body",
      }),
    ).rejects.toThrow(/No model is configured for summarisation/);
    expect(generateImpl).not.toHaveBeenCalled();
  });
});

describe("the auxiliary prompts", () => {
  it("renders the transcript as role blocks, with the previous summary first", () => {
    const prompt = buildSummarisePrompt({
      messages: [
        { id: "m1", role: "user", text: "add a flag" },
        { id: "m2", role: "assistant", text: "done" },
      ],
      previousSummary: "earlier: we set up the repo",
    });

    expect(prompt).toBe(
      "Summary of earlier turns:\nearlier: we set up the repo\n\n" +
        "<user>\nadd a flag\n</user>\n\n<assistant>\ndone\n</assistant>",
    );
  });

  it("omits the branch clause when there is no branch", () => {
    expect(buildCommitMessagePrompt({ diff: "@@ -1 +1 @@" })).toBe(
      "Staged changes:\n\n@@ -1 +1 @@",
    );
    expect(buildCommitMessagePrompt({ diff: "d", branch: "main" })).toBe(
      "Staged changes on main:\n\nd",
    );
  });
});
