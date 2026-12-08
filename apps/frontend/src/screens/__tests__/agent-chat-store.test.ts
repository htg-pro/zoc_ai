import { describe, expect, it } from "vitest";

import type { AgentEvent } from "@/lib/agent-stream-context";
import {
  allowlistPrefix,
  approvalHint,
  assistantMeta,
  blocksFor,
  commandMeta,
  compactCount,
  compactElapsed,
  contextText,
  foldTranscript,
  hasReview,
  isLive,
  lastBudget,
  pendingApproval,
  planProgress,
  readAgentChat,
  readMeta,
  resetAgentChat,
  runElapsedMs,
  sessionTitle,
  tokensPerSecond,
  tokensText,
  type AgentChatData,
  type ChatTurn,
} from "@/screens/agent-chat-store";
import { MISSING } from "@/screens/overview-loader";

/* The §2.3 fold, and every number the header and the dock claim.
 *
 * This is the file that pins the four producer facts the render was built on, because each is a
 * thing the bus does *not* do and so cannot be discovered by looking at a screenshot:
 *
 *   1. a decision is never echoed back on the bus, so the answer has to come from our own record;
 *   2. `outputDelta` is never emitted — command output arrives whole, as a clipped `outputTail`;
 *   3. `commandId` is a constant per emitter, so it must not be used to key a card;
 *   4. every `EditFileEvent` is terminal, so no frame is ever revised.
 *
 * If a later change to the gateway makes one of these false, the case that encodes it is the thing
 * that should break — not the transcript, silently, in front of a user.
 */

const TS = "2026-08-20T10:00:00.000Z";

/** A frame with the base fields filled, so a case names only what it is about. */
function frame(event: Record<string, unknown>): AgentEvent {
  return { runId: "run-1", ts: TS, ...event } as unknown as AgentEvent;
}

function turn(events: readonly AgentEvent[], prompt = "fix the stream tail"): ChatTurn {
  return { id: "t1", prompt, runId: "run-1", events };
}

function state(patch: Partial<AgentChatData> = {}): AgentChatData {
  resetAgentChat();
  return { ...readAgentChat(), ...patch };
}

