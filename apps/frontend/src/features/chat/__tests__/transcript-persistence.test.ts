/**
 * Regression tests for corrupt transcript parts and forward-compatible restore.
 * Feature: zoc-agent-chat-rebuild, R15.6, R7.6.
 */
import { describe, expect, it } from "vitest";

import { restoreTranscript } from "@/features/chat/transcript-persistence";
import { rowsOfMessage } from "@/features/chat/transcript-model";
import { runStreamsOf } from "@/features/chat/run-streams";

describe("transcript boundary validation", () => {
  it("counts corrupt parts as unreadable messages and still restores neighboring turns", () => {
    const message = (id: string, parts: unknown[]) => ({ id, role: "assistant", parts });
    const records = [
      message("before", [{ type: "text", text: "before" }]),
      message("null-part", [null]),
      message("no-type", [{}]),
      message("invalid-type", [{ type: 1 }]),
      message("invalid-text", [{ type: "text", text: { value: "broken" } }]),
      message("null-data", [{ type: "data-zoc-run", data: null }]),
      message("invalid-source", [
        { type: "text", text: "answer" },
        { type: "data-zoc-source", data: {} },
      ]),
      message("after", [{ type: "text", text: "after" }]),
    ];

    const restored = restoreTranscript(records);

    expect(restored.skipped).toBe(6);
    expect(restored.messages.map((item) => item.id)).toEqual(["before", "after"]);
    expect(() => restored.messages.flatMap((item) => rowsOfMessage(item))).not.toThrow();
    expect(() => runStreamsOf(restored.messages)).not.toThrow();
  });

  it("preserves future part types so the transcript can show its unknown-event placeholder", () => {
    const future = {
      id: "future",
      role: "assistant",
      parts: [{ type: "data-zoc-future", data: { value: 1 } }],
    };

    const restored = restoreTranscript([future]);

    expect(restored.skipped).toBe(0);
    expect(restored.messages[0]).toBe(future);
    expect(rowsOfMessage(restored.messages[0]!)).toMatchObject([
      { kind: "unknown", discriminant: "data-zoc-future" },
    ]);
  });

  it("restores sources without optional titles or URLs", () => {
    const message = {
      id: "source-message",
      role: "assistant",
      parts: [
        {
          type: "data-zoc-source",
          data: {
            type: "source",
            seq: 1,
            runId: "run",
            messageId: "source-message",
            ts: "2026-11-22T10:00:00Z",
            sources: [{ sourceId: "source-1", kind: "document" }],
            citations: [],
          },
        },
      ],
    };

    expect(restoreTranscript([message])).toEqual({ messages: [message], skipped: 0 });
  });
});
