/**
 * The Agent Chat transcript, as state and as derivations — 02-main-screens.md §2.3.
 *
 * The screen renders `blocksFor(...)`; nothing in `AgentChat.tsx` reads a raw event. That split is
 * the point: the Gateway's bus is nineteen flat event types in seq order (R6.2) and the export draws
 * eight cards, so the mapping between them is the whole of this screen's logic and it is wrong in
 * ways no render shows — a `plan-update` applied to the wrong item, a command's output tail replaced
 * by a later delta, an approval that stays pending after it was answered.
 *
 * ## What the bus can and cannot fill
 *
 * | Drawn | Producer | Real |
 * |---|---|---|
 * | live dot, elapsed | subscription status + frame timestamps | yes |
 * | "48.2k tok", "context 48.2k / 262k" | `budget.tokensUsed` / `.tokenLimit` | yes |
 * | "38 tok/s" | two `budget` frames, differenced | yes, once there are two |
 * | "thought for 12s" | `thinking.elapsedMs` | yes |
 * | Plan card, "2 of 4 done" | `plan.items` + `plan-update` | yes |
 * | Read card | `read-files.files` | yes, as a file count — the bus carries no line count |
 * | Edit card, "+8 −3", diff | `edit-file{diff,adds,dels,status}` | yes |
 * | Bash card, output, "3.4s" | `command` / `test-results` | yes; duration differenced from frames |
 * | Approval card | `approval{prompt,operation}` → `POST /v1/agent/decision` | yes |
 * | **Grep card** | nothing — the contract has no grep event | **no** |
 * | streaming caret | `token` frames, **Ask mode only** | partly — see below |
 *
 * The Grep card is drawn with a match list (`stream.ts:118 await this.flush();`). There is no grep
 * frame on the bus and no route that would produce one: the gateway's own tool surface runs a search
 * as a shell command, so a grep arrives as a `command` frame and is drawn as the Bash card. Inventing
 * a Grep card would mean inventing its matches.
 *
 * Streaming is the other half-truth. `_Run.enqueue_token` is reached only on the Ask path (R6.6) —
 * Agent and Plan mode emit structured frames and one `summary`, never per-token text. So the caret is
 * real in Ask mode and absent in Agent mode, which is what `streaming` on a text block reports rather
 * than a screen-wide flag that would draw a caret on a block that will never grow.
 */

import { create } from "zustand";

import { markFirstPaint } from "@/features/chat/first-part-latency";
import {
  blocksOfRuntimeMessage,
  doneOfMessage,
  usageOfMessage,
} from "@/features/chat/canonical-presentation";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";
import type { TranscriptRow } from "@/features/chat/transcript-model";
import type { AgentEvent, StreamStatus } from "@/lib/agent-stream-context";
import type { ConversationMessage } from "@/lib/gateway-client";
import { compactCount, MISSING, runRef } from "@/lib/format-elapsed";
import type { RunMode } from "@/lib/permissions-engine";
import type { AgentMode } from "@/lib/prepare-agent-run";
import type { ModelChoice } from "@/screens/working-page-store";

/** The two frames the header reads directly, narrowed out of the union once. */
export type BudgetFrame = Extract<AgentEvent, { type: "budget" }>;
export type DoneFrame = Extract<AgentEvent, { type: "done" }>;

/** A checklist row of the Plan card. Mirrors the contract's `PlanItem`. */
export interface PlanRow {
  id: string;
  label: string;
  status: "pending" | "active" | "done";
}

/** One drawn thing, in transcript order. Every field is filled from a frame. */
export type Block =
  | { kind: "runtime"; id: string; row: TranscriptRow }
  | { kind: "user"; id: string; text: string }
  | { kind: "assistant"; id: string; text: string; streaming: boolean }
  | { kind: "thinking"; id: string; text: string; gist: string | null; elapsedMs: number | null }
  | { kind: "plan"; id: string; items: readonly PlanRow[] }
  | { kind: "read"; id: string; paths: readonly string[] }
  | {
      kind: "edit";
      id: string;
      path: string;
      diff: string;
      adds: number;
      dels: number;
      status: "running" | "done" | "failed";
    }
  | {
      kind: "command";
      id: string;
      command: string;
      output: string;
      status: "queued" | "running" | "pass" | "fail" | "skipped";
      exitCode: number | null;
      durationMs: number | null;
    }
  | {
      kind: "approval";
      proposalId?: string;
      id: string;
      seq: number;
      prompt: string;
      operation: string | null;
      decision: "approve" | "reject" | "timeout" | null;
    }
  | { kind: "error"; id: string; message: string };

