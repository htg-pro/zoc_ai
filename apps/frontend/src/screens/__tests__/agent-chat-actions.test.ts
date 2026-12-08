import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentEvent } from "@/lib/agent-stream-context";

/* What Agent Chat actually sends — 02-main-screens.md §2.3, §2.6.
 *
 * The screen's test proves a button is wired; only this one proves the wire goes somewhere real. Six
 * things here are invisible from the surface and wrong in a way no render would show:
 *
 * - **The optimistic decision.** The run is blocked on the answer, so it is written before the POST.
 *   If a failure did not take it back, a gate that never reached the Gateway would look answered and
 *   the run would sit blocked behind a card with no buttons left.
 * - **"Always allow" is two writes.** `postAgentRun` froze this run's `permission` at start, so the
 *   allowlist entry cannot unblock the gate on screen — only the decision can. Doing one is a hang.
 * - **A reply during a run is an interjection, and a queue when it is refused.** `POST
 *   /v1/agent/interject` hands the words to the running loop; a Gateway that will not take them
 *   answers `accepted: false`, and the words then have to survive on `queued` rather than vanish.
 * - **Which store an attachment lands in.** The chips belong to the composer state, because that is
 *   where `runRequestFor` reads `contextFiles`; the `@token` belongs to the text being sent. Swapped,
 *   the picker sends nothing — `expand_prompt_file_mentions` keys the files by the visible token.
 * - **The rating reaches the command, and only the command.** §2.6 prints "Nothing leaves this
 *   machine" under the composer, so the one thing worth pinning is that the write is
 *   `agent_feedback_append` with the record §2.6 specifies — and that a refused write leaves the
 *   composer open rather than collapsing to a confirmation that would be a lie.
 * - **A retry is an append.** `retryTurn` opens a *new* turn through `sendReply`, so the answer being
 *   rated stays on screen. Replacing it would delete the thing the rating is about.
 */

const subscribeRunMessages = vi.fn();
const stop = vi.fn();


const postAgentCancel = vi.fn();
const postAgentDecision = vi.fn();
const postAgentRun = vi.fn();
const postAgentInterject = vi.fn();
const getAgentDiary = vi.fn();
vi.mock("@/lib/gateway-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/gateway-client")>()),
  getAgentDiary,
}));

vi.mock("@/lib/canonical-run-client", () => ({
  recoverRuntimeRun: vi.fn(async () => null),
  subscribeRunMessages, postAgentCancel, postAgentDecision, postAgentRun, postAgentInterject,
}));

const pickWorkspaceFiles = vi.fn();
const agentFeedbackAppend = vi.fn();
vi.mock("@/lib/tauri-bridge", () => ({ pickWorkspaceFiles, agentFeedbackAppend }));

const { GatewayRequestError } = await import("@/lib/gateway-client");
const actions = await import("@/screens/agent-chat-actions");
const store = await import("@/screens/agent-chat-store");
const page = await import("@/screens/working-page-store");
const trust = await import("@/lib/trust");

/** A hosted model, so `runRequestFor` needs no supervisor status to resolve a base URL. */
const MODEL = {
  provider: "openai",
  model: "gpt-5-codex",
  label: "GPT-5 Codex",
  baseUrl: null,
};

// Preserve compact legacy fixtures while feeding only complete SDK messages to the mounted actions.
const fixtureReaders = new WeakMap<object, { onEvent(event: AgentEvent): void; onSteering(text: string): void; onStatus(status: string): void }>();
function handlers() {
  const callbacks = subscribeRunMessages.mock.calls.at(-1)?.[1];
  let fixture = fixtureReaders.get(callbacks);
  if (fixture) return fixture;
  const message: import("@/features/chat/wire/ui-message").ZocUIMessage = { id: "assistant", role: "assistant", parts: [] };
  fixture = {
    onStatus: callbacks.onStatus,
    onSteering(text) {
      message.parts.push({ type: "data-zoc-steering", data: { type: "steering", steeringId: "steering-1", runId: "run-1", messageId: message.id, ts: "2026-08-20T10:00:00.000Z", seq: 1, text, status: "applied" } });
      callbacks.onMessage({ ...message, parts: [...message.parts] });
    },
    onEvent(event) {
      if (event.type === "summary" || event.type === "token") message.parts.push({ type: "text", text: event.text });
      if (event.type === "thinking") message.parts.push({ type: "reasoning", text: event.text });
      if (event.type === "done") message.parts.push({ type: "data-zoc-run", data: { type: "run-lifecycle", runId: event.runId, messageId: message.id, ts: event.ts, seq: event.seq, state: event.ok ? "completed" : "failed" } });
      callbacks.onMessage({ ...message, parts: [...message.parts] });
    },
  };
  fixtureReaders.set(callbacks, fixture);
  return fixture;
}

