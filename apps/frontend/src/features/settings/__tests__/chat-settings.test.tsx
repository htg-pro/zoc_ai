/**
 * Settings → Chat visibly changes Agent Chat — 05-settings-pages.md §5.3.
 *
 * "These settings must visibly change Agent Chat (2.3) — assert that in tests." So every case here
 * renders §2.3 with a real turn in its store and measures the screen, not the settings store: a test
 * that only read the key back would pass for a page of decorative toggles, which is the exact failure
 * 05's first paragraph is about.
 *
 * The harness is `screens/__tests__/agent-chat.test.tsx`'s, for the same reasons it gives — the screen's
 * actions are mocked because they open sockets, and the store is seeded directly because §2.3 is a pure
 * render of it.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentEvent } from "@/lib/agent-stream-context";
import { readyStatus } from "@/screens/__tests__/llama-status";

const actions = {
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
};

vi.mock("@/screens/agent-chat-actions", () => actions);
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));

const { AgentChat } = await import("@/screens/AgentChat");
const { patchAgentChat, resetAgentChat } = await import("@/screens/agent-chat-store");
const { patchWorkingPage, resetWorkingPage } = await import("@/screens/working-page-store");
const {
  resetSetting,
  SEND_WITH_KEY,
  setSetting,
  SHOW_THINKING_KEY,
  SHOW_TOKEN_COUNTS_KEY,
  WRAP_CODE_KEY,
} = await import("@/lib/settings");

const KEYS = [SEND_WITH_KEY, SHOW_TOKEN_COUNTS_KEY, SHOW_THINKING_KEY, WRAP_CODE_KEY];
const TS = "2026-08-20T10:00:00.000Z";

function frame(event: Record<string, unknown>): AgentEvent {
  return { runId: "run-1", ts: TS, ...event } as unknown as AgentEvent;
}

function seed(events: readonly AgentEvent[]): void {
  act(() => {
    patchWorkingPage({ llamaStatus: readyStatus() });
    patchAgentChat({
      status: "open",
      // See `agent-chat.test.tsx`: the composer's gate refuses an empty draft, so the chord tests need one.
      reply: "and now the tail",
      workspaceRoot: "/w",
      turns: [{ id: "t1", prompt: "Rebuild the stream tail", runId: "run-1", events }],
      model: {
        provider: "llamacpp",
        model: "qwen3-coder-30b",
        label: "qwen3-coder-30b",
        baseUrl: null,
      },
    });
  });
}

/** A finished run, which is the state the composer's send hint and Enter handler are live in. */
const FINISHED: readonly AgentEvent[] = [
  frame({ type: "intent", seq: 1, text: "go", modelTier: "edge", contextWindowTokens: 8 }),
  frame({
    type: "budget",
    seq: 2,
    tokensUsed: 48_200,
    tokenLimit: 262_144,
    iterations: 1,
    recoveries: 0,
  }),
  frame({ type: "done", seq: 3, ok: true, filesChanged: 1, ts: "2026-08-20T10:02:14.000Z" }),
];

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of KEYS) resetSetting("user", key);
});

afterEach(() => {
  act(resetAgentChat);
  act(resetWorkingPage);
  for (const key of KEYS) resetSetting("user", key);
});

const dockBox = (): HTMLTextAreaElement =>
  screen.getByRole("textbox", { name: "Ask a follow-up, or start a new task" });

