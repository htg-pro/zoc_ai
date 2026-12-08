import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentEvent } from "@/lib/agent-stream-context";
import { restoreConversation } from "@/features/chat/restore-conversation";
import type { FeedbackDraft } from "@/screens/agent-chat-store";
import { readyStatus } from "./llama-status";

/* Agent Chat's surface — 02-main-screens.md §2.3 and §2.6.
 *
 * The actions are mocked: what a click *does* is real code checked elsewhere, and what is left for
 * this file is whether the drawn control is wired to it at all — the failure where a card renders
 * perfectly and calls nothing. Nothing asserts geometry or contrast, because `css: false` in
 * vitest.config.ts leaves every `getComputedStyle` empty and such an assertion would pass against
 * any stylesheet at all.
 *
 * The cases that matter most here are the four inert controls. Each is drawn in the export and has
 * no producer behind it, and the thing worth pinning is that they stay honest: a model switcher that
 * silently did nothing, an always-allow button that wrote an empty allowlist entry, or a share
 * button that looked like it published something, would look finished and be a lie.
 */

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

/* jsdom has no `navigator.clipboard`, so the real `copyText` resolves `false` and the copy control
 * would never confirm. Mocked to the granted case, which is the one the confirmation is about. */
const copyText = vi.fn(async () => true);

vi.mock("@/lib/clipboard", () => ({ copyText }));

const { AgentChat } = await import("@/screens/AgentChat");
const { patchAgentChat, resetAgentChat } = await import("@/screens/agent-chat-store");
const { patchWorkingPage, resetWorkingPage } = await import("@/screens/working-page-store");
const { saveLocalModels } = await import("@/lib/local-models");

const TS = "2026-08-20T10:00:00.000Z";

function frame(event: Record<string, unknown>): AgentEvent {
  return { runId: "run-1", ts: TS, ...event } as unknown as AgentEvent;
}