function frame(event: Record<string, unknown>): AgentEvent {
  return { runId: "run-1", ts: "2026-08-20T10:00:00.000Z", ...event } as unknown as AgentEvent;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** The Vitest environment's `localStorage` is a bare object — see the trust store's note. */
function stubStorage(): void {
  const cells = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => {
      cells.set(key, value);
    },
    removeItem: (key: string) => {
      cells.delete(key);
    },
  });
}

beforeEach(() => {
  // Before `clearAllMocks`, or the previous case's socket closing here would be counted
  // as this case's first `stop()`.
  actions.stopAgentChat();
  vi.clearAllMocks();
  stubStorage();
  store.resetAgentChat();
  page.resetWorkingPage();
  subscribeRunMessages.mockReturnValue({ stop });
  postAgentCancel.mockResolvedValue(undefined);
  postAgentDecision.mockResolvedValue(undefined);
  postAgentRun.mockResolvedValue({ runId: "run-2" });
  getAgentDiary.mockResolvedValue([]);
  pickWorkspaceFiles.mockResolvedValue([]);
  agentFeedbackAppend.mockResolvedValue("/home/dev/.zoc-studio/feedback.jsonl");
});

describe("enterAgentChat", () => {
  it("carries a newer draft typed during admission into the accepted session's reply", () => {
    page.patchWorkingPage({ workspaceRoot: "/w", startedRunId: "run-2", startedSessionId: "session-2", prompt: "newer thought", model: MODEL });
    actions.enterAgentChat("run-2", "submitted prompt");
    expect(store.readAgentChat()).toMatchObject({ sessionId: "session-2", reply: "newer thought" });
    expect(store.readAgentChat().turns[0]?.prompt).toBe("submitted prompt");
  });
  it("copies the settings this run was started with, and pipes its frames into the turn", () => {
    page.patchWorkingPage({
      model: MODEL,
      mode: "plan",
      approvals: "sandboxed",
      isolate: false,
      workspaceRoot: "/home/dev/archivezip",
    });

    actions.enterAgentChat("run-1", "fix the tail");
    const opened = store.readAgentChat();
    expect(opened).toMatchObject({ model: MODEL, mode: "plan", approvals: "sandboxed" });
    expect(opened.turns).toMatchObject([{ prompt: "fix the tail", runId: "run-1", events: [] }]);
    expect(subscribeRunMessages).toHaveBeenCalledWith("run-1", expect.anything());

    handlers().onEvent(frame({ type: "summary", seq: 1, text: "done" }));
    handlers().onStatus("open");
    const data = store.readAgentChat();
    expect(data.turns[0]?.message?.parts).toMatchObject([{ type: "text", text: "done" }]);
    expect(data.status).toBe("open");
  });

  it("drops the previous run's socket, so one connection cannot double a transcript", () => {
    actions.enterAgentChat("run-1", "first");
    actions.enterAgentChat("run-2", "second");

    expect(stop).toHaveBeenCalledTimes(1);
    // The second entry reset the store, so the first run's turn is gone with its socket.
    expect(store.readAgentChat().turns).toHaveLength(1);
  });
});

