import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentEvent, StreamStatus } from "@/lib/agent-stream-context";

/* The run telemetry transport — 02-main-screens.md §2.3, R6.1/R8.4.
 *
 * What is worth pinning here is the one thing the gateway does that looks like a failure and is not:
 * `_event_stream` gives up on a *connection* after its idle timeout and emits a terminal error frame
 * naming the seq to resume from, while the run keeps producing. A client that surfaced that frame
 * would report a dead run that is still working, so the case below is the reason this module exists
 * rather than an `EventSource`.
 */

const sseJson = vi.fn();

vi.mock("@/lib/agent-client", () => ({ sseJson }));
vi.mock("@/lib/workspace-services-endpoint", () => ({
  resolveWorkspaceServicesEndpoint: () => Promise.resolve({ baseUrl: "http://127.0.0.1:8770" }),
}));

const { subscribeRunEvents } = await import("@/lib/agent-run-stream");

/** One connection's worth of frames, as the async iterable `sseJson` returns. */
function connection(frames: readonly unknown[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame;
    },
  };
}

function frame(event: Record<string, unknown>): AgentEvent {
  return { runId: "run-1", ts: "2026-08-20T10:00:00.000Z", ...event } as unknown as AgentEvent;
}

const urls = (): string[] => sseJson.mock.calls.map((call) => String(call[0]));

let events: AgentEvent[];
let statuses: StreamStatus[];

function handlers() {
  return {
    onEvent: (event: AgentEvent) => events.push(event),
    onStatus: (status: StreamStatus) => statuses.push(status),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  events = [];
  statuses = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("subscribeRunEvents", () => {
  it("delivers frames in order and closes itself on the run's done frame", async () => {
    sseJson.mockReturnValueOnce(
      connection([
        frame({ type: "intent", seq: 1, text: "go", modelTier: "edge", contextWindowTokens: 8 }),
        frame({ type: "done", seq: 2, ok: true, filesChanged: 1 }),
      ]),
    );

    subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(0);

    expect(events.map((e) => e.type)).toEqual(["intent", "done"]);
    expect(statuses.at(-1)).toBe("closed");
    // One connection only: a terminal frame must not be followed by a reconnect.
    expect(sseJson).toHaveBeenCalledTimes(1);
    expect(urls()[0]).toContain("/v1/agent/events?runId=run-1");
    expect(urls()[0]).not.toContain("since_seq");
  });

  it("resumes from the cursor on an idle timeout, and does not surface it as a failure", async () => {
    sseJson
      .mockReturnValueOnce(
        connection([
          frame({ type: "thinking", seq: 7, text: "…", collapsible: true, truncated: false }),
          frame({
            type: "error",
            seq: -1,
            message: "stream idle; reconnect with ?since_seq=7 to resume (the run is still active)",
          }),
        ]),
      )
      .mockReturnValueOnce(
        connection([frame({ type: "done", seq: 8, ok: true, filesChanged: 0 })]),
      );

    subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(500);

    // The timeout frame is swallowed; the run's own frames are not.
    expect(events.map((e) => e.type)).toEqual(["thinking", "done"]);
    expect(urls()[1]).toContain("since_seq=7");
    // A resume is a reconnect, not a fresh connect, even though it clears the budget.
    expect(statuses).toEqual(["connecting", "open", "reconnecting", "open", "closed"]);
  });

  it("surfaces a real error frame rather than reconnecting past it", async () => {
    sseJson
      .mockReturnValueOnce(connection([frame({ type: "error", seq: 1, message: "model refused" })]))
      .mockReturnValue(connection([]));

    subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(500);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ message: "model refused" });
  });

  it("gives up after a bounded number of fruitless attempts, and says so", async () => {
    sseJson.mockImplementation(() => {
      throw new Error("ECONNREFUSED");
    });

    subscribeRunEvents("run-1", handlers());
    // 6 attempts at 400ms of backoff each — the R8.4 budget, plus its final failure.
    await vi.advanceTimersByTimeAsync(400 * 8);

    expect(statuses.at(-1)).toBe("interrupted");
    expect(sseJson).toHaveBeenCalledTimes(6);
  });

  it("keeps retrying while a connection is delivering, since that is progress", async () => {
    // Ten short-lived connections, each of which hands over one frame before dropping.
    let seq = 0;
    sseJson.mockImplementation(() => {
      seq += 1;
      return connection([frame({ type: "budget", seq, tokensUsed: seq, tokenLimit: 100 })]);
    });

    const subscription = subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(400 * 10);

    // A bounded budget would have stopped at 6; a cleared one has not stopped at all.
    expect(events.length).toBeGreaterThan(6);
    expect(statuses).not.toContain("interrupted");
    subscription.stop();
  });

  it("stops on request, and reports it once, without reporting open afterwards", async () => {
    sseJson.mockReturnValue(connection([]));

    const subscription = subscribeRunEvents("run-1", handlers());
    // Before the endpoint read resolves, which is where an unmount lands.
    subscription.stop();
    subscription.stop();
    await vi.advanceTimersByTimeAsync(500);

    expect(statuses).toEqual(["connecting", "closed"]);
    expect(sseJson).not.toHaveBeenCalled();
  });

  it("does not deliver replayed frames twice or treat duplicates as progress", async () => {
    const first = frame({ type: "budget", seq: 1, tokensUsed: 1, tokenLimit: 100 });
    sseJson.mockReturnValue(connection([first]));

    subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(400 * 8);

    expect(events).toEqual([first]);
    expect(statuses.at(-1)).toBe("interrupted");
    expect(
      urls()
        .slice(1)
        .every((url) => url.includes("since_seq=1")),
    ).toBe(true);
  });

  it("bounds idle-only reconnects without advancing the run cursor", async () => {
    sseJson.mockReturnValue(
      connection([
        frame({ type: "error", seq: -1, message: "reconnect to resume (the run is still active)" }),
      ]),
    );

    subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(400 * 8);

    expect(events).toEqual([]);
    expect(statuses.at(-1)).toBe("interrupted");
    expect(sseJson).toHaveBeenCalledTimes(6);
    expect(urls().every((url) => !url.includes("since_seq"))).toBe(true);
  });

  it("reconnects from the last delivered event when a sequence gap appears", async () => {
    sseJson
      .mockReturnValueOnce(
        connection([
          frame({ type: "budget", seq: 1, tokensUsed: 1, tokenLimit: 100 }),
          frame({ type: "done", seq: 3, ok: true, filesChanged: 0 }),
        ]),
      )
      .mockReturnValueOnce(
        connection([
          frame({ type: "budget", seq: 2, tokensUsed: 2, tokenLimit: 100 }),
          frame({ type: "done", seq: 3, ok: true, filesChanged: 0 }),
        ]),
      );

    subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(500);

    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(urls()[1]).toContain("since_seq=1");
    expect(statuses.at(-1)).toBe("closed");
  });

  it("ignores frames from a different run without corrupting its resume cursor", async () => {
    sseJson.mockReturnValueOnce(
      connection([
        {
          ...frame({ type: "budget", seq: 100, tokensUsed: 1, tokenLimit: 100 }),
          runId: "run-other",
        },
        frame({ type: "done", seq: 1, ok: true, filesChanged: 0 }),
      ]),
    );

    subscribeRunEvents("run-1", handlers());
    await vi.advanceTimersByTimeAsync(0);

    expect(events.map((event) => event.seq)).toEqual([1]);
    expect(statuses.at(-1)).toBe("closed");
  });
});