/** One live turn carrying `events`, which is the shape every case starts from. */
function live(events: readonly AgentEvent[], prompt = "Rebuild the stream tail"): void {
  act(() => {
    patchWorkingPage({ llamaStatus: readyStatus() });
    patchAgentChat({
      status: "open",
      /* The composer refuses an empty draft and, in Agent mode, a run with no folder open —
       * `submission-gate.ts`, which both boxes now consult before calling an action. So a screen seeded
       * for a send assertion has to be seeded with something to send. */
      reply: "and now the tail",
      workspaceRoot: "/w",
      turns: [{ id: "t1", prompt, runId: "run-1", events }],
      model: {
        provider: "llamacpp",
        model: "qwen3-coder-30b",
        label: "qwen3-coder-30b",
        baseUrl: null,
      },
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  act(resetAgentChat);
  act(resetWorkingPage);
  saveLocalModels([]);
});

const dockBox = (): HTMLTextAreaElement =>
  screen.getByRole("textbox", { name: "Steer the agent, or add context" });

describe("AgentChat header", () => {
  it("allows cloud follow-ups when a configured local model is unloaded", () => {
    saveLocalModels([{ id: "unloaded", name: "Unloaded", path: "/models/unloaded.gguf" }]);
    live([frame({ type: "done", seq: 1, ok: true, filesChanged: 0 })]);
    patchWorkingPage({ llamaStatus: null });
    patchAgentChat({
      model: { provider: "openai", model: "gpt-4o", label: "gpt-4o", baseUrl: null },
    });
    render(<AgentChat />);
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });
  it("names the session from the prompt and says MISSING for what has no frame yet", () => {
    live([]);
    render(<AgentChat />);

    // Twice on purpose: the header's title, and the bubble the transcript opens with.
    expect(screen.getAllByText("Rebuild the stream tail")).toHaveLength(2);
    // No budget frame, and no first frame to clock from: two dashes, never two zeroes.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/^context —/)).toBeInTheDocument();
  });

  it("draws the elapsed reading and the token count once frames exist", () => {
    live([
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
    ]);
    render(<AgentChat />);

    expect(screen.getByText("2m 14s")).toBeInTheDocument();
    expect(screen.getByText("48.2k tok")).toBeInTheDocument();
    // The VRAM half comes from the shell's runtime store, which seeds from a fixture
    // until its first real sample lands — that debt is `shell/runtime.ts`'s, not this
    // screen's, so the case pins only the half §2.3 produces.
    expect(screen.getByText(/^context 48\.2k \/ 262k · /)).toBeInTheDocument();
  });

  it("leaves the model chip inert, because a run cannot change model once started", () => {
    live([]);
    render(<AgentChat />);

    const chip = screen.getByTitle(/cannot change model/);
    expect(chip).toBeDisabled();
  });

  it("stops the run, and only while there is one to stop", () => {
    live([]);
    render(<AgentChat />);

    fireEvent.click(screen.getByRole("button", { name: "Stop the run" }));
    expect(actions.interruptRun).toHaveBeenCalled();
  });

  it("retires stop for the run's end state once there is nothing left to stop", () => {
    live([frame({ type: "done", seq: 1, ok: true, filesChanged: 0 })]);
    render(<AgentChat />);

    // §2.6's finished header. Not a disabled stop button: a control that cannot act is
    // worse than the glyph it would be standing in for.
    expect(screen.queryByRole("button", { name: "Stop the run" })).not.toBeInTheDocument();
    expect(screen.getByTitle("The run finished.")).toBeInTheDocument();
  });

  it("reports a run that stopped early without claiming it finished", () => {
    live([frame({ type: "done", seq: 1, ok: false, filesChanged: 0, reason: "hit the wall" })]);
    render(<AgentChat />);

    expect(screen.getByTitle(/stopped early/)).toBeInTheDocument();
    // And the reason is in the transcript, which is why the header does not repeat it.
    expect(screen.getByText("hit the wall")).toBeInTheDocument();
  });

  it("keeps review out of reach until a review frame has arrived", () => {
    live([]);
    const first = render(<AgentChat />);
    expect(screen.getByRole("button", { name: "Review changes" })).toBeDisabled();
    first.unmount();

    const onOpenReview = vi.fn();
    live([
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
    ]);
    render(<AgentChat onOpenReview={onOpenReview} />);
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(onOpenReview).toHaveBeenCalled();
  });

  it("draws no overflow button, because §2.3 specifies no menu for one", () => {
    live([]);
    render(<AgentChat />);

    /* This used to assert the opposite — that the button existed, was disabled, and said "No menu is
     * specified for this button in §2.3." A control that can never do anything is not honesty, it is a
     * dead affordance next to two live ones, and the header's own screenshot is what made that clear.
     * The row is Stop/Status and Review changes; the third slot is gone until something specifies it. */
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
  });

  it("interrupts on Esc, which is what the dock hint promises", () => {
    live([]);
    render(<AgentChat />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(actions.interruptRun).toHaveBeenCalled();
  });

  it("leaves Esc alone once the run has finished", () => {
    live([frame({ type: "done", seq: 1, ok: true, filesChanged: 0 })]);
    render(<AgentChat />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(actions.interruptRun).not.toHaveBeenCalled();
  });
});

describe("AgentChat transcript", () => {
  it("opens with the user's own words, which no frame carries", () => {
    live([frame({ type: "summary", seq: 1, text: "Rebuilt the tail." })]);
    render(<AgentChat />);

    expect(screen.getByText("Rebuilt the tail.")).toBeInTheDocument();
    expect(screen.getAllByText("Rebuild the stream tail")).toHaveLength(2);
    // The header chip and the assistant meta line, which name the same model.
    expect(screen.getAllByText("qwen3-coder-30b")).toHaveLength(2);
  });

  it("draws the plan as a checklist with its own progress", () => {
    live([
      frame({
        type: "plan",
        seq: 1,
        items: [
          { id: "p1", label: "Read the tail", status: "done" },
          { id: "p2", label: "Fix the clip", status: "active" },
          { id: "p3", label: "Run the checks", status: "pending" },
        ],
      }),
    ]);
    render(<AgentChat />);

    expect(screen.getByText("1 of 3 done")).toBeInTheDocument();
    expect(screen.getByText("Fix the clip")).toBeInTheDocument();
    // Collapsible, and open by default — the export draws it expanded.
    fireEvent.click(screen.getByRole("button", { expanded: true }));
    expect(screen.queryByText("Fix the clip")).not.toBeInTheDocument();
  });

  it("reports a read's file count and says why there is no line count", () => {
    live([frame({ type: "read-files", seq: 1, files: [{ path: "a.ts" }] })]);
    render(<AgentChat />);

    expect(screen.getByTitle(/never a line count/)).toHaveTextContent("—");
    // Nothing to expand, so the head is not a control a keyboard user stops on.
    expect(screen.queryByRole("button", { name: /Read/ })).not.toBeInTheDocument();
  });

  it("draws an edit's diff and its counts", () => {
    live([
      frame({
        type: "edit-file",
        seq: 1,
        path: "src/tail.ts",
        diff: "@@ -1 +1 @@\n-const clip = 4000;\n+const clip = 8000;",
        adds: 8,
        dels: 3,
        status: "done",
      }),
    ]);
    render(<AgentChat />);

    expect(screen.getByText("+8 −3")).toBeInTheDocument();
    expect(screen.getByText("+const clip = 8000;")).toBeInTheDocument();
    expect(screen.getByText("-const clip = 4000;")).toBeInTheDocument();
  });

  it("gives a check run its duration and a plain command the reason it has none", () => {
    live([
      frame({ type: "command", seq: 1, command: "pnpm build", status: "pass" }),
      frame({
        type: "test-results",
        seq: 2,
        status: "fail",
        command: "pnpm test",
        source: "vitest",
        passed: 40,
        failed: 1,
        exitCode: 1,
        outputTail: "1 failed, 40 passed",
        durationMs: 3400,
        timedOut: false,
      }),
    ]);
    render(<AgentChat />);

    expect(screen.getByTitle(/plain command does not/)).toHaveTextContent("—");
    expect(screen.getByText("3.4s")).toBeInTheDocument();
    expect(screen.getByText("1 failed, 40 passed")).toBeInTheDocument();
    expect(screen.getByLabelText("Failed")).toBeInTheDocument();
  });

  it("explains a refusal instead of leaving a command that never ran unaccounted for", () => {
    live([
      frame({
        type: "permission",
        seq: 1,
        kind: "terminal",
        name: "rm -rf /",
        effect: "deny",
        reason: "outside the workspace",
      }),
    ]);
    render(<AgentChat />);

    expect(screen.getByText("rm -rf / denied — outside the workspace")).toBeInTheDocument();
  });
});

describe("AgentChat approval gate", () => {
  const asking = [
    frame({ type: "approval", seq: 1, prompt: "Approve writing undeclared path: a.ts" }),
  ];

  /* The question is drawn twice on purpose — R11.8: the card in the transcript, and the dock above the
     composer where scrolling cannot hide the thing the run is blocked on. So these address the card
     inside the transcript log rather than by page-wide text. */
  const card = () => within(screen.getByRole("log", { name: "Agent transcript" }));

  it("draws the frame's sentence, not a command it does not carry", () => {
    live(asking);
    render(<AgentChat />);

    expect(card().getByText("Approval required")).toBeInTheDocument();
    expect(card().getByText("Approve writing undeclared path: a.ts")).toBeInTheDocument();
    // The run's own policy, not the current store's: `postAgentRun` froze it at start.
    expect(card().getByText("ask · worktree only")).toBeInTheDocument();
  });

  it("renders canonical action identity in dock and transcript without creating an allowlist grant", () => {
    live([]);
    const prompt =
      'Allow workspace_run_tests?\nExecutable: "/usr/bin/python"\nWorking directory: "." (relative paths use the run workspace root)\nArguments (JSON array): ["-I","-B","/protected/verifier.py","--workspace","."]\nInput identity: sha256:verified-input';
    patchAgentChat({
      turns: [
        {
          id: "t1",
          prompt: "Verify the proposed changes",
          runId: "run-1",
          events: [],
          message: {
            id: "message-1",
            role: "assistant",
            parts: [
              {
                type: "data-zoc-permission",
                data: {
                  type: "permission-request",
                  seq: 1,
                  runId: "run-1",
                  messageId: "message-1",
                  ts: TS,
                  agentName: null,
                  requestId: "canonical-approval",
                  toolCallId: "canonical-approval",
                  toolName: "workspace_run_tests",
                  kind: "execute",
                  prompt,
                  paths: [],
                  reason: "main-workspace",
                  offeredScopes: ["call", "run"],
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  decision: null,
                  decidedScope: null,
                },
              },
            ],
          },
        },
      ],
    });
    render(<AgentChat />);
    expect(
      card().getByText((_text, element) => element?.textContent === prompt),
    ).toBeInTheDocument();
    const dock = within(screen.getByRole("group", { name: "Approval required" }));
    expect(
      dock.getByTitle((_title, element) => element?.getAttribute("title") === prompt),
    ).toHaveTextContent("/protected/verifier.py");
    expect(screen.getByRole("button", { name: "Always allow" })).toBeDisabled();
    fireEvent.click(dock.getByRole("button", { name: "Allow once" }));
    expect(actions.decideApproval).toHaveBeenCalledWith("canonical-approval", "approve");
    expect(actions.allowAlways).not.toHaveBeenCalled();
  });

  it("answers the gate", () => {
    live(asking);
    render(<AgentChat />);

    fireEvent.click(card().getByRole("button", { name: "Allow once" }));
    expect(actions.decideApproval).toHaveBeenCalledWith("t1:1", "approve");

    fireEvent.click(card().getByRole("button", { name: "Deny" }));
    expect(actions.decideApproval).toHaveBeenCalledWith("t1:1", "reject");
  });

  it("renders hook and child outcomes and distinguishes an unsettled recovered activity", () => {
    live([]);
    const identity = { runId: "run-1", messageId: "message-1", ts: TS };
    const { turns, invalidRecords } = restoreConversation([
      {
        metadata: { runId: identity.runId },
        id: "message-1",
        role: "assistant",
        parts: [
          {
            type: "data-zoc-activity",
            id: "hook_1",
            data: {
              ...identity,
              type: "run-activity",
              activityId: "hook_1",
              seq: 1,
              progress: {
                kind: "hook",
                command: "lint",
                toolName: "workspace_read",
                event: "PreToolUse",
                state: "blocked",
                exitCode: 42,
                timedOut: false,
              },
            },
          },
          {
            type: "data-zoc-activity",
            id: "child_1",
            data: {
              ...identity,
              type: "run-activity",
              activityId: "child_1",
              seq: 2,
              progress: {
                kind: "subagent",
                label: "Parser",
                childRunId: "child_1",
                state: "running",
              },
            },
          },
          {
            type: "data-zoc-run",
            data: { ...identity, type: "run-lifecycle", seq: 3, state: "interrupted" },
          },
        ],
      },
    ]);
    expect(invalidRecords).toBe(0);
    patchAgentChat({ turns });
    render(<AgentChat />);
    const hook = card().getByText("Hook · lint · blocked");
    expect(hook).toBeInTheDocument();
    expect(hook.parentElement).toHaveTextContent("PreToolUse · workspace_read · exit 42");
    const child = card().getByText("Subagent · Parser · outcome unavailable");
    expect(child.parentElement).toHaveTextContent("child_1");
  });

  it("restores expired canonical approval as an inert receipt despite an earlier local answer", () => {
    live([]);
    patchAgentChat({
      decisions: { "expired-approval": "approve" },
      turns: [
        {
          id: "t1",
          prompt: "Run the command",
          runId: "run-1",
          events: [],
          message: {
            id: "message-1",
            role: "assistant",
            parts: [
              {
                type: "data-zoc-permission",
                data: {
                  type: "permission-request",
                  seq: 1,
                  runId: "run-1",
                  messageId: "message-1",
                  ts: TS,
                  requestId: "expired-approval",
                  toolCallId: "command",
                  toolName: "workspace_run_command",
                  kind: "execute",
                  prompt: "Run the exact command",
                  paths: [],
                  reason: "main-workspace",
                  offeredScopes: ["call"],
                  expiresAt: TS,
                  decision: "timeout",
                },
              },
            ],
          },
        },
      ],
    });
    render(<AgentChat />);
    expect(card().getByText("Approval expired")).toBeInTheDocument();
    expect(card().getByText("Expired")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Approval required" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
    expect(actions.decideApproval).not.toHaveBeenCalled();
  });

  it("repeats the gate in the dock, outside the transcript's scroll container", () => {
    live(asking);
    render(<AgentChat />);

    /* Inline in the transcript, a pending approval scrolls out of view — and it is what pauses the run.
       The dock answers from a fixed position and its Review control moves focus to the card. */
    const dock = within(screen.getByRole("group", { name: "Approval required" }));
    fireEvent.click(dock.getByRole("button", { name: "Allow once" }));
    expect(actions.decideApproval).toHaveBeenCalledWith("t1:1", "approve");

    fireEvent.click(dock.getByRole("button", { name: "Review" }));
    expect(document.activeElement).toHaveAttribute("data-zoc-permission-row");
  });

  it("keeps always-allow inert while the frame names a reason rather than a command", () => {
    live(asking);
    render(<AgentChat />);

    const always = screen.getByRole("button", { name: "Always allow" });
    expect(always).toBeDisabled();
    expect(always).toHaveAttribute("title", expect.stringContaining("nothing to add to the"));
  });

  it("lights always-allow up, with the prefix, the moment an emitter fills `operation`", () => {
    live([
      frame({
        type: "approval",
        seq: 1,
        prompt: "Approve this command",
        operation: "git commit -m x",
      }),
    ]);
    render(<AgentChat />);

    fireEvent.click(screen.getByRole("button", { name: "Always allow git commit" }));
    expect(actions.allowAlways).toHaveBeenCalledWith("t1:1", "git commit");
  });

  it("retires the buttons once we have answered, since the bus never will", () => {
    live(asking);
    act(() => {
      patchAgentChat({ decisions: { "t1:1": "approve" } });
    });
    render(<AgentChat />);

    expect(screen.getByText("Allowed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
  });
});

describe("AgentChat dock", () => {
  it("drafts the reply through the store", () => {
    live([]);
    render(<AgentChat />);

    fireEvent.change(dockBox(), { target: { value: "now the tests" } });
    expect(actions.setReply).toHaveBeenCalledWith("now the tests");
  });

  it("sends on Enter and on the button, and not on Shift+Enter", () => {
    live([]);
    render(<AgentChat />);

    fireEvent.keyDown(dockBox(), { key: "Enter", shiftKey: true });
    expect(actions.sendReply).not.toHaveBeenCalled();

    fireEvent.keyDown(dockBox(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(actions.sendReply).toHaveBeenCalledTimes(2);
  });

  it("attaches to this screen's reply, not the composer's draft", () => {
    live([]);
    render(<AgentChat />);

    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    expect(actions.attachReplyFiles).toHaveBeenCalled();
  });

  it("removes attached files through the reply draft action", () => {
    live([]);
    patchWorkingPage({ attachments: [{ token: "file.ts", path: "/w/file.ts", name: "file.ts" }] });
    render(<AgentChat />);
    fireEvent.click(screen.getByRole("button", { name: "Remove file.ts" }));
    expect(actions.removeReplyAttachment).toHaveBeenCalledWith("file.ts");
  });

  it("puts our own failure in words, separately from a failed run", () => {
    live([]);
    act(() => {
      patchAgentChat({ error: "The run is still going. Interrupt it first." });
    });
    render(<AgentChat />);

    expect(screen.getByRole("alert")).toHaveTextContent("The run is still going.");
  });

  it("draws the hints the export drew", () => {
    live([]);
    render(<AgentChat />);

    expect(screen.getByText("Enter sends into the run · Esc interrupts it")).toBeInTheDocument();
    expect(screen.getByText("Agent")).toBeInTheDocument();
  });

  it("asks for the next turn instead of a steer once the run has ended", () => {
    live([frame({ type: "done", seq: 1, ok: true, filesChanged: 0 })]);
    render(<AgentChat />);

    // §2.6's finished dock. The live copy promises steering, which there is no endpoint for
    // once the run is over — and Enter means something different, so the hint changes with it.
    expect(
      screen.getByRole("textbox", { name: "Ask a follow-up, or start a new task" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Enter starts the next turn · Shift+Enter for a new line"),
    ).toBeInTheDocument();
  });
});

describe("AgentChat response feedback", () => {
  const ANSWER = "Raised the clip to 8000.";
  const DONE = frame({ type: "done", seq: 9, ok: true, filesChanged: 1 });

  /** One finished turn carrying one answer — the state every case below starts from. */
  function answered(text = ANSWER): void {
    live([frame({ type: "summary", seq: 1, text }), DONE]);
  }

  /** An open draft on `t1`. Through the store, because the thumb press itself is mocked. */
  function draft(patch: Partial<FeedbackDraft> = {}): void {
    act(() => {
      patchAgentChat({
        feedback: {
          t1: {
            verdict: "down",
            reasons: [],
            note: "",
            sending: false,
            savedPath: null,
            error: null,
            ...patch,
          },
        },
      });
    });
  }

  it("withholds the row until the run has ended", () => {
    live([frame({ type: "summary", seq: 1, text: ANSWER })]);
    render(<AgentChat />);

    // A verdict filed on an answer still arriving would be about half of it.
    expect(screen.queryByRole("button", { name: "Good response" })).not.toBeInTheDocument();
  });

  it("draws the row with the receipt the rating is filed under", () => {
    live([
      frame({
        type: "budget",
        seq: 1,
        tokensUsed: 1284,
        tokenLimit: 262_144,
        iterations: 1,
        recoveries: 0,
      }),
      frame({ type: "summary", seq: 2, text: ANSWER }),
      frame({ type: "done", seq: 3, ok: true, filesChanged: 1, ts: "2026-08-20T10:00:34.200Z" }),
    ]);
    render(<AgentChat />);

    // `toLocaleString` rather than "1,284": the separator is the runner's locale, not ours.
    expect(
      screen.getByText(`${(1284).toLocaleString()} tokens · 34.2s · run #run-1`),
    ).toBeInTheDocument();
  });

  it("drops the halves of the receipt whose producers never spoke", () => {
    answered();
    render(<AgentChat />);

    // No budget frame, and a `done` stamped at the first frame's second: the run reference
    // is all that is left, and it reads as a sentence rather than "— · — · run #run-1".
    expect(screen.getByText("0ms · run #run-1")).toBeInTheDocument();
  });

  it("rates the response, and reads back which way", () => {
    answered();
    render(<AgentChat />);

    const good = screen.getByRole("button", { name: "Good response" });
    expect(good).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(good);
    expect(actions.rateResponse).toHaveBeenCalledWith("t1", "up");

    fireEvent.click(screen.getByRole("button", { name: "Bad response" }));
    expect(actions.rateResponse).toHaveBeenCalledWith("t1", "down");
  });

  it("presses the thumb the open draft names", () => {
    answered();
    draft({ verdict: "up" });
    render(<AgentChat />);

    expect(screen.getByRole("button", { name: "Good response" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Bad response" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("says why a stored rating cannot be pressed again", () => {
    answered();
    draft({ verdict: "up", savedPath: "/home/u/.zoc-studio/feedback.jsonl" });
    render(<AgentChat />);

    expect(screen.getByRole("button", { name: "Good response" })).toHaveAttribute(
      "title",
      expect.stringContaining("already rated"),
    );
  });

  it("copies the response rather than the transcript around it", async () => {
    answered();
    render(<AgentChat />);

    fireEvent.click(screen.getByRole("button", { name: "Copy response" }));
    // Not the prompt, not the tool cards, not the receipt: the answer, as the model wrote it.
    expect(copyText).toHaveBeenCalledWith(ANSWER);
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("refuses to copy a turn that never said anything", () => {
    live([DONE]);
    render(<AgentChat />);

    const copy = screen.getByRole("button", { name: "Copy response" });
    expect(copy).toBeDisabled();
    expect(copy).toHaveAttribute("title", "This turn produced no text to copy.");
  });

  it("asks again through the turn it is under", () => {
    answered();
    render(<AgentChat />);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(actions.retryTurn).toHaveBeenCalledWith("t1");
  });

  it("offers the read-only share link, and says on the control that a port opens", () => {
    answered();
    render(<AgentChat />);

    const share = screen.getByRole("button", { name: "Share response" });
    expect(share).toBeEnabled();
    // The share serves this run on the LAN, so the control has to say so before it is pressed.
    expect(share).toHaveAttribute("title", expect.stringContaining("LAN share"));
  });

  it("gives each finished response its own row, bound to its own turn", () => {
    act(() => {
      patchAgentChat({
        status: "open",
        turns: [
          { id: "t1", prompt: "First", runId: "run-1", events: [DONE] },
          { id: "t2", prompt: "Second", runId: "run-2", events: [DONE] },
        ],
      });
    });
    render(<AgentChat />);

    const thumbs = screen.getAllByRole("button", { name: "Bad response" });
    expect(thumbs).toHaveLength(2);
    fireEvent.click(thumbs[1] as HTMLElement);
    // The row is per response, so the second one must not rate the first.
    expect(actions.rateResponse).toHaveBeenCalledWith("t2", "down");
  });

  it("asks a different question of a thumbs-up than of a thumbs-down", () => {
    answered();
    draft({ verdict: "down" });
    const first = render(<AgentChat />);
    expect(screen.getByText("What was wrong with it?")).toBeInTheDocument();
    first.unmount();

    draft({ verdict: "up" });
    render(<AgentChat />);
    expect(screen.getByText("What worked about this answer?")).toBeInTheDocument();
  });

  it("drafts the reasons and the note without storing either", () => {
    answered();
    draft();
    render(<AgentChat />);

    fireEvent.click(screen.getByRole("button", { name: "Too verbose" }));
    expect(actions.toggleFeedbackReason).toHaveBeenCalledWith("t1", "Too verbose");

    fireEvent.change(screen.getByRole("textbox", { name: "Anything else about this response" }), {
      target: { value: "the clip is fine" },
    });
    expect(actions.setFeedbackNote).toHaveBeenCalledWith("t1", "the clip is fine");
  });

  it("selects the chip the draft already carries", () => {
    answered();
    draft({ reasons: ["Wrong fix"] });
    render(<AgentChat />);

    expect(screen.getByRole("button", { name: "Wrong fix" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Style nit" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("stores the rating with its details, or on its own, or not at all", () => {
    answered();
    draft();
    render(<AgentChat />);

    fireEvent.click(screen.getByRole("button", { name: "Send feedback" }));
    expect(actions.sendFeedback).toHaveBeenCalledWith("t1");

    // Skip is not a cancel: the thumb was a real judgement, so the verdict still lands.
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(actions.sendFeedback).toHaveBeenCalledWith("t1", false);

    fireEvent.click(screen.getByRole("button", { name: "Discard this rating" }));
    expect(actions.dismissFeedback).toHaveBeenCalledWith("t1");
  });

  it("names the file it writes to, and says the network is not involved", () => {
    answered();
    draft();
    render(<AgentChat />);

    expect(
      screen.getByText(
        "Nothing leaves this machine — it is written to ~/.zoc-studio/feedback.jsonl",
      ),
    ).toBeInTheDocument();
  });

  it("keeps the composer open on a write that did not happen", () => {
    answered();
    draft({ error: "Could not store the rating." });
    render(<AgentChat />);

    expect(screen.getByRole("alert")).toHaveTextContent("Could not store the rating.");
    // The one outcome a confirmation must never be able to lie about, so Send stays live.
    expect(screen.getByRole("button", { name: "Send feedback" })).toBeEnabled();
  });

  it("holds both ways out while the write is in flight", () => {
    answered();
    draft({ sending: true });
    render(<AgentChat />);

    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Skip" })).toBeDisabled();
  });

  it("collapses to a receipt naming the path it was written to", () => {
    const path = "/home/u/.zoc-studio/feedback.jsonl";
    answered();
    draft({ savedPath: path });
    render(<AgentChat />);

    expect(screen.getByText("Thanks — saved with run #run-1")).toBeInTheDocument();
    expect(screen.getByText(path)).toHaveAttribute("title", path);
    expect(screen.queryByRole("button", { name: "Send feedback" })).not.toBeInTheDocument();
  });

  it("renders the answer as markdown, not as the source the model sent", () => {
    answered("Raised the clip in **MAX_TAIL**.");
    render(<AgentChat />);

    expect(screen.getByText("MAX_TAIL").tagName).toBe("STRONG");
    expect(screen.queryByText(/\*\*/)).not.toBeInTheDocument();
  });
});