/**
 * One turn: what the user asked, and the run it started.
 *
 * A turn rather than a flat event list because a follow-up is a **new run**. There is no steering
 * endpoint on the Gateway — `/v1/agent/decision` answers an approval and `/cancel` stops a run, and
 * neither injects text into a running loop — so "Steer the agent, or add context…" can only honestly
 * be a second `POST /v1/agent/run`. Its frames arrive on their own subscription with their own seq
 * numbering restarting at 1, which is exactly why they cannot share one list.
 */
export interface ChatTurn {
  /** Assigned locally, so the user's own words render before the Gateway answers. */
  id: string;
  prompt: string;
  /** null while the POST is in flight, and if it failed. */
  runId: string | null;
  events: readonly AgentEvent[];
  /** Canonical execution retains the complete SDK message; events are legacy diary data only. */
  message?: ZocUIMessage;
  /**
   * Words the user sent *into* this run while it was going — `POST /v1/agent/interject`.
   *
   * Local rather than a frame, because the bus does not carry one: the Gateway hands the text to the
   * loop's next request and emits nothing for it. We know it was accepted (the endpoint says so), and
   * the transcript would otherwise show an agent that suddenly changed direction for no visible reason.
   */
  interjections?: readonly string[];
}

/**
 * The four reason chips of the feedback composer — 02-main-screens.md §2.6.
 *
 * Here rather than in Rust: the command bounds how *many* reasons a record may carry and how long
 * each may be, and does not know their spelling, so adding a fifth chip stays a one-line change on
 * this side while the write stays bounded on that side.
 */
export const FEEDBACK_REASONS = [
  "Wrong fix",
  "Too verbose",
  "Missed context",
  "Style nit",
] as const;

/**
 * One response's rating, while it is being written.
 *
 * Per turn, because §2.6's subtitle says so in as many words — "applies to this response only". A
 * screen-wide draft would carry a note typed about one answer into the rating of the next.
 *
 * `savedPath` is the file the record landed in, and its non-null-ness is what collapses the composer
 * to the confirmation line. A boolean would have been enough for the render; the path is kept because
 * the confirmation claims the rating was *stored*, and this is the receipt for that claim.
 */
export interface FeedbackDraft {
  verdict: "up" | "down";
  reasons: readonly string[];
  note: string;
  sending: boolean;
  savedPath: string | null;
  error: string | null;
}

export interface AgentChatData {
  turns: readonly ChatTurn[];
  /** The explicitly followed run, which may precede later queued task turns. */
  attachedRunId?: string | null;
  /** The live subscription's lifecycle. Drives the header dot and nothing else. */
  status: StreamStatus;
  /** Carried from the composer: the header chip, and the follow-up run's request. */
  model: ModelChoice | null;
  mode: AgentMode;
  approvals: RunMode;
  /** Composer preference for future runs; each prior run's checkout owns review availability. */
  isolate: boolean;
  workspaceRoot: string | null;
  sessionId: string | null;
  reply: string;
  sending: boolean;
  cancelling: boolean;
  /** A failure of *our* request, in the user's words. A failed run is a frame, not this. */
  error: string | null;
  /** R15.2/R16.4: failed reads retain the current conversation; only a successful read replaces it. */
  restoration?: {
    sessionId: string;
    preferredRunId?: string;
    /** Monotone selection generation proves that an explicit retry starts a new read attempt. */
    attempt: number;
    status: "loading" | "unavailable";
    message: string;
  } | null;
  /** Durable recovery/partial-history guidance survives draft edits and live reconnects. */
  historyWarning?: string | null;
  backupRecovered?: boolean;
  backupName?: string | null;
  /**
   * What we answered, by block id.
   *
   * Local because the bus never echoes a decision back: `ApprovalEvent.decision` is populated only
   * in the persisted diary, and the live frame is emitted once with `decision=None` while the answer
   * travels out-of-band through `POST /v1/agent/decision`. Without this the buttons would stay live
   * on a card that has already been answered.
   *
   * ponytail: in memory, so a reload mid-run redraws an answered approval as pending. Persist per
   * run alongside the trust store if that becomes reachable in practice.
   */
  decisions: Readonly<Record<string, "approve" | "reject">>;
  /** The approval block whose decision is in flight. */
  deciding: string | null;
  /**
   * Ratings by turn id: absent until a thumb is pressed, and cleared again if it is dismissed.
   *
   * Presence is the thumb's `aria-pressed`, so this is the only record of what was rated — which is
   * why dismissing removes the entry rather than blanking its fields.
   */
  feedback: Readonly<Record<string, FeedbackDraft>>;
  /**
   * Messages waiting for the run to end, because the Gateway would not take them mid-run.
   *
   * Only ever non-empty against an older Gateway (or a run that settled between the keystroke and the
   * POST). Drained as the next turn's prompt by `sendReply`, and shown as `+N` on the send button so a
   * message that did not go anywhere yet is never invisible.
   */
  queued: readonly string[];
}