describe("interruptRun", () => {
  it("cancels the newest turn's run and clears the flag", async () => {
    actions.enterAgentChat("run-1", "fix the tail");
    await actions.interruptRun();

    expect(postAgentCancel).toHaveBeenCalledWith("run-1");
    expect(store.readAgentChat()).toMatchObject({ cancelling: false, error: null });
  });

  it("does nothing at all when there is no run to stop", async () => {
    await actions.interruptRun();
    expect(postAgentCancel).not.toHaveBeenCalled();
  });

  it("leaves the Gateway's own sentence behind on a failure", async () => {
    postAgentCancel.mockRejectedValue(
      new GatewayRequestError("Run already finished.", { code: "RUN_FINISHED", status: 409 }),
    );
    actions.enterAgentChat("run-1", "fix the tail");
    await actions.interruptRun();

    expect(store.readAgentChat().error).toBe("Run already finished.");
  });

  it("says the service is unreachable rather than showing a fetch error", async () => {
    postAgentCancel.mockRejectedValue(new TypeError("Failed to fetch"));
    actions.enterAgentChat("run-1", "fix the tail");
    await actions.interruptRun();

    expect(store.readAgentChat().error).toMatch(/Can't reach the agent service/);
  });
});

describe("decideApproval", () => {
  it("records the answer before the POST, since the run is blocked on it", async () => {
    let release = (): void => {};
    postAgentDecision.mockReturnValue(
      new Promise<void>((resolve) => {
        release = () => {
          resolve();
        };
      }),
    );
    actions.enterAgentChat("run-1", "fix the tail");

    const pending = actions.decideApproval("t1:1", "approve");
    // Mid-flight: the card is already answered, and says which one is in flight.
    expect(store.readAgentChat()).toMatchObject({
      deciding: "t1:1",
      decisions: { "t1:1": "approve" },
    });

    release();
    await pending;
    expect(postAgentDecision).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1", decision: "approve", requestId: expect.any(String) }));
    expect(store.readAgentChat().deciding).toBeNull();
  });

  it("takes the answer back when it never landed, so the gate can be answered again", async () => {
    postAgentDecision.mockRejectedValue(new TypeError("Failed to fetch"));
    actions.enterAgentChat("run-1", "fix the tail");
    await actions.decideApproval("t1:1", "reject");

    const data = store.readAgentChat();
    expect(data.decisions).toEqual({});
    expect(data.error).toMatch(/Can't reach the agent service/);
  });

  it("keeps the answers to other gates when one fails", async () => {
    actions.enterAgentChat("run-1", "fix the tail");
    await actions.decideApproval("t1:1", "approve");
    postAgentDecision.mockRejectedValue(new TypeError("Failed to fetch"));
    await actions.decideApproval("t1:4", "reject");

    expect(store.readAgentChat().decisions).toEqual({ "t1:1": "approve" });
  });
});

describe("allowAlways", () => {
  it("records the prefix and answers the gate, because the run's policy is frozen", async () => {
    actions.enterAgentChat("run-1", "fix the tail");
    await actions.allowAlways("t1:1", "git commit -m 'wip'");

    expect(trust.getTrustConfig().commandAllowlist).toContain("git commit");
    // The entry alone would leave this run blocked: `postAgentRun` snapshotted `permission`.
    expect(postAgentDecision).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1", decision: "approve", requestId: expect.any(String) }));
  });

  it("still answers the gate when there is no prefix to record", async () => {
    actions.enterAgentChat("run-1", "fix the tail");
    await actions.allowAlways("t1:1", "   ");

    expect(postAgentDecision).toHaveBeenCalledTimes(1);
  });
});

describe("sendReply", () => {
  function armed(): void {
    page.patchWorkingPage({ model: MODEL, workspaceRoot: "/home/dev/archivezip" });
    actions.enterAgentChat("run-1", "fix the tail");
  }

  it("restores a failed follow-up and queue so it can be retried", async () => {
    armed();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true }));
    store.patchAgentChat({ reply: "then the docs", queued: ["first the tests"] });
    postAgentRun.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await actions.sendReply();
    expect(store.readAgentChat()).toMatchObject({
      reply: "then the docs",
      queued: ["first the tests"],
      sending: false,
    });
    expect(store.isLive(store.readAgentChat())).toBe(false);
    await actions.sendReply();
    expect(postAgentRun).toHaveBeenCalledTimes(2);
    expect(postAgentRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: "first the tests\n\nthen the docs" }),
    );
  });

  it("keeps a newer draft typed while steering is in flight", async () => {
    armed();
    const pending = deferred<boolean>();
    postAgentInterject.mockReturnValueOnce(pending.promise);
    actions.setReply("use TypeScript");
    const request = actions.sendReply();
    actions.setReply("then add tests");
    pending.resolve(true);
    await request;
    expect(store.readAgentChat().reply).toBe("then add tests");
    expect(store.readAgentChat().turns[0]?.interjections).toBeUndefined(); // The sequenced runtime receipt owns steering.
  });

  it("keeps a newer draft and queues a failed submission for retry", async () => {
    armed();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true }));
    const pending = deferred<{ runId: string }>();
    postAgentRun.mockReturnValueOnce(pending.promise);
    actions.setReply("run the tests");
    const request = actions.sendReply();
    actions.setReply("then the docs");
    pending.reject(new TypeError("Failed to fetch"));
    await request;
    expect(store.readAgentChat()).toMatchObject({
      reply: "then the docs",
      queued: ["run the tests"],
    });
  });

  it("does not attach a delayed submission to another conversation", async () => {
    armed();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true }));
    const pending = deferred<{ runId: string; sessionId: string }>();
    postAgentRun.mockReturnValueOnce(pending.promise);
    actions.setReply("run the tests");
    const request = actions.sendReply();
    actions.enterAgentChat("another-run", "another conversation");
    pending.resolve({ runId: "late-run", sessionId: "late-session" });
    await expect(request).resolves.toBeNull();
    expect(store.readAgentChat()).toMatchObject({
      sessionId: null,
      turns: [{ prompt: "another conversation", runId: "another-run" }],
    });
    expect(subscribeRunMessages).toHaveBeenLastCalledWith("another-run", expect.anything());
  });

  it("ignores callbacks from a previous stream after attaching the follow-up", async () => {
    armed();
    const previous = handlers();
    previous.onEvent(frame({ type: "done", seq: 1, ok: true }));
    actions.setReply("run the tests");
    await actions.sendReply();
    handlers().onStatus("open");
    previous.onStatus("closed");
    previous.onEvent(frame({ type: "token", seq: 2, text: "late" }));
    expect(store.readAgentChat().status).toBe("open");
    expect(store.readAgentChat().turns[0]?.message?.parts).toHaveLength(1);
  });

  it("keeps the session and earlier structured answer on a follow-up", async () => {
    page.patchWorkingPage({
      model: MODEL,
      workspaceRoot: "/home/dev/archivezip",
      startedRunId: "run-1",
      startedSessionId: "session-1",
    });
    actions.enterAgentChat("run-1", "Remember the name Mira");
    handlers().onEvent(frame({ type: "thinking", seq: 1, text: "private reasoning" }));
    handlers().onEvent(frame({ type: "summary", seq: 2, text: "I will remember Mira." }));
    handlers().onEvent(frame({ type: "done", seq: 3, ok: true }));
    actions.setReply("What is the name?");

    await actions.sendReply();

    expect(postAgentRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        input: "What is the name?",
        history: [
          { role: "user", content: "Remember the name Mira" },
          { role: "assistant", content: "I will remember Mira." },
        ],
      }),
    );
    expect(store.readAgentChat().sessionId).toBe("session-1");
  });

  it("does not bind an unrelated reopened run to the last created session", () => {
    page.patchWorkingPage({ startedRunId: "old-run", startedSessionId: "old-session" });
    actions.enterAgentChat("other-run", "other question");
    expect(store.readAgentChat().sessionId).toBeNull();
  });

  it("excludes failed submissions and the current prompt from fallback history", async () => {
    armed();
    handlers().onEvent(frame({ type: "token", seq: 1, text: "Fixed the tail." }));
    handlers().onEvent(frame({ type: "done", seq: 2, ok: true }));
    postAgentRun.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    actions.setReply("run the tests");
    await actions.sendReply();
    actions.setReply("run the tests");
    await actions.sendReply();
    expect(postAgentRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        history: [
          { role: "user", content: "fix the tail" },
          { role: "assistant", content: "Fixed the tail." },
        ],
      }),
    );
  });

  it("carries accepted steering once in history and submits only once concurrently", async () => {
    armed();
    handlers().onStatus("open");
    postAgentInterject.mockResolvedValue(true);
    actions.setReply("Use TypeScript");
    await actions.sendReply();
    handlers().onSteering("Use TypeScript");
    handlers().onEvent(frame({ type: "summary", seq: 1, text: "Converted to TypeScript." }));
    handlers().onEvent(frame({ type: "done", seq: 2, ok: true }));
    actions.setReply("Add tests");
    await Promise.all([actions.sendReply(), actions.sendReply()]);
    expect(postAgentRun).toHaveBeenCalledTimes(1);
    expect(postAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        history: [
          { role: "user", content: "fix the tail\n\nUse TypeScript" },
          { role: "assistant", content: "Converted to TypeScript." },
        ],
      }),
    );
  });

  it("sends into the live run instead of starting a second one", async () => {
    armed();
    handlers().onStatus("open");
    postAgentInterject.mockResolvedValue(true);
    actions.setReply("now the tests");

    await expect(actions.sendReply()).resolves.toBe("run-1");
    expect(postAgentInterject).toHaveBeenCalledWith({ runId: "run-1", text: "now the tests" });
    expect(postAgentRun).not.toHaveBeenCalled();

    const data = store.readAgentChat();
    expect(data.reply).toBe("");
    expect(data.error).toBeNull();
    // Recorded against the turn, because the bus emits nothing for an interjection: without this the
    // transcript shows an agent that changed direction for no visible reason.
    expect(data.turns[0]?.interjections).toBeUndefined(); // No duplicate local steering row.
  });

  it("queues the words when the Gateway will not take them, and says nothing about it", async () => {
    armed();
    handlers().onStatus("open");
    // `accepted: false` is a run that settled a moment ago, or a Gateway without the route.
    postAgentInterject.mockResolvedValue(false);
    actions.setReply("now the tests");

    await expect(actions.sendReply()).resolves.toBeNull();
    const data = store.readAgentChat();
    expect(data.queued).toEqual(["now the tests"]);
    expect(data.reply).toBe("");
    // Not an error: the message is still going to be delivered, as the next turn.
    expect(data.error).toBeNull();
  });

  it("carries the queue in front of the next turn's prompt", async () => {
    armed();
    handlers().onStatus("open");
    postAgentInterject.mockResolvedValue(false);
    actions.setReply("first, the tests");
    await actions.sendReply();

    handlers().onEvent(frame({ type: "done", seq: 1, ok: true, filesChanged: 0 }));
    actions.setReply("and then the docs");
    await actions.sendReply();

    expect(postAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ input: "first, the tests\n\nand then the docs" }),
    );
    expect(store.readAgentChat().queued).toEqual([]);
  });

  it("opens a second turn and posts a second run once the first has finished", async () => {
    armed();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true, filesChanged: 1 }));
    actions.setReply("  now the tests  ");

    await expect(actions.sendReply()).resolves.toBe("run-2");
    expect(postAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ input: "now the tests", model: "gpt-5-codex", mode: "agent" }),
    );

    const data = store.readAgentChat();
    expect(data.turns).toHaveLength(2);
    expect(data.turns[1]).toMatchObject({ prompt: "now the tests", runId: "run-2" });
    // The box is cleared and the new run's socket is attached, not the old one.
    expect(data.reply).toBe("");
    expect(subscribeRunMessages).toHaveBeenLastCalledWith("run-2", expect.anything());
  });

  it("sends this screen's mode, not the composer's", async () => {
    armed();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true, filesChanged: 0 }));
    store.patchAgentChat({ mode: "ask", reply: "explain this" });

    await actions.sendReply();
    expect(postAgentRun).toHaveBeenCalledWith(expect.objectContaining({ mode: "ask" }));
  });

  it("keeps the conversation model when the start screen's selection changes", async () => {
    armed();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true }));
    page.patchWorkingPage({ model: { ...MODEL, model: "another-model" } });
    actions.setReply("continue");
    await actions.sendReply();
    expect(postAgentRun).toHaveBeenCalledWith(expect.objectContaining({ model: MODEL.model }));
  });

  it("keeps the rejected turn visible with no run bound to it", async () => {
    postAgentRun.mockRejectedValue(
      new GatewayRequestError("Model is not loaded.", { code: "NOT_READY", status: 503 }),
    );
    armed();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true, filesChanged: 0 }));
    actions.setReply("now the tests");

    await expect(actions.sendReply()).resolves.toBeNull();
    const data = store.readAgentChat();
    expect(data.turns[1]).toMatchObject({ prompt: "now the tests", runId: null });
    expect(data).toMatchObject({ error: "Model is not loaded.", sending: false });
  });

  it("refuses an empty draft, and a model-less one, with the reason", async () => {
    actions.enterAgentChat("run-1", "fix the tail");
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true, filesChanged: 0 }));

    await expect(actions.sendReply()).resolves.toBeNull();
    expect(store.readAgentChat().error).toBe("Type a message before sending.");

    actions.setReply("now the tests");
    await expect(actions.sendReply()).resolves.toBeNull();
    expect(store.readAgentChat().error).toBe("Select a model to run.");
    // Neither refusal opened a turn.
    expect(store.readAgentChat().turns).toHaveLength(1);
  });
});

