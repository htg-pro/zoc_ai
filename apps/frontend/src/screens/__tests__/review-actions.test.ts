import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Review Diff's writes — 02-main-screens.md §2.4.
 *
 * The two things worth pinning are the ones that cost real work if they regress.
 *
 *   1. The screen resolves to exactly one `POST /v1/agent/decision`, and "keep nothing then apply"
 *      is sent as `discard` — the endpoint answers 422 to an `apply` with an empty `acceptedPaths`,
 *      so sending it that way would leave the run blocked on a request it already refused.
 *   2. `loadReview` resets first. A kept path inherited from a previous review would be posted
 *      against this run and rejected by `run_pipeline`'s "paths outside the emitted diff" check.
 *
 * Drift (R12.7) is checked for its failure direction: a missing Tauri bridge must produce *no*
 * badges, not a "changed on disk" on every row.
 */

import type { AgentEvent } from "@/lib/agent-stream-context";

const postAgentDecision = vi.fn<(req: unknown) => Promise<unknown>>();
const fsReadText = vi.fn<(path: string) => Promise<string | null>>();

class GatewayRequestError extends Error {
  constructor(
    message: string,
    readonly code = "REVIEW_INVALID",
  ) {
    super(message);
    this.name = "GatewayRequestError";
  }
}

vi.mock("@/lib/gateway-client", () => ({ postAgentDecision, GatewayRequestError }));
vi.mock("@/lib/tauri-bridge", () => ({ fsReadText }));

const actions = await import("@/screens/review-actions");
const { patchAgentChat, resetAgentChat } = await import("@/screens/agent-chat-store");
const { readReview, resetReview, patchReview } = await import("@/screens/review-store");

/** SHA-256 of "old" — what the gateway would have stamped as `baseHash`. */
const HASH_OLD = "2c550a8f0b4a1e6d5d8a5fa8ea3c1e5e0c94a4f4d4f0d31fdbb1e0b0a5c4c4b2";

const DIFF = "@@ -1,1 +1,1 @@\n-old\n+new\n";

function reviewFrame(files: unknown[], checkpointId: string | null = "chk-1"): AgentEvent {
  return {
    type: "review",
    runId: "run-1",
    ts: "2026-08-20T10:00:00.000Z",
    files,
    validation: {
      typecheck: { status: "pass" },
      build: { status: "skipped" },
      tests: { status: "fail", output: "1 failing" },
    },
    checkpointId,
  } as unknown as AgentEvent;
}