const EMPTY: AgentChatData = {
  turns: [],
  attachedRunId: null,
  status: "connecting",
  model: null,
  mode: "agent",
  approvals: "ask",
  isolate: true,
  workspaceRoot: null,
  sessionId: null,
  reply: "",
  sending: false,
  cancelling: false,
  error: null,
  restoration: null,
  historyWarning: null,
  backupRecovered: false,
  backupName: null,
  decisions: {},
  deciding: null,
  feedback: {},
  queued: [],
};

const useAgentChatStore = create<AgentChatData>(() => EMPTY);

export function useAgentChat(): AgentChatData {
  return useAgentChatStore();
}

/** Every writer goes through here, so the store has one mutation shape. */
export function patchAgentChat(patch: Partial<AgentChatData>): void {
  useAgentChatStore.setState(patch);
}

export function readAgentChat(): AgentChatData {
  return useAgentChatStore.getState();
}

export function resetAgentChat(): void {
  useAgentChatStore.setState(EMPTY, true);
}

/** Open a turn with the user's words, before any run exists. Returns its local id. */
export function openTurn(prompt: string): string {
  const id = `t${readAgentChat().turns.length + 1}`;
  patchAgentChat({ turns: [...readAgentChat().turns, { id, prompt, runId: null, events: [] }] });
  return id;
}

/** Bind the Gateway's run id to a turn once `POST /v1/agent/run` has answered. */
export function bindTurnRun(turnId: string, runId: string | null): void {
  patchAgentChat({
    turns: readAgentChat().turns.map((t) => (t.id === turnId ? { ...t, runId } : t)),
  });
}

/**
 * Append one frame to its turn.
 *
 * Keyed by turn rather than by run id so a replayed frame lands where its text already is, and
 * appended without de-duplication because the gateway's replay pass drops everything at or below
 * `?since_seq=`, making a repeat a gateway bug rather than a case to paper over.
 */
/** Record an accepted interjection against the turn whose run took it. */
export function appendInterjection(turnId: string, text: string): void {
  patchAgentChat({
    turns: readAgentChat().turns.map((t) =>
      t.id === turnId ? { ...t, interjections: [...(t.interjections ?? []), text] } : t,
    ),
  });
}

export function appendTurnEvent(turnId: string, event: AgentEvent): void {
  const turns = readAgentChat().turns;
  /* R20.1's clock stop — `features/chat/first-part-latency.ts`, which had both marks and no caller.
   * The *first* frame of a turn is the first thing the transcript can draw for it, which is the moment
   * the budget is about; `markFirstPaint` is a no-op unless a submit is waiting, so a replayed run or a
   * reopened one records nothing rather than a nonsense interval. */
  if (turns.find((t) => t.id === turnId)?.events.length === 0) markFirstPaint();
  patchAgentChat({
    turns: turns.map((t) => (t.id === turnId ? { ...t, events: [...t.events, event] } : t)),
  });
}