describe("conversation switching", () => {
  it("ignores an earlier run's late cancel failure after starting the follow-up", async () => {
    page.patchWorkingPage({ model: MODEL, workspaceRoot: "/w" });
    actions.enterAgentChat("run-1", "first");
    const pending = deferred<void>();
    postAgentCancel.mockReturnValueOnce(pending.promise);
    const cancelling = actions.interruptRun();
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true }));
    actions.setReply("follow up");
    await actions.sendReply();
    expect(store.readAgentChat().cancelling).toBe(false);
    pending.reject(new TypeError("Failed to fetch"));
    await cancelling;
    expect(store.readAgentChat().error).toBeNull();
  });

  it("ignores an earlier run's late approval failure after starting the follow-up", async () => {
    page.patchWorkingPage({ model: MODEL, workspaceRoot: "/w" });
    actions.enterAgentChat("run-1", "first");
    const pending = deferred<void>();
    postAgentDecision.mockReturnValueOnce(pending.promise);
    const deciding = actions.decideApproval("gate-1", "approve");
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true }));
    actions.setReply("follow up");
    await actions.sendReply();
    expect(store.readAgentChat().deciding).toBeNull();
    pending.reject(new TypeError("Failed to fetch"));
    await deciding;
    expect(store.readAgentChat().error).toBeNull();
  });

  it("does not overwrite a newer draft when retry is pressed during a pending submission", async () => {
    page.patchWorkingPage({ model: MODEL, workspaceRoot: "/w" });
    actions.enterAgentChat("run-1", "first");
    handlers().onEvent(frame({ type: "done", seq: 1, ok: true }));
    const pending = deferred<{ runId: string }>();
    postAgentRun.mockReturnValueOnce(pending.promise);
    actions.setReply("follow up");
    const sending = actions.sendReply();
    actions.setReply("newer draft");
    await actions.retryTurn("t1");
    expect(store.readAgentChat().reply).toBe("newer draft");
    pending.resolve({ runId: "run-2" });
    await sending;
  });

  it("does not replay a delayed diary into a new conversation with reused turn ids", async () => {
    const pending = deferred<Record<string, unknown>[]>();
    getAgentDiary.mockReturnValueOnce(pending.promise);
    const reopening = actions.reopenAgentChat("old-run", "old conversation");
    actions.enterAgentChat("new-run", "new conversation");
    pending.resolve([{ type: "token", seq: 1, text: "old answer" }]);
    await reopening;
    expect(store.readAgentChat().turns[0]).toMatchObject({
      prompt: "new conversation",
      runId: "new-run",
      events: [],
    });
  });
});

