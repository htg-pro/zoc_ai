/**
 * The commit-message client — ui-rebuild UR10.2, UR10.3, task 11.8's guard.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.3, R6.2, R7.8).
 *
 * Two things this asserts that `completions-client.test.ts` cannot. First, the **diff is
 * assembled here**: `git_diff` is per-file, so a staged commit's diff is a concatenation with a
 * header per path, and the truncation marker is part of the prompt rather than a silent drop —
 * a message describing half a commit is worse than one that says it only saw half.
 *
 * Second, **this client does not fail quiet**. Every branch has copy a user can act on, and the
 * runtime's own copy wins when it has any (`no_key_configured` says to add a key in Settings,
 * which is more use than "it failed"). A control that does nothing without saying why is the
 * failure mode being guarded against.
 *
 * The credential assertion carries over unchanged: the runtime's body schema is closed, so a
 * stray `apiKey` presents as the button never working.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../tauri-bridge", () => ({
  gitDiff: vi.fn((path: string, _staged: boolean) => Promise.resolve(`@@ ${path} @@\n+new line\n`)),
}));
vi.mock("../runtime-endpoint", () => ({
  resolveRuntimeEndpoint: vi.fn(() =>
    Promise.resolve({ port: 3011, token: "launch-token", baseUrl: "http://127.0.0.1:3011" }),
  ),
  runtimeAuthHeaders: (runtime: { token: string }) =>
    runtime.token.length > 0 ? { authorization: `Bearer ${runtime.token}` } : {},
}));
vi.mock("../active-model-context", () => ({
  resolveActiveModelRequestContext: vi.fn(() =>
    Promise.resolve({
      provider: "openai",
      model: "gpt-4o",
      // Returned by the shared resolver; the point of the fixture is that neither travels.
      apiKey: "test-key",
      baseUrl: "https://api.example/v1",
    }),
  ),
  // Automatic by default, which is what most Sessions are. `active-model-pin.test.ts` guards the
  // real read; here the question is only whether the answer reaches the body.
  activeSessionModelPin: vi.fn(() => null),
}));

import { MAX_DIFF_CHARS, generateCommitMessage, stagedDiffText } from "../commit-message-client";
import { gitDiff } from "../tauri-bridge";
import { activeSessionModelPin, resolveActiveModelRequestContext } from "../active-model-context";
import { resolveRuntimeEndpoint } from "../runtime-endpoint";

const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
const mockFetch = () => fetch as unknown as ReturnType<typeof vi.fn>;

const lastBody = (): Record<string, unknown> => {
  const [, init] = mockFetch().mock.calls[0] as [string, RequestInit];
  return JSON.parse(init.body as string) as Record<string, unknown>;
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  // Re-armed per test: `mockResolvedValue` outlives `clearAllMocks`, so a truncation or
  // empty-diff fixture would otherwise leak into every test after it.
  asMock(gitDiff).mockImplementation((path: string) =>
    Promise.resolve(`@@ ${path} @@\n+new line\n`),
  );
  mockFetch().mockResolvedValue(
    jsonResponse(200, { message: "feat: add a parser", model: "gpt-4o-mini", durationMs: 1234 }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Feature: zoc-agent-chat-rebuild, task 11.8: the staged diff is assembled per path", () => {
  it("concatenates each file's diff under its own path header, oldest-listed first", async () => {
    const text = await stagedDiffText(["src/a.ts", "src/b.ts"]);
    expect(text).toBe(
      "--- src/a.ts\n@@ src/a.ts @@\n+new line\n\n\n--- src/b.ts\n@@ src/b.ts @@\n+new line\n",
    );
    // Staged, not the working tree: an unstaged edit is not part of this commit.
    expect(asMock(gitDiff).mock.calls.map((call) => call[1])).toEqual([true, true]);
  });

  it("skips a path with no textual diff rather than emitting a bare header", async () => {
    asMock(gitDiff).mockResolvedValueOnce("   \n");
    const text = await stagedDiffText(["assets/logo.png", "src/b.ts"]);
    expect(text).not.toContain("assets/logo.png");
    expect(text).toContain("--- src/b.ts");
  });

  it("names the files it dropped in the prompt instead of truncating silently", async () => {
    // Just over half the cap each, so the first file fits and the second does not.
    const huge = `@@\n${"+x\n".repeat(Math.floor((MAX_DIFF_CHARS * 0.7) / 3))}`;
    asMock(gitDiff).mockResolvedValue(huge);
    const text = await stagedDiffText(["a", "b", "c"]);
    expect(text).toContain("--- a");
    expect(text).toContain("[diff truncated: 2 more file(s) omitted]");
    expect(text).not.toContain("--- c");
  });

  it("is empty when nothing is staged, which is also how a failed diff reads", async () => {
    asMock(gitDiff).mockResolvedValue("");
    expect(await stagedDiffText(["src/a.ts"])).toBe("");
    expect(await stagedDiffText([])).toBe("");
  });
});

describe("Feature: zoc-agent-chat-rebuild, task 11.8: the request carries a selection, not a key", () => {
  it("posts the diff and the model selection to the runtime with its bearer token", async () => {
    const outcome = await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: "main" });
    expect(outcome).toEqual({
      ok: true,
      value: { message: "feat: add a parser", model: "gpt-4o-mini", durationMs: 1234 },
    });

    const [url, init] = mockFetch().mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:3011/v1/commit-message");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer launch-token");

    const payload = lastBody();
    expect(payload).toEqual({
      diff: "--- src/a.ts\n@@ src/a.ts @@\n+new line\n",
      branch: "main",
      provider: "openai",
      model: "gpt-4o",
    });
    // Named separately: the runtime's schema is closed, so either field is a 422 the user reads
    // as the button being broken (R7.8).
    expect(payload).not.toHaveProperty("apiKey");
    expect(payload).not.toHaveProperty("baseUrl");
  });

  // ui-rebuild UR10.4, task 11.9. The client does not resolve the pin, it carries it: whether
  // honouring it would widen egress is `routeTask`'s decision, in the runtime.
  it("carries the Session's pin when it has one (UR10.4)", async () => {
    asMock(activeSessionModelPin).mockReturnValueOnce({
      provider: "anthropic",
      modelId: "claude-haiku-4-5",
    });
    const outcome = await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: "main" });
    expect(outcome.ok).toBe(true);
    expect(asMock(activeSessionModelPin)).toHaveBeenCalled();
    expect(lastBody().pin).toEqual({ provider: "anthropic", modelId: "claude-haiku-4-5" });
  });

  it("omits the pin entirely on Automatic rather than sending the selection twice", async () => {
    await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: "main" });
    // A pin filled in from the selection would read to the policy as a user's correction, and it
    // would stop looking for the cheaper model that is the whole point of UR10.2.
    expect(lastBody()).not.toHaveProperty("pin");
  });

  it("reports the model the policy actually routed to, not the one selected (UR10.2, UR10.3)", async () => {
    const outcome = await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: null });
    expect(outcome.ok && outcome.value.model).toBe("gpt-4o-mini");
    expect(lastBody().branch).toBeNull();
  });

  it("falls back to the selected model when the runtime named none", async () => {
    mockFetch().mockResolvedValue(jsonResponse(200, { message: "chore: tidy" }));
    const outcome = await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: null });
    expect(outcome.ok && outcome.value).toEqual({
      message: "chore: tidy",
      model: "gpt-4o",
      durationMs: 0,
    });
  });
});

describe("Feature: zoc-agent-chat-rebuild, task 11.8: every failure says what to do about it", () => {
  it("refuses an empty staged diff before reaching the network", async () => {
    asMock(gitDiff).mockResolvedValue("");
    const outcome = await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: "main" });
    expect(outcome).toEqual({ ok: false, reason: "There are no staged changes to describe." });
    expect(mockFetch()).not.toHaveBeenCalled();
  });

  it("asks for a model when none is selected", async () => {
    asMock(resolveActiveModelRequestContext).mockResolvedValueOnce({
      provider: null,
      model: null,
    });
    const outcome = await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: "main" });
    expect(outcome).toEqual({ ok: false, reason: "Choose a model first." });
    expect(mockFetch()).not.toHaveBeenCalled();
  });

  it("distinguishes a runtime that never started from one that could not be reached", async () => {
    asMock(resolveRuntimeEndpoint).mockRejectedValueOnce(new Error("did not become ready"));
    expect(await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: null })).toEqual({
      ok: false,
      reason: "The agent runtime is not available.",
    });

    mockFetch().mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: null })).toEqual({
      ok: false,
      reason: "The agent runtime could not be reached.",
    });
  });

  it("prefers the runtime's own copy for a failure it can explain", async () => {
    mockFetch().mockResolvedValue(
      jsonResponse(400, {
        code: "no_key_configured",
        message: "Add an OpenAI key in Settings to use this model.",
      }),
    );
    expect(await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: null })).toEqual({
      ok: false,
      reason: "Add an OpenAI key in Settings to use this model.",
    });
  });

  it("has copy of its own when the runtime's body is not readable", async () => {
    mockFetch().mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.reject(new Error("not json")),
    } as unknown as Response);
    expect(await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: null })).toEqual({
      ok: false,
      reason: "The commit message could not be generated.",
    });
  });

  it("treats a 200 with an empty message as a failure, not as an empty commit message", async () => {
    mockFetch().mockResolvedValue(jsonResponse(200, { message: "   ", model: "m" }));
    expect(await generateCommitMessage({ stagedPaths: ["src/a.ts"], branch: null })).toEqual({
      ok: false,
      reason: "The model returned no usable message.",
    });
  });
});
