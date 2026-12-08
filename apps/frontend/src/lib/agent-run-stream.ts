/**
 * The Gateway's run telemetry bus, as one subscription — 02-main-screens.md §2.3.
 *
 * `GET /v1/agent/events?runId=…` is the single ordered SSE channel (R6.1). One connection per run,
 * opened after `POST /v1/agent/run` returns the id, closed on the run's `done`/`error` frame or by
 * the caller's `stop()`.
 *
 * ## Why this is not `EventSource`
 *
 * Three reasons, in order of how much they cost: `EventSource` reconnects by itself on its own
 * schedule with no way to send `?since_seq=`, so every reconnect would replay from the top or lose
 * frames; it cannot be aborted between frames, so a Stop leaves the socket draining; and jsdom does
 * not implement it, which would make the whole transport untestable. `sseJson` (reused from
 * `agent-client.ts`) is `fetch` + a reader, so all three are ours to control.
 *
 * ## Resume is the gateway's design, not a nicety
 *
 * `_event_stream` gives up on a *connection* after `sse_client_timeout_seconds` of silence — it emits
 * a terminal error frame naming the seq to resume from and stops, while the run keeps producing into
 * its replay buffer. A client that treats that frame as "the run failed" would report a dead run that
 * is in fact still working, so an idle-timeout error reconnects with `?since_seq=<highest seen>`
 * instead of surfacing. Frames at or below the cursor are dropped by the gateway's replay pass, so
 * this cannot double-count.
 *
 * The reconnect budget is bounded (R8.4): after `MAX_RETRIES` consecutive failures the subscription
 * reports `interrupted` and stops, because a UI that retries forever looks identical to one that is
 * connected and quiet.
 */

import { sseJson } from "@/lib/agent-client";
import type { AgentEvent, StreamStatus } from "@/lib/agent-stream-context";
import { resolveWorkspaceServicesEndpoint } from "@/lib/workspace-services-endpoint";

/** R8.4 — a bounded budget, so "interrupted" is reachable and reported. */
const MAX_RETRIES = 5;

/** Backoff between reconnects. Fixed rather than exponential: the gateway is on loopback. */
const RETRY_DELAY_MS = 400;

export interface RunStreamHandlers {
  /** One frame, in seq order, replay and live alike. */
  onEvent: (event: AgentEvent) => void;
  /** Subscription lifecycle, for the header's live dot. */
  onStatus: (status: StreamStatus) => void;
}

export interface RunSubscription {
  /** Close the connection. Idempotent; safe from an unmount effect. */
  stop: () => void;
}

/** A frame that ends the run — the only reason to stop reading on purpose. */
function isTerminal(event: AgentEvent): boolean {
  return event.type === "done";
}

/**
 * A transport-level idle timeout, which is not a run failure.
 *
 * The gateway's own words: "reconnect with ?since_seq=N to resume (the run is still active)". Matched
 * on that sentence rather than a code, because the frame is assembled inline in `_event_stream` and
 * carries no code field — the alternative is treating every error frame as resumable, which would
 * hide a real `RUN_FAILED` behind an endless reconnect.
 */
function isIdleTimeout(event: AgentEvent): boolean {
  return (
    event.type === "error" &&
    typeof event.message === "string" &&
    /the run is still active/.test(event.message)
  );
}

/**
 * Subscribe to one run's frames.
 *
 * Never throws: a failure to open is a `status` transition, because the caller is a `useEffect` and a
 * rejected promise there is an unhandled rejection rather than a visible failure.
 */
export function subscribeRunEvents(runId: string, handlers: RunStreamHandlers): RunSubscription {
  const controller = new AbortController();
  let stopped = false;
  let cursor = -1;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    handlers.onStatus("closed");
  };

  void (async () => {
    // Counts *fruitless* attempts only. A connection that delivered a frame is
    // progress and clears the budget; one that opened and delivered nothing is
    // not, or a socket that accepts and immediately drops would retry forever
    // while the UI showed a healthy stream.
    let fruitless = 0;
    // Separate from `fruitless` on purpose: a connection that delivered frames and
    // then dropped clears the *budget* but is still a reconnect, and reporting it as
    // a first "connecting" would make an idle-timeout resume — the common case —
    // indistinguishable from opening the run.
    let attempts = 0;
    while (!stopped && fruitless <= MAX_RETRIES) {
      handlers.onStatus(attempts === 0 ? "connecting" : "reconnecting");
      attempts += 1;
      let delivered = false;
      try {
        const { baseUrl } = await resolveWorkspaceServicesEndpoint();
        const query = new URLSearchParams({ runId });
        // -1 is the gateway's "from the beginning" cursor; omit it on a first
        // connect so the parameter only ever means "I have seen up to N".
        if (cursor >= 0) query.set("since_seq", String(cursor));
        const url = `${baseUrl}/v1/agent/events?${query.toString()}`;

        // A `stop()` during the endpoint read has already reported `closed`; reporting
        // `open` after it would put the header's dot back to live for a dead run.
        if (stopped) return;
        handlers.onStatus("open");
        for await (const frame of sseJson<AgentEvent>(url, { signal: controller.signal })) {
          if (stopped) return;
          if (typeof frame?.type !== "string") continue;
          if (typeof frame.runId === "string" && frame.runId !== runId) continue;
          // A timeout is a connection diagnostic, not a persisted run event. It neither advances
          // the replay cursor nor clears the retry budget: repeated idle-only connections would
          // otherwise keep a dead subscription looking healthy forever.
          if (isIdleTimeout(frame)) break; // reconnect below, do not surface
          if (Number.isSafeInteger(frame.seq) && frame.seq >= 0) {
            if (frame.seq <= cursor) continue;
            // Leave the floor before a gap so replay can supply the missing event before any later
            // state (especially `done`) reaches the screen. The first snapshot may begin above zero.
            if (cursor >= 0 && frame.seq > cursor + 1) break;
            cursor = frame.seq;
          }
          delivered = true;
          handlers.onEvent(frame);
          if (isTerminal(frame)) {
            stopped = true;
            handlers.onStatus("closed");
            return;
          }
        }
        // The generator returned without a terminal frame: the socket dropped.
        // Reconnect from the cursor; the gateway replays whatever was missed.
      } catch {
        if (stopped) return;
        // Open failed or the socket errored. Fall through to the backoff.
      }
      if (stopped) return;
      fruitless = delivered ? 0 : fruitless + 1;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
    if (!stopped) handlers.onStatus("interrupted");
  })();

  return { stop };
}