export function setTurnMessage(turnId: string, message: ZocUIMessage): void {
  if (!readAgentChat().turns.find((turn) => turn.id === turnId)?.message) markFirstPaint();
  patchAgentChat({
    turns: readAgentChat().turns.map((turn) => (turn.id === turnId ? { ...turn, message } : turn)),
  });
}

// ── The fold ────────────────────────────────────────────────────────────────

/**
 * Frames to blocks, in seq order.
 *
 * Nearly one block per frame, which is not a simplification but what the producers actually do —
 * checked emitter by emitter rather than assumed:
 *
 * - **`outputDelta` is never emitted.** Every `command` frame carries `outputTail` (the last 8000
 *   chars, `_tail`/`_clip`) and is terminal. There is no incremental command output to accumulate.
 * - **`commandId` is a constant per emitter** — `"react-shell"` for every ReAct shell call,
 *   `"validation"` for every check. Keying cards by it would collapse a whole run's commands into
 *   one card, so cards are keyed by seq: one frame, one card.
 * - **Every `edit-file` carries `status="done"`.** No frame is ever revised, so an Edit card is
 *   never updated in place; two edits to one file are two cards, because two edits happened.
 * - **`plan-update` is the one exception**, and it mutates the most recent `plan` block's rows.
 * - **`token` is the other**, accumulating into one open assistant block — Ask mode only (R6.6).
 *
 * Frames that draw nothing here, deliberately: `stage`, `map-files`, `context-compressed` and
 * `recovery-attempt` have no card in the export; `budget` and `review` feed derivations below rather
 * than the transcript; `plan-ready`'s per-step diffs are §2.4's Review Diff screen, and the
 * `approval` frame that follows it carries the sentence this screen draws.
 */
export function foldTranscript(
  events: readonly AgentEvent[],
  turnId: string,
  decisions: Readonly<Record<string, "approve" | "reject">> = {},
): Block[] {
  const blocks: Block[] = [];
  /** Index of the `plan` block a later `plan-update` revises. */
  let planAt = -1;
  /** Index of the open streaming block, or -1 when no token run is in progress. */
  let streamAt = -1;

  for (const event of events) {
    const id = `${turnId}:${event.seq}`;
    switch (event.type) {
      case "token": {
        const done = event.done === true;
        const open = streamAt < 0 ? null : blocks[streamAt];
        if (open?.kind === "assistant") {
          blocks[streamAt] = { ...open, text: open.text + event.text, streaming: !done };
        } else {
          streamAt = blocks.length;
          blocks.push({ kind: "assistant", id, text: event.text, streaming: !done });
        }
        if (done) streamAt = -1;
        break;
      }
      case "intent":
      case "summary":
        // A summary ends the text phase, so a later token opens a new block.
        streamAt = -1;
        blocks.push({ kind: "assistant", id, text: event.text, streaming: false });
        break;
      case "thinking":
        blocks.push({
          kind: "thinking",
          id,
          text: event.text,
          gist: event.gist ?? null,
          elapsedMs: event.elapsedMs ?? null,
        });
        break;
      case "plan":
        planAt = blocks.length;
        blocks.push({ kind: "plan", id, items: event.items.map((item) => ({ ...item })) });
        break;
      case "plan-update": {
        const plan = planAt < 0 ? null : blocks[planAt];
        // A revision with no plan, or for a row the plan never listed, is dropped rather
        // than invented: the checklist can only show rows the agent actually planned.
        if (plan?.kind !== "plan") break;
        blocks[planAt] = {
          ...plan,
          items: plan.items.map((row) =>
            row.id === event.id ? { ...row, status: event.status } : row,
          ),
        };
        break;
      }
      case "read-files":
        blocks.push({ kind: "read", id, paths: event.files.map((file) => file.path) });
        break;
      case "edit-file":
        blocks.push({
          kind: "edit",
          id,
          path: event.path,
          diff: event.diff,
          adds: event.adds,
          dels: event.dels,
          status: event.status,
        });
        break;
      case "command":
        blocks.push({
          kind: "command",
          id,
          command: event.command,
          output: event.outputTail ?? event.outputDelta ?? "",
          // ponytail: the MCP host emits its `command` row before the call and never a
          // completion frame, so an MCP tool card stays "running". Fix is gateway-side.
          status: event.status ?? "running",
          exitCode: event.exitCode ?? null,
          // No producer: `CommandEvent` carries no duration. Only `test-results` does.
          durationMs: null,
        });
        break;
      case "test-results":
        blocks.push({
          kind: "command",
          id,
          command: event.command,
          output: event.outputTail,
          status: event.status,
          exitCode: event.exitCode,
          durationMs: event.durationMs,
        });
        break;
      case "approval":
        blocks.push({
          kind: "approval",
          id,
          seq: event.seq,
          prompt: event.prompt,
          operation: event.operation ?? null,
          // The frame's own `decision` is only ever populated in the persisted diary;
          // the live one is always null, so what we answered comes from the store.
          decision: decisions[id] ?? event.decision ?? null,
        });
        break;
      case "permission":
        // Only a refusal is drawn. `allow` and `prompt` fire for every tool call and would
        // bury the transcript, but a `deny` is the reason a tool did not run, and dropping
        // it would leave a command that never happened with no explanation.
        if (event.effect === "deny") {
          blocks.push({ kind: "error", id, message: `${event.name} denied — ${event.reason}` });
        }
        break;
      case "error":
        blocks.push({ kind: "error", id, message: event.message });
        break;
      case "done":
        if (!event.ok) {
          blocks.push({ kind: "error", id, message: event.reason ?? "The run stopped early." });
        }
        break;
      case "stage":
      case "map-files":
      case "plan-ready":
      case "context-compressed":
      case "recovery-attempt":
      case "budget":
      case "review":
        break;
    }
  }
  return blocks;
}