describe("foldTranscript", () => {
  it("makes one block per frame, in arrival order", () => {
    const blocks = foldTranscript(
      [
        frame({ type: "thinking", seq: 1, text: "reading", collapsible: true, truncated: false }),
        frame({ type: "read-files", seq: 2, files: [{ path: "a.ts" }, { path: "b.ts" }] }),
        frame({ type: "summary", seq: 3, text: "done" }),
      ],
      "t1",
    );

    expect(blocks.map((b) => b.kind)).toEqual(["thinking", "read", "assistant"]);
    expect(blocks.map((b) => b.id)).toEqual(["t1:1", "t1:2", "t1:3"]);
  });

  it("accumulates `token` frames into one assistant block, and closes it on `done`", () => {
    const blocks = foldTranscript(
      [
        frame({ type: "token", seq: 1, text: "Rebuilt " }),
        frame({ type: "token", seq: 2, text: "the tail." }),
      ],
      "t1",
    );

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "assistant",
      text: "Rebuilt the tail.",
      streaming: true,
    });

    const closed = foldTranscript(
      [
        frame({ type: "token", seq: 1, text: "Rebuilt." }),
        frame({ type: "token", seq: 2, text: "", done: true }),
      ],
      "t1",
    );
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ streaming: false });
  });

  it("opens a second assistant block when a summary interrupts a token run", () => {
    const blocks = foldTranscript(
      [
        frame({ type: "token", seq: 1, text: "first" }),
        frame({ type: "summary", seq: 2, text: "middle" }),
        frame({ type: "token", seq: 3, text: "second" }),
      ],
      "t1",
    );

    expect(blocks.map((b) => b.kind)).toEqual(["assistant", "assistant", "assistant"]);
    expect(blocks.map((b) => (b.kind === "assistant" ? b.text : ""))).toEqual([
      "first",
      "middle",
      "second",
    ]);
  });

  it("revises the plan in place rather than drawing a second checklist", () => {
    const blocks = foldTranscript(
      [
        frame({
          type: "plan",
          seq: 1,
          items: [
            { id: "p1", label: "Read the tail", status: "done" },
            { id: "p2", label: "Fix the clip", status: "pending" },
          ],
        }),
        frame({ type: "plan-update", seq: 2, id: "p2", status: "active" }),
      ],
      "t1",
    );

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "plan",
      items: [
        { id: "p1", status: "done" },
        { id: "p2", status: "active" },
      ],
    });
  });

  it("drops a plan revision for a row the plan never listed", () => {
    const blocks = foldTranscript(
      [
        frame({ type: "plan", seq: 1, items: [{ id: "p1", label: "One", status: "pending" }] }),
        frame({ type: "plan-update", seq: 2, id: "ghost", status: "done" }),
      ],
      "t1",
    );

    expect(blocks[0]).toMatchObject({ items: [{ id: "p1", status: "pending" }] });
  });

  it("keeps two commands from one emitter apart, because `commandId` is a constant", () => {
    const blocks = foldTranscript(
      [
        frame({
          type: "command",
          seq: 1,
          command: "pnpm test",
          commandId: "react-shell",
          status: "pass",
        }),
        frame({
          type: "command",
          seq: 2,
          command: "pnpm build",
          commandId: "react-shell",
          status: "running",
        }),
      ],
      "t1",
    );

    expect(blocks).toHaveLength(2);
    expect(blocks.map((b) => (b.kind === "command" ? b.command : ""))).toEqual([
      "pnpm test",
      "pnpm build",
    ]);
  });

  it("leaves a command with no status running, which is the MCP host's row", () => {
    const blocks = foldTranscript(
      [frame({ type: "command", seq: 1, command: "mcp:fetch", mcpServerId: "playwright" })],
      "t1",
    );

    expect(blocks[0]).toMatchObject({ status: "running", durationMs: null, output: "" });
  });

  it("takes a command's output whole, since there is no incremental producer", () => {
    const blocks = foldTranscript(
      [frame({ type: "command", seq: 1, command: "pnpm test", outputTail: "PASS 41 tests" })],
      "t1",
    );

    expect(blocks[0]).toMatchObject({ output: "PASS 41 tests" });
  });

  it("gives a check run the duration a plain command does not have", () => {
    const blocks = foldTranscript(
      [
        frame({
          type: "test-results",
          seq: 1,
          status: "fail",
          command: "pnpm test",
          source: "vitest",
          passed: 40,
          failed: 1,
          exitCode: 1,
          outputTail: "1 failed",
          durationMs: 3400,
          timedOut: false,
        }),
      ],
      "t1",
    );

    expect(blocks[0]).toMatchObject({ kind: "command", status: "fail", durationMs: 3400 });
  });

  it("answers an approval from our own record, because the bus never echoes one", () => {
    const events = [frame({ type: "approval", seq: 1, prompt: "Approve writing a.ts" })];

    expect(foldTranscript(events, "t1")[0]).toMatchObject({ decision: null, operation: null });
    expect(foldTranscript(events, "t1", { "t1:1": "reject" })[0]).toMatchObject({
      decision: "reject",
    });
  });

  it("draws a denied permission and swallows the allows", () => {
    const blocks = foldTranscript(
      [
        frame({
          type: "permission",
          seq: 1,
          kind: "terminal",
          name: "git push",
          effect: "allow",
          reason: "allowlisted",
        }),
        frame({
          type: "permission",
          seq: 2,
          kind: "terminal",
          name: "rm -rf /",
          effect: "deny",
          reason: "outside the workspace",
        }),
      ],
      "t1",
    );

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "error",
      message: "rm -rf / denied — outside the workspace",
    });
  });

  it("draws a failed run's reason and nothing for a clean finish", () => {
    expect(
      foldTranscript([frame({ type: "done", seq: 1, ok: true, filesChanged: 2 })], "t1"),
    ).toEqual([]);
    expect(
      foldTranscript(
        [frame({ type: "done", seq: 1, ok: false, reason: "cancelled", filesChanged: 0 })],
        "t1",
      )[0],
    ).toMatchObject({ kind: "error", message: "cancelled" });
  });

  it("ignores the frames that feed the header rather than the transcript", () => {
    expect(
      foldTranscript(
        [
          frame({ type: "stage", seq: 1, stage: "plan", state: "active" }),
          frame({
            type: "budget",
            seq: 2,
            tokensUsed: 10,
            tokenLimit: 100,
            iterations: 1,
            recoveries: 0,
          }),
          frame({
            type: "review",
            seq: 3,
            files: [],
            validation: {
              typecheck: { status: "pass" },
              build: { status: "pass" },
              tests: { status: "pass" },
            },
          }),
        ],
        "t1",
      ),
    ).toEqual([]);
  });
});

describe("blocksFor", () => {
  it("opens each turn with the user's own words, which no frame carries", () => {
    const data = state({
      turns: [
        turn([frame({ type: "summary", seq: 1, text: "done" })]),
        { id: "t2", prompt: "now the tests", runId: "run-2", events: [] },
      ],
    });

    expect(blocksFor(data).map((b) => b.kind)).toEqual(["user", "assistant", "user"]);
  });

  it("skips a blank prompt rather than drawing an empty bubble", () => {
    expect(blocksFor(state({ turns: [turn([], "   ")] }))).toEqual([]);
  });
});