describe("attachReplyFiles", () => {
  it("puts the chips in the composer's store and the mention in this screen's reply", async () => {
    pickWorkspaceFiles.mockResolvedValue(["/w/src/app.py", "/w/tests/app.py"]);
    actions.enterAgentChat("run-1", "fix the tail");
    actions.setReply("look at");

    await actions.attachReplyFiles();

    expect(page.readWorkingPage().attachments).toMatchObject([
      { token: "app.py", path: "/w/src/app.py", name: "app.py" },
      { token: "app.py-2", path: "/w/tests/app.py", name: "app.py" },
    ]);
    // Both tokens, in the reply — the composer's own draft is untouched.
    expect(store.readAgentChat().reply).toBe("look at @app.py @app.py-2");
    expect(page.readWorkingPage().prompt).toBe("");
  });

  it("does not mention a file that is already attached", async () => {
    pickWorkspaceFiles.mockResolvedValue(["/w/src/app.py"]);
    actions.enterAgentChat("run-1", "fix the tail");

    await actions.attachReplyFiles();
    await actions.attachReplyFiles();

    expect(page.readWorkingPage().attachments).toHaveLength(1);
    expect(store.readAgentChat().reply).toBe("@app.py");
  });

  it("leaves both stores alone on a cancelled picker", async () => {
    actions.enterAgentChat("run-1", "fix the tail");
    actions.setReply("look at");
    await actions.attachReplyFiles();

    expect(page.readWorkingPage().attachments).toEqual([]);
    expect(store.readAgentChat().reply).toBe("look at");
  });
});