/** One turn's drawn blocks: the user's words, then its run's frames. */
function turnBlocks(turn: ChatTurn, decisions: Readonly<Record<string, "approve" | "reject">>) {
  const blocks: Block[] = [];
  if (turn.prompt.trim().length > 0) {
    blocks.push({ kind: "user", id: `${turn.id}:user`, text: turn.prompt });
  }
  blocks.push(
    ...(turn.message
      ? blocksOfRuntimeMessage(turn.message, decisions)
      : foldTranscript(turn.events, turn.id, decisions)),
  );
  /* After the frames, not interleaved with them: an interjection carries no `seq`, so the only honest
   * position for it is "somewhere during this run", and the end of the run's blocks is where the reader
   * looks for what was said most recently. */
  for (const [index, text] of (turn.interjections ?? []).entries()) {
    blocks.push({ kind: "user", id: `${turn.id}:interjection:${String(index)}`, text });
  }
  return blocks;
}

/** The whole transcript: every turn's words, each followed by its run's frames. */
export function blocksFor(data: AgentChatData): Block[] {
  return data.turns.flatMap((turn) => turnBlocks(turn, data.decisions));
}

/**
 * A turn, its blocks, and the four numbers §2.6's feedback row reads — 02-main-screens.md §2.6.
 *
 * Per turn rather than per screen because the row is drawn once per *response*, and a transcript with
 * a retry in it has two. The existing derivations all inspect `turns[turns.length - 1]`, which is the
 * right answer for a header describing "the run" and the wrong one for a row attached to an answer
 * three turns back — so those are now the newest turn's case of these.
 */
export interface TurnView {
  turn: ChatTurn;
  blocks: readonly Block[];
  /** Non-null once the run ended, which is what makes the feedback row appear at all. */
  done: DoneFrame | null;
  /** This turn's own token count, from its last `budget` frame. Null before the first one. */
  tokens: number | null;
  elapsedMs: number | null;
  /** Every assistant block's text, which is what `copy` copies and what a rating is about. */
  answer: string;
}

export function turnViews(data: AgentChatData, now: number): TurnView[] {
  return data.turns.map((turn) => {
    const blocks = turnBlocks(turn, data.decisions);
    return {
      turn,
      blocks,
      done: turnDone(turn),
      tokens: turnTokens(turn),
      elapsedMs: turnElapsedMs(turn, now),
      answer: blocks
        .filter((block) => block.kind === "assistant")
        .map((block) => block.text)
        .join("\n\n"),
    };
  });
}