/** Seed §2.3's store with a turn carrying one `review` frame, which is what §2.4 reads. */
function seed(files: unknown[] = [{ path: "a.ts", diff: DIFF, adds: 1, dels: 1 }]): void {
  patchAgentChat({
    turns: [{ id: "t1", prompt: "Fix the tail", runId: "run-1", events: [reviewFrame(files)] }],
    workspaceRoot: "/w",
    model: { provider: "llamacpp", model: "m", label: "qwen3-coder-30b", baseUrl: null },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  postAgentDecision.mockResolvedValue({});
  fsReadText.mockResolvedValue(null);
});

afterEach(() => {
  resetAgentChat();
  resetReview();
});

describe("loadReview", () => {
  it("seeds from the newest review frame, with the run it is blocked on", () => {
    seed();
    actions.loadReview();
    const state = readReview();
    expect(state.files).toHaveLength(1);
    expect(state.runId).toBe("run-1");
    expect(state.model).toBe("qwen3-coder-30b");
    expect(state.checkpointId).toBe("chk-1");
    expect(state.validation?.tests.status).toBe("fail");
  });

  it("takes the newest frame when a session has reviewed twice", () => {
    patchAgentChat({
      turns: [
        {
          id: "t1",
          prompt: "a",
          runId: "run-1",
          events: [reviewFrame([{ path: "old.ts", diff: DIFF, adds: 0, dels: 0 }])],
        },
        {
          id: "t2",
          prompt: "b",
          runId: "run-2",
          events: [reviewFrame([{ path: "new.ts", diff: DIFF, adds: 0, dels: 0 }])],
        },
      ],
      workspaceRoot: "/w",
    });
    actions.loadReview();
    expect(readReview().files[0]?.path).toBe("new.ts");
    expect(readReview().runId).toBe("run-2");
  });

  it("drops a previous review's verdicts, which would be rejected against this run", () => {
    patchReview({ verdicts: { "gone.ts": "kept" }, settled: "apply", error: "stale" });
    seed();
    actions.loadReview();
    expect(readReview().verdicts).toEqual({});
    expect(readReview().settled).toBeNull();
    expect(readReview().error).toBeNull();
  });

  it("leaves the screen empty when no run is waiting", () => {
    actions.loadReview();
    expect(readReview().files).toEqual([]);
    expect(readReview().runId).toBeNull();
  });
});

describe("selection", () => {
  beforeEach(() => {
    seed([
      { path: "a.ts", diff: DIFF, adds: 1, dels: 1 },
      { path: "b.ts", diff: DIFF, adds: 1, dels: 1 },
      { path: "c.ts", diff: DIFF, adds: 1, dels: 1 },
    ]);
    actions.loadReview();
  });

  it("clamps at both ends rather than wrapping", () => {
    actions.moveSelection(-1);
    expect(readReview().selected).toBe(0);
    actions.selectRow(99);
    expect(readReview().selected).toBe(2);
  });

  it("closes the popup on the last file's Next, instead of looping the queue", () => {
    actions.openDiff(2);
    expect(readReview().open).toBe(true);
    actions.nextFile();
    expect(readReview().open).toBe(false);
    expect(readReview().selected).toBe(2);
  });

  it("advances within the queue otherwise", () => {
    actions.openDiff(0);
    actions.nextFile();
    expect(readReview().selected).toBe(1);
    expect(readReview().open).toBe(true);
  });

  it("refuses to open a popup over an empty queue", () => {
    resetReview();
    actions.openDiff();
    expect(readReview().open).toBe(false);
  });

  it("drops maximize when the popup closes, so the next one opens at its drawn size", () => {
    actions.openDiff(0);
    actions.toggleMaximized();
    actions.closeDiff();
    expect(readReview().maximized).toBe(false);
  });
});

describe("verdicts", () => {
  beforeEach(() => {
    seed([
      { path: "a.ts", diff: DIFF, adds: 1, dels: 1 },
      { path: "b.ts", diff: DIFF, adds: 1, dels: 1 },
    ]);
    actions.loadReview();
  });

  it("records one file at a time without disturbing the other", () => {
    actions.keepFile("a.ts");
    actions.revertFile("b.ts");
    expect(readReview().verdicts).toEqual({ "a.ts": "kept", "b.ts": "reverted" });
  });

  it("keepAllFiles overrides a revert — it decides every file", () => {
    actions.revertFile("a.ts");
    actions.keepAllFiles();
    expect(readReview().verdicts).toEqual({ "a.ts": "kept", "b.ts": "kept" });
  });
});

describe("submitReview", () => {
  beforeEach(() => {
    seed([
      { path: "a.ts", diff: DIFF, adds: 1, dels: 1 },
      { path: "b.ts", diff: DIFF, adds: 1, dels: 1 },
    ]);
    actions.loadReview();
  });

  it("posts one decision carrying the kept paths only", async () => {
    actions.keepFile("b.ts");
    await expect(actions.submitReview("apply")).resolves.toBe(true);
    expect(postAgentDecision).toHaveBeenCalledTimes(1);
    expect(postAgentDecision).toHaveBeenCalledWith({
      runId: "run-1",
      decision: "apply",
      acceptedPaths: ["b.ts"],
    });
    expect(readReview().settled).toBe("apply");
    expect(readReview().open).toBe(false);
  });

  it("sends discard when nothing was kept, because an empty apply is a 422", async () => {
    await actions.submitReview("apply");
    expect(postAgentDecision).toHaveBeenCalledWith({
      runId: "run-1",
      decision: "discard",
      acceptedPaths: [],
    });
    expect(readReview().settled).toBe("discard");
  });

  it("sends no paths on an explicit discard, even with files kept", async () => {
    actions.keepAllFiles();
    await actions.submitReview("discard");
    expect(postAgentDecision).toHaveBeenCalledWith({
      runId: "run-1",
      decision: "discard",
      acceptedPaths: [],
    });
  });

  it("answers once — the gateway's waiter is a one-shot", async () => {
    await actions.submitReview("discard");
    await expect(actions.submitReview("apply")).resolves.toBe(false);
    expect(postAgentDecision).toHaveBeenCalledTimes(1);
  });

  it("does nothing with no run to post against", async () => {
    resetReview();
    await expect(actions.submitReview("discard")).resolves.toBe(false);
    expect(postAgentDecision).not.toHaveBeenCalled();
  });

  it("surfaces the gateway's own message and stays answerable", async () => {
    postAgentDecision.mockRejectedValueOnce(
      new GatewayRequestError("review decision included paths outside the emitted diff"),
    );
    await expect(actions.submitReview("discard")).resolves.toBe(false);
    expect(readReview().error).toContain("outside the emitted diff");
    expect(readReview().settled).toBeNull();
    expect(readReview().submitting).toBe(false);
  });

  it("says the service is unreachable for a transport failure, not the raw error", async () => {
    postAgentDecision.mockRejectedValueOnce(new TypeError("fetch failed"));
    await actions.submitReview("discard");
    expect(readReview().error).toContain("Can't reach the agent service");
  });
});

describe("detectDrift (R12.7)", () => {
  it("badges a file whose target no longer hashes to the proposal's baseHash", async () => {
    seed([{ path: "a.ts", diff: DIFF, adds: 1, dels: 1, baseHash: HASH_OLD }]);
    actions.loadReview();
    fsReadText.mockResolvedValue("the user edited this since");
    await actions.detectDrift();
    expect(fsReadText).toHaveBeenCalledWith("/w/a.ts");
    expect(readReview().drifted).toEqual(["a.ts"]);
  });

  it("leaves a matching file alone", async () => {
    const text = "unchanged since the proposal";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    seed([{ path: "a.ts", diff: DIFF, adds: 1, dels: 1, baseHash: hex }]);
    actions.loadReview();
    fsReadText.mockResolvedValue(text);
    await actions.detectDrift();
    expect(readReview().drifted).toEqual([]);
  });

  it("treats a create as undrifted — there was no target to hash", async () => {
    seed([{ path: "new.ts", diff: DIFF, adds: 1, dels: 0 }]);
    actions.loadReview();
    await actions.detectDrift();
    expect(fsReadText).not.toHaveBeenCalled();
    expect(readReview().drifted).toEqual([]);
  });

  it("badges nothing when the bridge throws, rather than every row", async () => {
    seed([
      { path: "a.ts", diff: DIFF, adds: 1, dels: 1, baseHash: HASH_OLD },
      { path: "b.ts", diff: DIFF, adds: 1, dels: 1, baseHash: HASH_OLD },
    ]);
    actions.loadReview();
    fsReadText.mockRejectedValue(new Error("no tauri bridge in a browser preview"));
    await actions.detectDrift();
    expect(readReview().drifted).toEqual([]);
  });

  it("does nothing without a workspace to read against", async () => {
    seed([{ path: "a.ts", diff: DIFF, adds: 1, dels: 1, baseHash: HASH_OLD }]);
    actions.loadReview();
    patchAgentChat({ workspaceRoot: null });
    await actions.detectDrift();
    expect(readReview().drifted).toEqual([]);
  });
});
