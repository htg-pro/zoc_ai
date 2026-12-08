/** Feature: zoc-agent-chat-rebuild, R15.2, R16.4. */
import { expect, it } from "vitest";
import { restoreConversation } from "../restore-conversation";

const user = (id: string, text: string) => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (id: string, userMessageId: string, terminal = true) => ({
  id,
  role: "assistant",
  metadata: { runId: id, userMessageId },
  parts: [
    { type: "text", text: `Answer to ${userMessageId}` },
    ...(terminal
      ? [
          {
            type: "data-zoc-run",
            data: {
              type: "run-lifecycle",
              seq: 1,
              runId: id,
              messageId: id,
              ts: "2026-11-22T00:00:00Z",
              state: "completed",
            },
          },
        ]
      : []),
  ],
});

it("restores queued runs to the correct user identity rather than arrival order", () => {
  const restored = restoreConversation([
    user("u1", "First"),
    user("u2", "Second"),
    assistant("r2", "u2"),
    assistant("r1", "u1"),
  ]);
  expect(restored.turns.map((turn) => [turn.id, turn.runId])).toEqual([
    ["u1", "r1"],
    ["u2", "r2"],
  ]);
  expect(restored.interrupted).toBe(false);
});

it("keeps partial responses and identifies uncertain admission without running effects", () => {
  const restored = restoreConversation([
    user("u1", "First"),
    assistant("r1", "u1", false),
    user("u2", "Uncertain admission"),
  ]);
  expect(restored.turns[0]?.message?.parts[0]).toMatchObject({ text: "Answer to u1" });
  expect(restored.turns[1]?.runId).toBeNull();
  expect(restored.interrupted).toBe(true);
});

it("reports malformed records while restoring the rest without modifying originals", () => {
  const records = [user("u1", "First"), { broken: true }, assistant("r1", "u1")];
  const before = JSON.stringify(records);
  expect(restoreConversation(records)).toMatchObject({ invalidRecords: 1, interrupted: false });
  expect(JSON.stringify(records)).toBe(before);
});

it("restores migrated multi-turn identities and marks an explicit interruption for inspection", () => {
  const interrupted = assistant("legacy-run:r2", "legacy-user:u2");
  interrupted.parts[1] = {
    type: "data-zoc-run",
    data: {
      type: "run-lifecycle",
      seq: 7,
      runId: "legacy-run:r2",
      messageId: "legacy-assistant:a2",
      ts: "2026-11-22T00:00:00Z",
      state: "interrupted",
    },
  };
  const records = [
    user("legacy-user:u1", "First"),
    {
      ...assistant("legacy-run:r1", "legacy-user:u1"),
      legacyDiary: { schemaVersion: 1, sourceRunId: "r1" },
    },
    user("legacy-user:u2", "Second"),
    { ...interrupted, legacyDiary: { schemaVersion: 1, sourceRunId: "r2" } },
  ];
  const before = JSON.stringify(records);
  const restored = restoreConversation(records);
  expect(restored.turns.map((turn) => [turn.id, turn.runId])).toEqual([
    ["legacy-user:u1", "legacy-run:r1"],
    ["legacy-user:u2", "legacy-run:r2"],
  ]);
  expect(restored).toMatchObject({ interrupted: true, invalidRecords: 0 });
  expect(restored.turns.every((turn) => turn.events.length === 0)).toBe(true);
  expect(JSON.stringify(records)).toBe(before);
});
