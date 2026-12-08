import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/agent-stream-context";
import {
  conversationHistory,
  readAgentChat,
  resetAgentChat,
  type ChatTurn,
} from "@/screens/agent-chat-store";

function turn(index: number, size = 20): ChatTurn {
  return {
    id: `t${index}`,
    prompt: `user ${index} ${"u".repeat(size)}`,
    runId: `r${index}`,
    events: [
      {
        type: "summary",
        seq: 1,
        runId: `r${index}`,
        ts: "2026-11-11T00:00:00Z",
        text: `answer ${index} ${"a".repeat(size)}`,
      } as AgentEvent,
    ],
  };
}

describe("bounded prior conversation", () => {
  it("keeps the most recent pairs in order and caps the wire message count", () => {
    resetAgentChat();
    const history = conversationHistory({
      ...readAgentChat(),
      turns: Array.from({ length: 60 }, (_, i) => turn(i)),
    });
    expect(history).toHaveLength(80);
    expect(history[0]?.content).toContain("user 20 ");
    expect(history.at(-1)?.content).toContain("answer 59 ");
  });

  it("bounds individual messages and total payload while keeping complete pairs", () => {
    resetAgentChat();
    const history = conversationHistory({
      ...readAgentChat(),
      turns: Array.from({ length: 10 }, (_, i) => turn(i, 25_000)),
    });
    expect(history).toHaveLength(6);
    expect(history.every((message) => message.content.length <= 10_000)).toBe(true);
    expect(
      history.reduce((total, message) => total + message.content.length, 0),
    ).toBeLessThanOrEqual(64_000);
    expect(history[0]?.content).toContain("user 7 ");
  });
});
