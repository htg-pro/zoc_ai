import { describe, expect, it } from "vitest";
import type { TranscriptSnapshot } from "@zoc-studio/shared-types";
import { sameTaskCheckpoint, taskRunCheckpoint } from "../task-checkpoint.ts";

function snapshot(parts: unknown[]): TranscriptSnapshot {
  return {
    schemaVersion: 1,
    revision: 12,
    recovery: null,
    draft: null,
    checkpoints: [],
    runJournal: [],
    messages: [
      { id: "assistant", role: "assistant", metadata: { runId: "old", lastSeq: 9 }, parts },
    ],
  };
}

describe("Feature: zoc-agent-chat-rebuild, task 21: task checkpoint references", () => {
  it("binds exact completed receipts and reports unfinished effects without executable replay", () => {
    const parts = [
      {
        type: "tool-workspace_read",
        toolCallId: "read",
        state: "input-available",
        input: { path: "a" },
      },
      {
        type: "tool-workspace_run_command",
        toolCallId: "done",
        state: "output-available",
        input: { command: "fixture" },
        output: { ok: true, exitCode: 0 },
      },
      {
        type: "tool-workspace_apply_hunks",
        toolCallId: "pending",
        state: "input-available",
        input: { files: [] },
      },
    ];
    const checkpoint = taskRunCheckpoint(snapshot(parts), "old")!;
    expect(checkpoint).toMatchObject({
      runId: "old",
      assistantMessageId: "assistant",
      lastSeq: 9,
      transcriptRevision: 12,
    });
    expect(checkpoint.effects.map((effect) => effect.state)).toEqual(["completed", "uncertain"]);
    expect(checkpoint.uncertainEffects).toEqual([checkpoint.effects[1]]);
    expect(checkpoint.effects[0]?.receiptHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(checkpoint.effects[1]?.receiptHash).toBeNull();
    const changed = taskRunCheckpoint(
      snapshot([...parts, { type: "text", text: "changed" }]),
      "old",
    )!;
    expect(changed.partsHash).not.toBe(checkpoint.partsHash);
  });

  it("keeps a synthesized abandoned tool error uncertain in the SDK result metadata", () => {
    const checkpoint = taskRunCheckpoint(
      snapshot([
        {
          type: "tool-workspace_run_command",
          toolCallId: "lost",
          input: { command: "fixture" },
          state: "output-error",
          errorText: "The tool was abandoned",
          resultProviderMetadata: { zoc: { code: "tool_abandoned" } },
        },
      ]),
      "old",
    )!;
    expect(checkpoint.uncertainEffects).toHaveLength(1);
    expect(checkpoint.effects[0]?.state).toBe("uncertain");
  });

  it("keeps a cancelled command without a native result receipt uncertain", () => {
    const checkpoint = taskRunCheckpoint(
      snapshot([
        {
          type: "tool-workspace_run_command",
          toolCallId: "cancelled",
          input: { command: "fixture" },
          state: "output-available",
          output: { ok: false, code: "run_cancelled" },
        },
      ]),
      "old",
    )!;
    expect(checkpoint.uncertainEffects).toHaveLength(1);
    expect(checkpoint.effects[0]?.receiptHash).toBeNull();
  });

  it("refuses ambiguous assistant ownership and unidentifiable effect parts", () => {
    const value = snapshot([]);
    value.messages.push({ ...value.messages[0]!, id: "another-assistant" });
    expect(taskRunCheckpoint(value, "old")).toBeNull();
    expect(taskRunCheckpoint(snapshot([{ type: "tool-workspace_apply_hunks" }]), "old")).toBeNull();
    expect(
      taskRunCheckpoint(snapshot([{ type: "dynamic-tool", toolCallId: "x" }]), "old"),
    ).toBeNull();
  });

  it("reconciles retained effect lists, assistant identity and cursor with the source run", () => {
    const current = taskRunCheckpoint(
      snapshot([
        {
          type: "tool-workspace_run_command",
          toolCallId: "no-result",
          state: "output-available",
        },
      ]),
      "old",
    )!;
    expect(current.uncertainEffects).toHaveLength(1);
    expect(
      sameTaskCheckpoint(current, {
        ...current,
        transcriptRevision: current.transcriptRevision - 1,
      }),
    ).toBe(true);
    for (const changed of [
      { assistantMessageId: "another-assistant" },
      { lastSeq: current.lastSeq - 1 },
      { effects: [], uncertainEffects: [] },
      { transcriptRevision: current.transcriptRevision + 1 },
    ])
      expect(sameTaskCheckpoint(current, { ...current, ...changed })).toBe(false);
  });

  it("refuses recovered or oversized evidence rather than hiding uncertainty", () => {
    const value = snapshot([]);
    value.recovery = { backup: "preserved" };
    expect(taskRunCheckpoint(value, "old")).toBeNull();
    const parts = Array.from({ length: 101 }, (_, index) => ({
      type: "tool-workspace_run_command",
      toolCallId: String(index),
      state: "input-available",
      input: { command: "fixture" },
    }));
    expect(taskRunCheckpoint(snapshot(parts), "old")).toBeNull();
  });
});