/** Bounded fallback for rootless chats and legacy diaries without a stored session. */
export function conversationHistory(data: AgentChatData): ConversationMessage[] {
  const pairs: ConversationMessage[][] = [];
  let chars = 0;
  for (let index = data.turns.length - 1; index >= 0; index -= 1) {
    const turn = data.turns[index];
    if (!turn || turn.runId === null) continue; // Failed submissions never reached a model.
    const answer = turnBlocks(turn, data.decisions)
      .filter((block) => block.kind === "assistant")
      .map((block) => block.text)
      .join("\n\n")
      .trim();
    if (!answer) continue;
    const steering =
      turn.message?.parts
        .filter((part) => part.type === "data-zoc-steering")
        .map((part) => part.data.text) ?? [];
    const content = [turn.prompt, ...new Set([...(turn.interjections ?? []), ...steering])]
      .join("\n\n")
      .slice(0, 10_000);
    const assistant = answer.slice(0, 10_000);
    if (pairs.length === 40 || chars + content.length + assistant.length > 64_000) break;
    pairs.push([
      { role: "user", content },
      { role: "assistant", content: assistant },
    ]);
    chars += content.length + assistant.length;
  }
  return pairs.reverse().flat();
}

// ── Derivations ─────────────────────────────────────────────────────────────
// Pure and exported. The header, the assistant meta line and the dock hints all
// read these, so what the screen shows and what the bus said cannot drift.

/** The most recent `budget` frame across every turn, or null before the first one. */
export function lastBudget(turns: readonly ChatTurn[]): BudgetFrame | null {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const usage = usageOfMessage(turns[t]?.message);
    if (usage)
      return {
        type: "budget",
        seq: usage.seq,
        runId: usage.runId,
        ts: usage.ts,
        tokensUsed: usage.inputTokens + usage.outputTokens,
        tokenLimit: usage.contextLimit,
        iterations: 0,
        recoveries: 0,
      };
    const events = turns[t]?.events ?? [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event?.type === "budget") return event;
    }
  }
  return null;
}

/**
 * Tokens per second, from the last two `budget` frames of the newest turn that has two.
 *
 * Differenced rather than averaged over the run: the export draws this beside the model name as a
 * live rate, and a run that stalled for a minute would still report a healthy average. Null until a
 * second frame exists, and on a non-positive interval — a rate over zero time is not a number.
 */
export function tokensPerSecond(turns: readonly ChatTurn[]): number | null {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const reportedRate = turns[t]?.message?.metadata?.tokensPerSecond;
    if (typeof reportedRate === "number" && Number.isFinite(reportedRate) && reportedRate >= 0)
      return Math.round(reportedRate);
    const budgets = (turns[t]?.events ?? []).filter(
      (event): event is BudgetFrame => event.type === "budget",
    );
    if (budgets.length < 2) continue;
    const last = budgets[budgets.length - 1];
    const prev = budgets[budgets.length - 2];
    if (last === undefined || prev === undefined) continue;
    const seconds = (Date.parse(last.ts) - Date.parse(prev.ts)) / 1000;
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    const rate = (last.tokensUsed - prev.tokensUsed) / seconds;
    if (!Number.isFinite(rate) || rate < 0) continue;
    return Math.round(rate);
  }
  return null;
}

/** A turn's `done` frame, or null while its run is still going. */
export function turnDone(turn: ChatTurn | undefined): DoneFrame | null {
  if (turn?.message) return doneOfMessage(turn.message);
  const events = turn?.events ?? [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === "done") return event;
  }
  return null;
}

/** A turn's own token count, from its last `budget` frame. Null before the first one. */
export function turnTokens(turn: ChatTurn | undefined): number | null {
  const usage = usageOfMessage(turn?.message);
  if (usage) return usage.inputTokens + usage.outputTokens;
  const events = turn?.events ?? [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === "budget") return event.tokensUsed;
  }
  return null;
}

/** The `done` frame of the newest turn, or null while it is still running. */
export function lastDone(turns: readonly ChatTurn[]): DoneFrame | null {
  return turnDone(turns[turns.length - 1]);
}