describe("derivations", () => {
  const budget = (seq: number, tokensUsed: number, ts: string): AgentEvent =>
    frame({
      type: "budget",
      seq,
      tokensUsed,
      tokenLimit: 262144,
      iterations: 1,
      recoveries: 0,
      ts,
    });

  it("reports MISSING rather than zero before a producer has run", () => {
    const empty = state();
    expect(tokensText(empty.turns)).toBe(MISSING);
    expect(contextText(empty.turns)).toBe(`context ${MISSING}`);
    expect(lastBudget(empty.turns)).toBeNull();
    expect(runElapsedMs(empty.turns, Date.parse(TS))).toBeNull();
    expect(compactElapsed(null)).toBe(MISSING);
    expect(commandMeta(null)).toBe(MISSING);
    expect(readMeta(["only.ts"])).toBe(MISSING);
  });

  it("reads the newest budget frame, and both halves of the context from it", () => {
    const turns = [turn([budget(1, 1000, TS), budget(2, 48200, TS)])];
    expect(tokensText(turns)).toBe("48.2k tok");
    expect(contextText(turns)).toBe("context 48.2k / 262k");
  });

  it("differences two budget frames for a rate, and refuses one", () => {
    expect(tokensPerSecond([turn([budget(1, 100, TS)])])).toBeNull();
    expect(
      tokensPerSecond([
        turn([budget(1, 100, "2026-08-20T10:00:00.000Z"), budget(2, 480, "2026-08-20T10:00:10Z")]),
      ]),
    ).toBe(38);
  });

  it("clocks the run off the bus, and stops it at the done frame", () => {
    const events = [
      frame({ type: "intent", seq: 1, text: "go", modelTier: "edge", contextWindowTokens: 8 }),
      frame({
        type: "done",
        seq: 2,
        ok: true,
        filesChanged: 1,
        ts: "2026-08-20T10:02:14.000Z",
      }),
    ];
    // A later `now` cannot move a finished run's elapsed reading.
    expect(runElapsedMs([turn(events)], Date.parse("2026-08-20T11:00:00Z"))).toBe(134_000);
    expect(compactElapsed(134_000)).toBe("2m 14s");
  });

  it("is live only while a subscription is up and no done frame has landed", () => {
    expect(isLive(state({ status: "open", turns: [turn([])] }))).toBe(true);
    expect(isLive(state({ status: "closed", turns: [turn([])] }))).toBe(false);
    expect(
      isLive(
        state({
          status: "open",
          turns: [turn([frame({ type: "done", seq: 1, ok: true, filesChanged: 0 })])],
        }),
      ),
    ).toBe(false);
  });

  it("spells the counts the export drew", () => {
    expect(compactCount(999)).toBe("999");
    expect(compactCount(48_200)).toBe("48.2k");
    // The export's "262k": the decimal is dropped past 100 of a unit, where it is noise.
    expect(compactCount(262_144)).toBe("262k");
    expect(compactCount(1_240_000)).toBe("1.2M");
    expect(commandMeta(250)).toBe("250ms");
    expect(commandMeta(3400)).toBe("3.4s");
    expect(readMeta(["a.ts", "b.ts", "c.ts"])).toBe("3 files");
    expect(
      planProgress([
        { id: "1", label: "a", status: "done" },
        { id: "2", label: "b", status: "active" },
      ]),
    ).toBe("1 of 2 done");
  });

  it("names the model without inventing a rate for it", () => {
    const model = {
      provider: "llamacpp",
      model: "qwen3-coder-30b",
      label: "qwen3-coder-30b",
      baseUrl: null,
    };
    expect(assistantMeta(state({ model, turns: [turn([])] }))).toBe("qwen3-coder-30b");
    expect(assistantMeta(state())).toBe(MISSING);
  });

  it("reports the policy this run was started under", () => {
    expect(approvalHint(state({ approvals: "sandboxed", isolate: true }))).toBe(
      "sandboxed · worktree only",
    );
    expect(approvalHint(state({ approvals: "ask", isolate: false }))).toBe("ask · working tree");
  });

  it("finds only an unanswered approval, and only the newest one", () => {
    const asking = foldTranscript(
      [frame({ type: "approval", seq: 1, prompt: "Approve writing a.ts" })],
      "t1",
    );
    expect(pendingApproval(asking)?.id).toBe("t1:1");
    expect(
      pendingApproval(
        foldTranscript([frame({ type: "approval", seq: 1, prompt: "?" })], "t1", {
          "t1:1": "approve",
        }),
      ),
    ).toBeNull();
  });

  it("takes an allowlist entry as a prefix, since that is what the matcher accepts", () => {
    expect(allowlistPrefix("git commit -m 'wip'")).toBe("git commit");
    expect(allowlistPrefix("ls -la /tmp")).toBe("ls");
    expect(allowlistPrefix("pytest")).toBe("pytest");
    expect(allowlistPrefix("   ")).toBe("");
  });

  it("titles the session from the first turn's first line", () => {
    expect(sessionTitle([turn([], "Rebuild the pipeline\nand the tail")])).toBe(
      "Rebuild the pipeline",
    );
    expect(sessionTitle([])).toBe("New session");
    expect(sessionTitle([turn([], "x".repeat(100))])).toHaveLength(80);
  });

  it("gates the review button on a review frame having arrived", () => {
    expect(hasReview([turn([])])).toBe(false);
    expect(
      hasReview([
        turn([
          frame({
            type: "review",
            seq: 1,
            files: [],
            validation: {
              typecheck: { status: "pass" },
              build: { status: "pass" },
              tests: { status: "pass" },
            },
          }),
        ]),
      ]),
    ).toBe(true);
  });
});
