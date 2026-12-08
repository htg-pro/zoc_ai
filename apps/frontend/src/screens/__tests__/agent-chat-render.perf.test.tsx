import { Profiler } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/screens/agent-chat-actions", () => ({
  allowAlways: vi.fn(),
  attachReplyFiles: vi.fn(),
  decideApproval: vi.fn(),
  dismissFeedback: vi.fn(),
  interruptRun: vi.fn(),
  rateResponse: vi.fn(),
  removeReplyAttachment: vi.fn(),
  retryTurn: vi.fn(),
  sendFeedback: vi.fn(),
  sendReply: vi.fn(),
  setFeedbackNote: vi.fn(),
  setReply: vi.fn(),
  toggleFeedbackReason: vi.fn(),
  stopAgentChat: vi.fn(),
}));
vi.mock("@/screens/working-page-actions", () => ({
  removeAttachment: vi.fn(),
  attachMentioned: vi.fn(),
}));

const { AgentChat } = await import("@/screens/AgentChat");
const { appendTurnEvent, patchAgentChat, readAgentChat, resetAgentChat } =
  await import("@/screens/agent-chat-store");
const { resetWorkingPage } = await import("@/screens/working-page-store");
type Event = Parameters<typeof appendTurnEvent>[1];

let pending: Map<number, FrameRequestCallback>;
let nextFrame = 0;

function flushFrame(): void {
  const callbacks = [...pending.values()];
  pending.clear();
  act(() => callbacks.forEach((callback) => callback(performance.now())));
}

function seed(): void {
  patchAgentChat({
    status: "open",
    workspaceRoot: "/workspace",
    model: { provider: "openai", model: "gpt-4o", label: "gpt-4o", baseUrl: null },
    turns: [{ id: "t1", prompt: "Explain this file", runId: "run-1", events: [] }],
  });
}

function token(seq: number): Event {
  return {
    type: "token",
    runId: "run-1",
    seq,
    ts: "2026-11-11T00:00:00Z",
    text: " hello",
    done: false,
  } as Event;
}

beforeEach(() => {
  pending = new Map();
  nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    pending.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => pending.delete(id));
  resetAgentChat();
  resetWorkingPage();
  seed();
});

afterEach(() => {
  cleanup();
  resetAgentChat();
  resetWorkingPage();
  vi.unstubAllGlobals();
});

describe("mounted AgentChat render budgets", () => {
  it("stops scheduling frames after a completed transcript settles", () => {
    render(<AgentChat />);
    act(() => appendTurnEvent("t1", token(1)));
    flushFrame();
    act(() =>
      appendTurnEvent("t1", {
        type: "done",
        runId: "run-1",
        seq: 2,
        ts: "2026-11-11T00:00:01Z",
        ok: true,
        filesChanged: 0,
      } as Event),
    );
    flushFrame();
    expect(screen.getByTitle("The run finished.")).toBeInTheDocument();
    expect(pending.size).toBe(0);
    act(() => patchAgentChat({ reply: "a follow-up" }));
    expect(pending.size).toBe(0);
  });

  it("renders bursts with bounded commits and preserves every event", () => {
    let commits = 0;
    render(
      <Profiler
        id="chat"
        onRender={() => {
          commits += 1;
        }}
      >
        <AgentChat />
      </Profiler>,
    );
    const batches = 10;
    const eventsPerBatch = 30;
    for (let batch = 0; batch < batches; batch += 1) {
      act(() => {
        for (let offset = 0; offset < eventsPerBatch; offset += 1) {
          appendTurnEvent("t1", token(batch * eventsPerBatch + offset + 1));
        }
      });
      expect(pending.size).toBeLessThanOrEqual(1);
      flushFrame();
      expect(pending.size).toBe(0);
    }
    expect(readAgentChat().turns[0]?.events).toHaveLength(batches * eventsPerBatch);
    expect(commits).toBeLessThanOrEqual(batches * 3 + 4);
    expect(screen.getByRole("log")).toHaveTextContent("hello");
  });
});
