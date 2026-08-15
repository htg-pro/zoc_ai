/**
 * Producer → Review_Tally → apply, across the process boundary — ui-rebuild UR2.5.4, UR2.5.7, UR2.5.8.
 *
 * Feature: zoc-agent-chat-rebuild, task 18.2 (R10.2, R10.3, R10.8).
 *
 * The defect this covers was a break *between* two working halves: `agent-runtime`'s `writer.diff()`
 * had no caller, and this app's review surface was complete and starving. Each half had its own tests
 * and both passed. So the assertion that matters is the one no single-package test can make — the ids
 * the runtime mints are the ids this app records a decision against, and the same ids come back out of
 * `applicableHunks` for the apply call.
 *
 * ## Why the producer is imported rather than restated
 *
 * A fixture written by hand here would pass while the two ends disagreed, which is precisely the
 * failure mode. The precedent is `mode-consequence.ts` importing `checkCapability` from the runtime for
 * the same reason: one owner per rule. It is a relative path rather than a package export because
 * `diff-parts.ts` imports `node:crypto` — legitimate in the runtime and in a Vitest process, and a
 * broken renderer bundle if production code ever reached for it.
 */
import { describe, expect, it } from "vitest";
import type { DiffPart, PlanPart } from "@zoc-studio/shared-types";

// The producer, by relative path — see the header for why it is not a package export.
import { diffPartsOf } from "../../../../../agent-runtime/src/tools/diff-parts.ts";
import { hunkLines } from "../review/hunk-lines";
import { applicableHunks, applyEnabled, reviewTally } from "../review/hunk-selection";
import { FILE_LEVEL_DECISION } from "../store";

const PLAN_ID = "plan_round_trip";

const UNIFIED = [
  "@@ -12,5 +12,6 @@ export class ToolWriter {",
  "   constructor(callId: string) {",
  "-    this.chunks = [];",
  "+    this.out = new PassThrough();",
  "+    this.closed = false;",
  "   }",
].join("\n");

/** The runtime's payloads, stamped the way `RunWriter` stamps them. */
function emitted(): readonly DiffPart[] {
  return diffPartsOf({
    planId: PLAN_ID,
    files: [
      {
        path: "src/agent/tool-bus.ts",
        action: "modify",
        unifiedDiff: UNIFIED,
        baseDigest: "sha:1",
      },
      { path: "src/agent/bus.ts", action: "rename", sourcePath: "src/agent/old-bus.ts" },
    ],
  }).map((payload, index) => ({
    type: "diff" as const,
    seq: index + 2,
    runId: "run_1",
    messageId: "msg_1",
    ts: "2026-08-11T12:00:00.000Z",
    ...payload,
  }));
}

const PLAN: PlanPart = {
  type: "plan",
  seq: 1,
  runId: "run_1",
  messageId: "msg_1",
  ts: "2026-08-11T12:00:00.000Z",
  planId: PLAN_ID,
  title: "Stream tool output",
  files: [
    {
      path: "src/agent/tool-bus.ts",
      action: "modify",
      rationale: "Replace the buffer with a passthrough stream.",
      addedLines: 2,
      removedLines: 1,
      hunkCount: 1,
    },
    {
      path: "src/agent/bus.ts",
      action: "rename",
      sourcePath: "src/agent/old-bus.ts",
      rationale: "Name it for what it is.",
      addedLines: 0,
      removedLines: 0,
      hunkCount: 0,
    },
  ],
};

describe("Feature: zoc-agent-chat-rebuild, task 18.2: the review path, end to end", () => {
  it("counts what the runtime emitted instead of 0 of 0 (UR2.5.7)", () => {
    // The visible symptom: the footer read "0 of 0" beside a header saying "1 hunk", because the
    // tally iterated an empty diff list. It was never the counter that was wrong.
    const tally = reviewTally(PLAN, emitted(), {}, new Map());
    // One hunk in the modify, one file-level decision for the hunkless rename.
    expect(tally.total).toBe(2);
    expect(tally.accepted).toBe(0);
    expect(tally.staleFiles).toBe(0);
  });

  it("hands apply the same ids the runtime minted (UR2.5.4, UR2.5.8)", () => {
    const diffs = emitted();
    const hunkId = diffs[0]?.hunks[0]?.hunkId;
    expect(hunkId).toMatch(/^[0-9a-f]{12}$/u);

    const decisions = {
      [PLAN_ID]: {
        "src/agent/tool-bus.ts": { [hunkId as string]: "accepted" as const },
        "src/agent/bus.ts": { [FILE_LEVEL_DECISION]: "accepted" as const },
      },
    };

    const selection = applicableHunks(PLAN, diffs, decisions, new Map());
    expect(selection.hunkIds).toEqual([hunkId]);
    expect(selection.acceptedFiles).toEqual(["src/agent/bus.ts"]);
    expect(selection.blockedPaths).toEqual([]);
    // The control that was permanently disabled behind "select at least one hunk".
    expect(applyEnabled(selection)).toBe(true);
  });

  it("renders the emitted patch with the file's own line numbers", () => {
    const hunk = emitted()[0]?.hunks[0];
    const lines = hunkLines(hunk as NonNullable<typeof hunk>);
    // The `@@` line the producer keeps at the head of the patch is not a line of the file.
    expect(lines.map((line) => line.kind)).toEqual(["context", "remove", "add", "add", "context"]);
    expect(lines[0]).toMatchObject({ oldNumber: 12, newNumber: 12 });
    expect(lines[1]).toMatchObject({ kind: "remove", oldNumber: 13 });
    expect(lines[2]).toMatchObject({ kind: "add", newNumber: 13 });
  });

  it("blocks a file whose digest moved under the review (UR2.5.6)", () => {
    const diffs = emitted();
    const onDisk = new Map([["src/agent/tool-bus.ts", "sha:2"]]);
    const hunkId = diffs[0]?.hunks[0]?.hunkId as string;
    const decisions = {
      [PLAN_ID]: { "src/agent/tool-bus.ts": { [hunkId]: "accepted" as const } },
    };

    const selection = applicableHunks(PLAN, diffs, decisions, onDisk);
    // Stale counts as stale and as nothing else: the accepted hunk does not travel, and the path is
    // reported so the card can offer Regenerate rather than dropping it silently.
    expect(selection.hunkIds).toEqual([]);
    expect(selection.blockedPaths).toEqual(["src/agent/tool-bus.ts"]);
    expect(reviewTally(PLAN, diffs, decisions, onDisk).staleFiles).toBe(1);
  });
});