// ── Response feedback (02-main-screens.md §2.6) ──────────────────────────────

/** A finished run whose model is known, which is the state a rating is given in. */
function rated(): void {
  page.patchWorkingPage({ model: MODEL, workspaceRoot: "/home/dev/archivezip" });
  actions.enterAgentChat("run-1", "fix the tail");
  handlers().onEvent(frame({ type: "done", seq: 1, ok: true, filesChanged: 1 }));
}

const draft = () => store.readAgentChat().feedback["t1"];

describe("rateResponse", () => {
  it("opens a draft on the verdict pressed, and nothing else", () => {
    rated();
    actions.rateResponse("t1", "down");

    expect(draft()).toEqual({
      verdict: "down",
      reasons: [],
      note: "",
      sending: false,
      savedPath: null,
      error: null,
    });
  });

  it("takes the rating back when the same thumb is pressed again", () => {
    rated();
    actions.rateResponse("t1", "up");
    actions.rateResponse("t1", "up");

    // Removed, not blanked: presence in the map is what `aria-pressed` reads.
    expect(store.readAgentChat().feedback).toEqual({});
  });

  it("switches the verdict and keeps what was already written about it", () => {
    rated();
    actions.rateResponse("t1", "down");
    actions.toggleFeedbackReason("t1", "Wrong fix");
    actions.setFeedbackNote("t1", "it reverted the clip");
    actions.rateResponse("t1", "up");

    expect(draft()).toMatchObject({
      verdict: "up",
      reasons: ["Wrong fix"],
      note: "it reverted the clip",
    });
  });

  it("will not reopen a rating that is already on disk", async () => {
    rated();
    actions.rateResponse("t1", "up");
    await actions.sendFeedback("t1");
    const stored = draft();

    actions.rateResponse("t1", "down");
    expect(draft()).toEqual(stored);
  });
});