/**
 * Whether the newest turn is still producing.
 *
 * Both halves are needed. A `done` frame with the socket still open is a finished run, and an
 * `interrupted` transport with no `done` frame is a run that may well still be working with nobody
 * listening — the dot has to go dark for that too, or it would claim a liveness we cannot see.
 */
export function isLive(data: AgentChatData): boolean {
  if (data.turns.length === 0) return false;
  const turn = data.attachedRunId
    ? data.turns.find((item) => item.runId === data.attachedRunId)
    : data.turns.at(-1);
  if (turn?.runId == null || turnDone(turn) !== null) return false;
  return data.status === "connecting" || data.status === "open" || data.status === "reconnecting";
}

/**
 * How long a turn has been going, in ms — from its first frame to its last.
 *
 * The clock is the *bus*, not this process: `ts` is stamped by the gateway when the frame is made,
 * so an elapsed time built from frame timestamps survives a reconnect and a replay, where one built
 * from a local start time would restart at zero. Null until a frame exists, because a run whose
 * first frame has not arrived has no honest duration. `now` is the caller's tick, so the number
 * keeps climbing while the run is live without this module owning a timer.
 */
export function turnElapsedMs(turn: ChatTurn | undefined, now: number): number | null {
  if (turn?.message?.metadata) {
    const start = Date.parse(turn.message.metadata.startedAt);
    const end =
      Date.parse(turn.message.metadata.finishedAt ?? doneOfMessage(turn.message)?.ts ?? "") || now;
    return Number.isFinite(start) ? Math.max(0, end - start) : null;
  }
  const events = turn?.events ?? [];
  const first = events[0];
  if (first === undefined) return null;
  const started = Date.parse(first.ts ?? "");
  if (!Number.isFinite(started)) return null;
  const done = turnDone(turn);
  const ended = done === null ? now : Date.parse(done.ts);
  return Math.max(0, (Number.isFinite(ended) ? ended : now) - started);
}

/** How long the newest turn has been going, in ms — from its first frame to its last. */
export function runElapsedMs(turns: readonly ChatTurn[], now: number): number | null {
  return turnElapsedMs(turns[turns.length - 1], now);
}

/**
 * The feedback row's trailing meta — "1,284 tokens · 34.2s · run #4182" — 02-main-screens.md §2.6.
 *
 * Each half comes from a different producer and each is simply absent when its producer has not
 * spoken: tokens from the turn's `budget` frames, the duration from its frame timestamps, the run
 * reference from its id. A dropped half beats `—` here because the row is a receipt rather than a
 * gauge — "34.2s · run #4e7c1a02" reads as a complete sentence, "— · 34.2s" as a broken one.
 *
 * The two numbers are drawn at finer precision than the header's "1.28k tok · 34s", which is the
 * design's own distinction and not an inconsistency: the header is a glance, this is the receipt a
 * rating is filed under. `commandMeta` already renders one-decimal seconds, so it is reused rather
 * than a second duration format written.
 */
export function feedbackMeta(view: TurnView): string {
  const parts: string[] = [];
  if (view.tokens !== null) parts.push(`${view.tokens.toLocaleString()} tokens`);
  if (view.elapsedMs !== null) parts.push(commandMeta(view.elapsedMs));
  if (view.turn.runId !== null) parts.push(`run #${runRef(view.turn.runId)}`);
  return parts.join(" · ");
}

/** The confirmation line a sent rating collapses to. */
export function savedNote(view: TurnView): string {
  const ref = view.turn.runId === null ? null : runRef(view.turn.runId);
  return ref === null ? "Thanks — saved" : `Thanks — saved with run #${ref}`;
}

/**
 * The export's "2m 14s" and "48.2k", re-exported from where they now live.
 *
 * They were written here and moved to `lib/format-elapsed` when §2.5's Activity screen needed both
 * them and `MISSING` — this module imports `MISSING` from `overview-loader`, and `overview-loader`
 * needed `compactCount` for its Tokens tile, which would have closed a cycle. Re-exported rather
 * than repointed because a dozen call sites and two test files name them here.
 */