describe("chat.sendWith (§5.3)", () => {
  it("sends on a bare Enter by default, and names that chord in the hint", () => {
    seed(FINISHED);
    render(<AgentChat />);

    expect(screen.getByText(/^Enter starts the next turn/)).toBeInTheDocument();
    fireEvent.keyDown(dockBox(), { key: "Enter" });
    expect(actions.sendReply).toHaveBeenCalledTimes(1);
  });

  it("requires the modifier once ⌘+Enter is chosen — and the hint changes with it", () => {
    setSetting("user", SEND_WITH_KEY, "mod-enter");
    seed(FINISHED);
    render(<AgentChat />);

    expect(screen.getByText(/^Ctrl\+Enter starts the next turn/)).toBeInTheDocument();

    // A bare Enter is now a newline, so the composer must not send.
    fireEvent.keyDown(dockBox(), { key: "Enter" });
    expect(actions.sendReply).not.toHaveBeenCalled();

    fireEvent.keyDown(dockBox(), { key: "Enter", ctrlKey: true });
    expect(actions.sendReply).toHaveBeenCalledTimes(1);
  });

  it("never sends on Shift+Enter, whichever chord is configured", () => {
    seed(FINISHED);
    render(<AgentChat />);
    fireEvent.keyDown(dockBox(), { key: "Enter", shiftKey: true });
    expect(actions.sendReply).not.toHaveBeenCalled();
  });
});

describe("chat.showTokenCounts (§5.3)", () => {
  it("draws the header figure by default and removes it when the setting is off", () => {
    seed(FINISHED);
    const view = render(<AgentChat />);
    expect(screen.getByText("48.2k tok")).toBeInTheDocument();
    view.unmount();

    setSetting("user", SHOW_TOKEN_COUNTS_KEY, false);
    render(<AgentChat />);
    expect(screen.queryByText("48.2k tok")).toBeNull();
    // The elapsed reading beside it is not this setting's business and stays.
    expect(screen.getByText("2m 14s")).toBeInTheDocument();
  });
});

describe("chat.showThinking (§5.3)", () => {
  const thinking: readonly AgentEvent[] = [
    frame({ type: "intent", seq: 1, text: "go", modelTier: "edge", contextWindowTokens: 8 }),
    frame({
      type: "thinking",
      seq: 2,
      text: "The tail is written by run-streams.ts",
      gist: "Reading the stream tail",
      elapsedMs: 12_000,
    }),
  ];

  it("renders the block by default and drops it when the setting is off", () => {
    seed(thinking);
    const view = render(<AgentChat />);
    // The gist renders as "· <gist>" beside "thought for 12s", so the match is a substring.
    expect(screen.getByText(/Reading the stream tail/)).toBeInTheDocument();
    expect(screen.getByText(/thought for 12s/)).toBeInTheDocument();
    view.unmount();

    setSetting("user", SHOW_THINKING_KEY, false);
    render(<AgentChat />);
    expect(screen.queryByText(/Reading the stream tail/)).toBeNull();
    expect(screen.queryByText(/thought for 12s/)).toBeNull();
  });
});

describe("chat.wrapCode (§5.3)", () => {
  const withDiff: readonly AgentEvent[] = [
    frame({ type: "intent", seq: 1, text: "go", modelTier: "edge", contextWindowTokens: 8 }),
    // `edit-file` is the frame that produces the `edit` block, whose body is `CodeLines`.
    frame({
      type: "edit-file",
      seq: 2,
      path: "src/alpha.ts",
      diff: `+const alpha = "${"z".repeat(300)}";`,
      adds: 1,
      dels: 0,
      status: "done",
    }),
  ];

  function codeClasses(): string {
    // The card bodies collapse by default; the class under test is on the line inside whichever body
    // is open, so every `code` element on screen is searched.
    return [...document.querySelectorAll("code")].map((node) => node.className).join(" ");
  }

  it("scrolls sideways by default and wraps when the setting is on", () => {
    seed(withDiff);
    const view = render(<AgentChat />);
    for (const toggle of screen.queryAllByRole("button", { expanded: false })) {
      fireEvent.click(toggle);
    }
    expect(codeClasses()).toContain("whitespace-pre");
    expect(codeClasses()).not.toContain("whitespace-pre-wrap");
    view.unmount();

    setSetting("user", WRAP_CODE_KEY, true);
    render(<AgentChat />);
    for (const toggle of screen.queryAllByRole("button", { expanded: false })) {
      fireEvent.click(toggle);
    }
    expect(codeClasses()).toContain("whitespace-pre-wrap");
  });
});