describe("the draft's writers", () => {
  it("adds a reason and takes it off again", () => {
    rated();
    actions.rateResponse("t1", "down");
    actions.toggleFeedbackReason("t1", "Too verbose");
    actions.toggleFeedbackReason("t1", "Style nit");
    expect(draft()?.reasons).toEqual(["Too verbose", "Style nit"]);

    actions.toggleFeedbackReason("t1", "Too verbose");
    expect(draft()?.reasons).toEqual(["Style nit"]);
  });

  it("cannot mint a draft for a response nobody rated", () => {
    rated();
    actions.toggleFeedbackReason("t1", "Wrong fix");
    actions.setFeedbackNote("t1", "typed into nothing");

    expect(store.readAgentChat().feedback).toEqual({});
  });

  it("throws the whole thing away on a dismissal, note and all", () => {
    rated();
    actions.rateResponse("t1", "down");
    actions.setFeedbackNote("t1", "never stored anywhere");
    actions.dismissFeedback("t1");

    expect(store.readAgentChat().feedback).toEqual({});
    expect(agentFeedbackAppend).not.toHaveBeenCalled();
  });
});

describe("sendFeedback", () => {
  it("writes the record §2.6 specifies, through the command and nowhere else", async () => {
    rated();
    actions.rateResponse("t1", "down");
    actions.toggleFeedbackReason("t1", "Missed context");
    actions.setFeedbackNote("t1", "  the tail was already 8000  ");
    await actions.sendFeedback("t1");

    expect(agentFeedbackAppend).toHaveBeenCalledWith({
      runId: "run-1",
      model: "gpt-5-codex",
      verdict: "down",
      reasons: ["Missed context"],
      note: "the tail was already 8000",
    });
    // Local: the rating never touches the Gateway.
    expect(postAgentRun).not.toHaveBeenCalled();
    // And the path is kept, because the confirmation claims the rating was stored.
    expect(draft()).toMatchObject({
      savedPath: "/home/dev/.zoc-studio/feedback.jsonl",
      sending: false,
    });
  });

  it("stores the verdict alone on Skip, rather than losing it", async () => {
    rated();
    actions.rateResponse("t1", "up");
    actions.toggleFeedbackReason("t1", "Wrong fix");
    actions.setFeedbackNote("t1", "typed, then skipped");
    await actions.sendFeedback("t1", false);

    expect(agentFeedbackAppend).toHaveBeenCalledWith(
      expect.objectContaining({ verdict: "up", reasons: [], note: null }),
    );
    expect(draft()?.savedPath).toBe("/home/dev/.zoc-studio/feedback.jsonl");
  });

  it("sends no note at all when none was written", async () => {
    rated();
    actions.rateResponse("t1", "up");
    actions.setFeedbackNote("t1", "   ");
    await actions.sendFeedback("t1");

    expect(agentFeedbackAppend).toHaveBeenCalledWith(expect.objectContaining({ note: null }));
  });

  it("keeps the composer open on a refused write, with the reason in it", async () => {
    agentFeedbackAppend.mockRejectedValue(new Error("note is longer than 4000 characters"));
    rated();
    actions.rateResponse("t1", "down");
    await actions.sendFeedback("t1");

    // The one thing the confirmation must never be able to lie about.
    expect(draft()).toMatchObject({
      savedPath: null,
      sending: false,
      error: "note is longer than 4000 characters",
    });
  });

  it("refuses a turn that never started a run, since there is nothing to file it under", async () => {
    postAgentRun.mockRejectedValue(new TypeError("Failed to fetch"));
    rated();
    actions.setReply("now the tests");
    await actions.sendReply();
    actions.rateResponse("t2", "down");
    await actions.sendFeedback("t2");

    expect(agentFeedbackAppend).not.toHaveBeenCalled();
    expect(store.readAgentChat().feedback["t2"]).toMatchObject({
      savedPath: null,
      error: expect.stringContaining("never started a run"),
    });
  });

  it("writes once when the button is pressed twice", async () => {
    rated();
    actions.rateResponse("t1", "up");
    await Promise.all([actions.sendFeedback("t1"), actions.sendFeedback("t1")]);

    expect(agentFeedbackAppend).toHaveBeenCalledTimes(1);
  });

  it("does not write again once the record is on disk", async () => {
    rated();
    actions.rateResponse("t1", "up");
    await actions.sendFeedback("t1");
    await actions.sendFeedback("t1");

    expect(agentFeedbackAppend).toHaveBeenCalledTimes(1);
  });
});