export { compactCount, compactElapsed } from "@/lib/format-elapsed";

/** The header's "48.2k tok". `MISSING` before the first `budget` frame — never "0 tok". */
export function tokensText(turns: readonly ChatTurn[]): string {
  const budget = lastBudget(turns);
  return budget === null ? MISSING : `${compactCount(budget.tokensUsed)} tok`;
}

/** The dock's "context 48.2k / 262k". Both halves come from the same frame or neither does. */
export function contextText(turns: readonly ChatTurn[]): string {
  const budget = lastBudget(turns);
  if (budget === null) return `context ${MISSING}`;
  return `context ${compactCount(budget.tokensUsed)} / ${compactCount(budget.tokenLimit)}`;
}

/** The assistant meta line: "qwen3-coder-30b · 38 tok/s", minus the rate until it is real. */
export function assistantMeta(data: AgentChatData): string {
  const name = data.model?.label ?? data.model?.model ?? MISSING;
  const rate = tokensPerSecond(data.turns);
  return rate === null ? name : `${name} · ${rate} tok/s`;
}

/** The Plan card's "2 of 4 done". */
export function planProgress(items: readonly PlanRow[]): string {
  return `${items.filter((row) => row.status === "done").length} of ${items.length} done`;
}

/**
 * The Read card's meta slot, where the export draws "214 lines".
 *
 * There is no line count on the bus: `ReadFileRef` is a path and an optional `[start, end]` span,
 * and the span is absent for a whole-file read. So a multi-file read reports the count it does know
 * and a single-file read reports `MISSING` rather than a number nobody produced.
 */
export function readMeta(paths: readonly string[]): string {
  return paths.length > 1 ? `${paths.length} files` : MISSING;
}

/** The Bash card's "3.4s" — real for `test-results`, `MISSING` for a plain `command`. */
export function commandMeta(durationMs: number | null): string {
  if (durationMs === null) return MISSING;
  return durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

/** Whether a `review` frame has arrived, which is what makes the diff button reachable. */
export function hasReview(turns: readonly ChatTurn[]): boolean {
  return turns.some((turn) => turn.events.some((event) => event.type === "review"));
}

/** The approval awaiting an answer, which is what pauses the run. */
export function pendingApproval(
  blocks: readonly Block[],
): Extract<Block, { kind: "approval" }> | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block?.kind === "approval") return block.decision === null ? block : null;
  }
  return null;
}

/**
 * The allowlist entry behind "Always allow git commit".
 *
 * A prefix, not the whole command line, because `matchesAllowlist` accepts an entry that is either
 * the command exactly or a prefix followed by a space — so `git commit` covers every future
 * `git commit -m …` while the full line with its message would match that message and nothing else.
 * Two words when the second is an argument, one when it is a flag: `git commit`, but `ls` from
 * `ls -la`, because `ls -la` as an entry would not cover `ls -l`.
 */
export function allowlistPrefix(command: string): string {
  const words = command.trim().split(/\s+/);
  const [head, second] = words;
  if (head === undefined) return "";
  if (second === undefined || second.startsWith("-")) return head;
  return `${head} ${second}`;
}

/**
 * The approval card's hint — the export draws "sandboxed · worktree only".
 *
 * Both halves are the policy actually in force for this run: the trust store's run mode, and whether
 * the run was started with `reviewChanges`, which is what puts the edits in a worktree instead of
 * the working tree. Drawn from the run's own settings rather than the current store, because a
 * policy changed mid-run does not apply to it — `postAgentRun` snapshots `permission` at run start.
 */
export function approvalHint(data: AgentChatData): string {
  return `${data.approvals} · ${data.isolate ? "worktree only" : "working tree"}`;
}

/**
 * The header's session title.
 *
 * The first turn's first line, which is the same rule `submitWorkingPage` uses for the session row's
 * `title` — so the header and the sidebar entry for one run cannot disagree. Truncated here rather
 * than in CSS because the value also reaches a `title` attribute.
 */
export function sessionTitle(turns: readonly ChatTurn[]): string {
  const first = turns[0]?.prompt.split("\n")[0]?.trim() ?? "";
  if (first.length === 0) return "New session";
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}