describe("retryTurn", () => {
  it("appends a turn carrying the rating, and leaves the rated answer where it is", async () => {
    rated();
    actions.rateResponse("t1", "down");
    actions.toggleFeedbackReason("t1", "Wrong fix");
    actions.setFeedbackNote("t1", "the clip is fine");
    await actions.retryTurn("t1");

    expect(postAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input:
          "fix the tail\n\nTry that again, differently. Feedback on the last answer: not right — Wrong fix — the clip is fine.",
      }),
    );
    // Two turns: §2.6 asks for the old answer to stay, and the rating is about it.
    const data = store.readAgentChat();
    expect(data.turns).toHaveLength(2);
    expect(data.turns[0]).toMatchObject({ prompt: "fix the tail", runId: "run-1" });
  });

  it("asks again with no rating at all when none was given", async () => {
    rated();
    await actions.retryTurn("t1");

    expect(postAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ input: "fix the tail\n\nTry that again, differently." }),
    );
  });

  it("goes into the live run rather than starting a second one, like any other reply", async () => {
    page.patchWorkingPage({ model: MODEL, workspaceRoot: "/home/dev/archivezip" });
    actions.enterAgentChat("run-1", "fix the tail");
    handlers().onStatus("open");
    postAgentInterject.mockResolvedValue(true);

    await actions.retryTurn(store.readAgentChat().turns[0]?.id ?? "t1");

    expect(postAgentRun).not.toHaveBeenCalled();
    expect(postAgentInterject).toHaveBeenCalledWith({
      runId: "run-1",
      text: expect.stringContaining("Try that again, differently"),
    });
  });

  it("does nothing for a turn that is not there", async () => {
    rated();
    await actions.retryTurn("t9");

    expect(postAgentRun).not.toHaveBeenCalled();
  });
});
