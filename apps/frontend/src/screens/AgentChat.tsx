/**
 * Agent Chat — 02-main-screens.md §2.3 and §2.6, frames 03 and 37 of the export.
 *
 * A pure render over `turnViews(...)`. Nothing here reads a frame, folds an event, or formats a
 * duration: that is all in `agent-chat-store.ts`, so what the header claims and what the bus said
 * cannot drift. Every write goes through `agent-chat-actions.ts`.
 *
 * ## Where this departs from the drawing, and why
 *
 * | Drawn | Here | Reason |
 * |---|---|---|
 * | Grep card with 6 matches | **not drawn** | no grep frame exists; a search arrives as `command` |
 * | Read card "214 lines" | file count, else `—` | `ReadFileRef` is a path and an optional span |
 * | Bash card "3.4s" | real for `test-results`, else `—` | `CommandEvent` carries no duration |
 * | model chip caret | inert, with a title | switching models mid-run is not a thing the bus allows |
 * | `more-horizontal` | inert, with a title | no menu is specified for it in §2.3 |
 * | streaming caret | Ask mode only | `token` frames are the Ask path (R6.6); Agent mode has none |
 * | "Steer the agent…" | a follow-up turn | no steering endpoint — see the actions module |
 * | user avatar with bold `S` | flat violet circle | no identity producer, as `Titlebar.tsx` settled |
 * | "Approve command" + mono command | the frame's prompt sentence | see below |
 * | "Always allow git commit" | live for a shell gate, inert for a write | see below |
 * | `share-2` on the feedback row | copies the LAN viewer link | `share_session` + `viewerUrl` — see below |
 * | feedback "session #…" | `run #…` | there is no session id — see `workspace.rs` |
 *
 * ## The approval card carries a sentence, and sometimes a command
 *
 * Every emitter of `ApprovalEvent` builds it from `prompt` — a written reason ("Approve writing
 * undeclared path: …"), not a command line — so the head reads "Approval required" and the sentence is
 * drawn as prose rather than 11px mono.
 *
 * `operation` is the command line, and the two permission gates that have one now fill it
 * (`react.py`'s `_dispatch` and `run_pipeline.py`'s, both `kind == "terminal"`). That is what makes
 * "Always allow git commit" live: `allowlistPrefix` takes the first one or two words for a
 * `commandAllowlist` entry. A write gate's target is a path, and a prefix of a path is not a command, so
 * there the field stays unset and the button stays inert with its title — which is the honest state, not
 * a missing feature.
 *
 * The three head buttons that *do* work are stop (`POST /v1/agent/cancel`), review (enabled once a
 * `review` frame has arrived, and routed at §2.4) and nothing else.
 *
 * ## The feedback row is per response, and only after it ends
 *
 * §2.6 draws one 34px row of controls under the answer, and this screen can hold several answers: a
 * follow-up and a retry are both new turns. So the row is rendered per `TurnView` and reads that
 * turn's own numbers, not the header's — and it appears only once that turn has a `done` frame,
 * because a verdict filed on an answer still arriving would be about half of it.
 *
 * ## What is not asserted in the test, deliberately
 *
 * Geometry and contrast. `vitest.config.ts` sets `css: false`, so `getComputedStyle` is empty in
 * jsdom and an assertion on a drawn width would pass on any value. The measures are tokens
 * (`--w-transcript`) precisely so 06-polish §6.5's QA grep can check them where CSS is real.
 */

import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleStop,
  CircleX,
  Copy,
  FilePenLine,
  FileSearch,
  GitBranch,
  GitPullRequest,
  ListChecks,
  Loader,
  MessageSquareQuote,
  RefreshCw,
  Send,
  Share2,
  ShieldAlert,
  Sparkles,
  SquareTerminal,
  ThumbsDown,
  ThumbsUp,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  Fragment,
  lazy,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { IconButton } from "@/components/ui/IconButton";
import { sameItems, useFrameCoalesced } from "@/features/chat/commit-discipline";
import { focusRequest, PERMISSION_DOCK_ID } from "@/features/chat/permission/dock-handle";
import { firstPartLatencyMs } from "@/features/chat/first-part-latency";
import { Markdown } from "@/features/chat/markdown/Markdown";
import { RuntimeRow } from "@/features/chat/RuntimeRow";
import {
  retryConversationSaves,
  useConversationSaveFailures,
} from "@/features/chat/conversation-save-state";
import { Composer } from "@/features/composer/Composer";
import { copyText } from "@/lib/clipboard";
import { viewerUrl } from "@/lib/share-link";
import { shareSession } from "@/lib/tauri-bridge";
import { cn } from "@/lib/utils";
import {
  allowAlways,
  attachReplyFiles,
  decideApproval,
  dismissFeedback,
  interruptRun,
  rateResponse,
  retryTurn,
  sendFeedback,
  sendReply,
  setFeedbackNote,
  setReply,
  toggleFeedbackReason,
} from "@/screens/agent-chat-actions";
import {
  allowlistPrefix,
  approvalHint,
  assistantMeta,
  commandMeta,
  compactElapsed,
  contextText,
  feedbackMeta,
  FEEDBACK_REASONS,
  hasReview,
  isLive,
  lastDone,
  patchAgentChat,
  pendingApproval,
  planProgress,
  readMeta,
  runElapsedMs,
  savedNote,
  sessionTitle,
  tokensText,
  turnViews,
  useAgentChat,
  type Block,
  type FeedbackDraft,
  type TurnView,
} from "@/screens/agent-chat-store";
import { MISSING } from "@/screens/overview-loader";
import { removeReplyAttachment, reopenAgentChatSession } from "@/screens/agent-chat-actions";
import { replyBlockedReason } from "@/features/chat/reply-readiness";
import { currentViewerContext } from "@/lib/viewer-context";
import { useWorkingPage } from "@/screens/working-page-store";
import {
  getSetting,
  SEND_WITH_KEY,
  SHOW_THINKING_KEY,
  SHOW_TOKEN_COUNTS_KEY,
  sendShortcutLabel,
  WRAP_CODE_KEY,
} from "@/lib/settings";
import { useShortcuts } from "@/keyboard/shortcuts";
import { useBoolSetting, useStringSetting } from "@/lib/use-setting";
import { useEditorStatus, useVramText } from "@/shell/runtime";
import { lifecycleOfMessage } from "@/features/chat/canonical-presentation";

const noop = (): void => {};
const InferenceReceipt = lazy(() => import("@/features/chat/InferenceReceipt"));

/**
 * A 1Hz tick, and only while there is something to tick for.
 *
 * The elapsed reading is `now - firstFrameTs`, so it needs a re-render a second to climb. Stopped
 * when the run ends rather than left running: a finished run's elapsed time is fixed by its `done`
 * frame, and an interval that keeps firing on a dead screen is the kind of thing that only shows up
 * as a warm laptop.
 */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, [live]);
  return now;
}

/**
 * The header's live dot — accent while producing, add once a run has finished, border-2 otherwise.
 *
 * Three states rather than two, which is §2.6's finished-run header: a run that ended cleanly is not
 * the same thing as a screen that never started one, and the dot is where the difference is drawn. A
 * run that ended *badly* stays grey rather than going red, because the failure is already an error
 * block in the transcript with the reason in it — a red dot would report it a second time, less well.
 */
/** §6.4's "pinned within 40px of the bottom". */
const PIN_SLACK_PX = 40;

function Dot({ live, ok }: { live: boolean; ok: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "h-[7px] w-[7px] shrink-0 rounded-full",
        live ? "bg-accent" : ok ? "bg-add" : "bg-border-2",
      )}
    />
  );
}

/** The tone map for a card's trailing status glyph, which is the only place status is drawn. */
const STATUS_GLYPH: Record<string, { icon: LucideIcon; tone: string; label: string }> = {
  queued: { icon: Circle, tone: "text-text-3", label: "Queued" },
  running: { icon: Loader, tone: "text-warn", label: "Running" },
  pass: { icon: CircleCheck, tone: "text-add", label: "Passed" },
  fail: { icon: CircleX, tone: "text-del", label: "Failed" },
  skipped: { icon: Circle, tone: "text-text-3", label: "Skipped" },
  done: { icon: CircleCheck, tone: "text-add", label: "Done" },
  failed: { icon: CircleX, tone: "text-del", label: "Failed" },
};

/** The trailing status glyph of a card head. Nothing is drawn for a status the bus never sent. */
function StatusGlyph({ status }: { status?: string | null }) {
  const glyph = status === null || status === undefined ? undefined : STATUS_GLYPH[status];
  if (glyph === undefined) return null;
  const Icon = glyph.icon;
  return (
    <Icon
      size={14}
      strokeWidth={1.9}
      className={cn("shrink-0", glyph.tone, status === "running" && "animate-spin")}
      aria-label={glyph.label}
    />
  );
}

interface ToolCardProps {
  icon: LucideIcon;
  name: string;
  /** The mono path or command. Truncated by flex, never by slicing. */
  target: string;
  /** The right-hand meta slot. `MISSING` when the bus has no producer for it. */
  meta?: string;
  metaTitle?: string;
  status?: string | null;
  /** Absent for a card with nothing to expand — the Read card. */
  body?: ReactNode;
}

/**
 * One tool card: a head, and a body that collapses.
 *
 * The head is a `<button>` when there is a body and a plain row when there is not, because a control
 * that does nothing is worse than no control — a keyboard user tabbing through a transcript should
 * not stop on the Read card's head, which has nothing to open.
 */
function ToolCard({ icon: Icon, name, target, meta, metaTitle, status, body }: ToolCardProps) {
  // §6.3: "tool cards are `button` + `aria-expanded` + `aria-controls`". The id is per-card, so two
  // cards open at once still point at their own body.
  const bodyId = useId();
  const [open, setOpen] = useState(true);
  const head = (
    <>
      <Icon size={14} strokeWidth={1.9} className="shrink-0 text-text-2" aria-hidden />
      <span className="shrink-0 font-ui text-[12px] font-semibold text-text-1">{name}</span>
      <span className="min-w-0 flex-1 truncate text-left font-mono text-[11px] text-text-3">
        {target}
      </span>
      {meta === undefined ? null : (
        <span className="shrink-0 font-mono text-[10.5px] text-text-3" title={metaTitle}>
          {meta}
        </span>
      )}
      {body === undefined ? (
        <StatusGlyph status={status} />
      ) : (
        <>
          {/* Both, when there is both: a collapsed `test-results` card whose chevron replaced its
              pass/fail glyph would hide the one thing the card is read for. */}
          <StatusGlyph status={status} />
          <ChevronDown
            size={14}
            strokeWidth={1.9}
            className={cn("shrink-0 text-text-3 transition-transform", !open && "-rotate-90")}
            aria-hidden
          />
        </>
      )}
    </>
  );
  return (
    <div className="w-full overflow-hidden rounded-[9px] border border-border bg-bg-1">
      {body === undefined ? (
        <div className="flex w-full items-center gap-[9px] p-[8px_11px]">{head}</div>
      ) : (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => {
            setOpen((v) => !v);
          }}
          className="flex w-full items-center gap-[9px] p-[8px_11px] transition-colors duration-fast ease-out hover:bg-bg-2"
        >
          {head}
        </button>
      )}
      {body !== undefined && open ? (
        /* `overflow-x-auto` so an unwrapped code line (§5.3's "Wrap long code blocks", off) scrolls
           inside its own card instead of being clipped by the card's `overflow-hidden`. */
        <div
          id={bodyId}
          className="zoc-scroll w-full overflow-x-auto border-t border-border bg-bg-0 p-[6px_0px]"
        >
          {body}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A card body's monospace lines, tinted where the line is a diff row.
 *
 * The tint is decided per line from its first character, which is the unified-diff format itself and
 * so needs no parser: `+`/`-` at column 0 is an added or removed line, `@@` is a hunk header, and a
 * `+++`/`---` file header is deliberately left untinted because it is not a change. Command output
 * gets the same treatment for free — a `PASS` line is not a diff row and stays neutral.
 */
function CodeLines({ text, diff = false }: { text: string; diff?: boolean }) {
  /* §5.3's "Wrap long code blocks (off)". Off is the export's default and the more useful one for a
   * diff — a wrapped hunk loses the column alignment that makes it readable — so the row scrolls
   * sideways instead, and the card clips rather than the page. */
  const wrap = useBoolSetting(WRAP_CODE_KEY);
  const lines = text.replace(/\n$/, "").split("\n");
  return (
    <>
      {lines.map((line, i) => {
        const add = diff && line.startsWith("+") && !line.startsWith("+++");
        const del = diff && line.startsWith("-") && !line.startsWith("---");
        return (
          <div
            // Index: a diff has repeated lines and no id, and the list is replaced whole.
            key={i}
            className={cn(
              "flex items-start p-[1px_12px]",
              wrap ? "w-full" : "w-max min-w-full",
              add && "bg-diff-add",
              del && "bg-diff-del",
            )}
          >
            <code
              className={cn(
                "min-w-0 flex-1 font-mono text-[11px] leading-[17px]",
                wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
                add ? "text-add" : del ? "text-del" : "text-text-3",
              )}
            >
              {line === "" ? " " : line}
            </code>
          </div>
        );
      })}
    </>
  );
}

/** The Plan card's checklist. The glyph is the row's status and nothing else. */
const TODO_GLYPH = {
  done: { icon: CircleCheck, tone: "text-add", text: "text-text-2" },
  active: { icon: Loader, tone: "text-warn animate-spin", text: "text-text-2" },
  pending: { icon: Circle, tone: "text-text-3", text: "text-text-3" },
} as const;

function PlanBody({ items }: { items: Extract<Block, { kind: "plan" }>["items"] }) {
  return (
    <ul className="w-full">
      {items.map((row) => {
        const skin = TODO_GLYPH[row.status];
        const Icon = skin.icon;
        return (
          <li key={row.id} className="flex w-full items-center gap-[9px] p-[3px_12px]">
            <Icon
              size={12}
              strokeWidth={1.9}
              className={cn("shrink-0", skin.tone)}
              aria-label={row.status}
            />
            <span className={cn("min-w-0 flex-1 font-ui text-[11.5px]", skin.text)}>
              {row.label}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The user's turn.
 *
 * The drawn avatar carries bold initials, and nothing in this app knows a name: `desktop_config_get`
 * has no user record and a Gateway run is anonymous. So it is a flat violet circle — the same call
 * `Titlebar.tsx` made, for the same reason.
 */
function UserTurn({ text }: { text: string }) {
  return (
    <div className="flex w-full items-start gap-[11px]">
      <span aria-hidden className="mt-[1px] size-[24px] shrink-0 rounded-full bg-violet" />
      <div className="min-w-0 flex-1 whitespace-pre-wrap rounded-[10px] border border-border bg-bg-2 p-[11px_13px] font-ui text-[13px] leading-[20px] text-text-1">
        {text}
      </div>
    </div>
  );
}

/**
 * The assistant's answer, under the meta line the export draws above it — §2.3, §2.6.
 *
 * The text is markdown and is rendered as markdown. It used to be split on blank lines into
 * paragraphs, which drew a fenced code block as prose with its backticks showing and a table as one
 * long line — §2.6's long answer is exactly the case that made that visible.
 *
 * `Markdown` memoizes per block, so a `token` frame arriving on a fifty-block answer re-renders the
 * one block that grew. The caret stays here rather than moving inside it: it belongs to the *turn*
 * being produced, not to any block, and drawing it inside the tail block would make that block's
 * memo key change for a reason that is not its content.
 */
function AssistantText({
  block,
  meta,
}: {
  block: Extract<Block, { kind: "assistant" }>;
  meta: string;
}) {
  return (
    <div className="w-full pl-[35px]">
      <div className="flex w-full items-center gap-[8px] pb-[6px]">
        <Sparkles size={13} strokeWidth={1.9} className="shrink-0 text-accent" aria-hidden />
        <span className="min-w-0 truncate font-ui text-[11.5px] font-semibold text-text-2">
          {meta}
        </span>
      </div>
      <Markdown text={block.text} streaming={block.streaming} />
      {block.streaming ? (
        <span
          aria-label="Streaming"
          className="mt-[4px] inline-block h-[13px] w-[7px] animate-pulse bg-accent"
        />
      ) : null}
    </div>
  );
}

/**
 * "thought for 12s" — collapsed by default, because reasoning is the one thing on the bus that is
 * long, unstructured and rarely what the user is reading for. `ThinkingEvent.gist` is the one-line
 * summary the gateway already writes, so the row prefers it over the wall of text behind it.
 */
function ThinkingBlock({ block }: { block: Extract<Block, { kind: "thinking" }> }) {
  const [open, setOpen] = useState(false);
  // The same disclosure contract as a tool card (§6.3: `button` + `aria-expanded` + `aria-controls`).
  // It had the first two, which announces "collapsed" without saying what it collapses.
  const bodyId = useId();
  const spent = block.elapsedMs === null ? null : compactElapsed(block.elapsedMs);
  return (
    <div className="w-full pl-[35px]">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          setOpen((v) => !v);
        }}
        className="flex w-full items-center gap-[6px] font-ui text-[11px] text-text-3 transition-colors duration-fast ease-out hover:text-text-2"
      >
        <ChevronRight
          size={12}
          strokeWidth={1.9}
          className={cn("shrink-0 transition-transform", open && "rotate-90")}
          aria-hidden
        />
        <span className="shrink-0">{spent === null ? "Thinking" : `thought for ${spent}`}</span>
        {block.gist === null ? null : <span className="min-w-0 truncate">· {block.gist}</span>}
      </button>
      {open ? (
        <div
          id={bodyId}
          className="mt-[6px] w-full whitespace-pre-wrap rounded-[9px] border border-border bg-bg-1 p-[8px_11px] font-ui text-[11.5px] leading-[18px] text-text-3"
        >
          {block.text}
        </div>
      ) : null}
    </div>
  );
}

/** A frame that reports a failure: an `error`, a `done` that was not ok, or a denied permission. */
function ErrorBlock({ message }: { message: string }) {
  return (
    <div
      role="alert"
      aria-label="Run failure"
      className="flex w-full items-start gap-[9px] rounded-[9px] border border-del bg-del-soft p-[10px_12px]"
    >
      <CircleX size={14} strokeWidth={1.9} className="mt-[2px] shrink-0 text-del" aria-hidden />
      <span className="min-w-0 flex-1 font-ui text-[12px] leading-[18px] text-text-1">
        {message}
      </span>
    </div>
  );
}

/**
 * The gate that pauses the run.
 *
 * Answered from `block.decision`, which the store fills from *our own* record rather than the frame:
 * the bus emits this row once with `decision=None` and never revises it, so a card whose buttons went
 * by what the frame says would stay live forever on a question already answered.
 */
function ApprovalCard({
  block,
  hint,
  busy,
}: {
  block: Extract<Block, { kind: "approval" }>;
  hint: string;
  busy: boolean;
}) {
  const entry = block.operation === null ? "" : allowlistPrefix(block.operation);
  const answered = block.decision !== null;
  return (
    <div
      /* R21.3's target: `focusRequest` moves focus here from the dock handle above the composer, and it
         is this element rather than the dock because this is what carries the question and its buttons. */
      data-zoc-permission-row
      tabIndex={answered ? undefined : -1}
      aria-label={answered ? undefined : `Approval required: ${block.prompt}`}
      className="w-full rounded-[9px] border border-warn bg-warn-soft p-[12px_14px]"
    >
      <div className="flex w-full items-start gap-[10px]">
        <ShieldAlert
          size={15}
          strokeWidth={1.9}
          className="mt-[1px] shrink-0 text-warn"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <div className="font-ui text-[12px] font-semibold text-text-1">
            {block.decision === "timeout" ? "Approval expired" : "Approval required"}
          </div>
          <div className="pt-[3px] font-ui text-[11.5px] leading-[18px] text-text-2">
            {block.prompt}
          </div>
        </div>
      </div>
      <div className="flex w-full flex-wrap items-center gap-[8px] pt-[10px]">
        {answered ? (
          <span className="font-ui text-[11.5px] font-semibold text-text-2">
            {block.decision === "approve"
              ? "Allowed"
              : block.decision === "timeout"
                ? "Expired"
                : "Denied"}
          </span>
        ) : (
          <>
            <Button
              size="sm"
              disabled={busy || !!block.proposalId}
              title={
                block.proposalId ? "Select and apply hunks in the proposal review." : undefined
              }
              onClick={() => {
                void decideApproval(block.id, "approve");
              }}
            >
              Allow once
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || entry.length === 0 || !!block.proposalId}
              title={
                entry.length === 0
                  ? "This approval names a reason, not a command, so there is nothing to add to the allowlist."
                  : `Add "${entry}" to the command allowlist and allow this one`
              }
              onClick={() => {
                void allowAlways(block.id, entry);
              }}
            >
              {entry.length === 0 ? "Always allow" : `Always allow ${entry}`}
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => {
                void decideApproval(block.id, "reject");
              }}
            >
              Deny
            </Button>
          </>
        )}
        <span className="ml-auto shrink-0 font-mono text-[10.5px] text-text-3">{hint}</span>
      </div>
    </div>
  );
}

/** No line count exists on the bus; this is the `title` that says so where one is drawn. */
const NO_LINE_COUNT = "The bus carries a read's path and span, never a line count.";
const NO_DURATION = "Only a check run reports its own duration; a plain command does not.";

/** One block, dispatched on its kind. Every card is a `ToolCard`; nothing else draws a card. */
function BlockView({
  block,
  meta,
  hint,
  busy,
}: {
  block: Block;
  meta: string;
  hint: string;
  busy: boolean;
}) {
  switch (block.kind) {
    case "runtime":
      return <RuntimeRow row={block.row} />;
    case "user":
      return <UserTurn text={block.text} />;
    case "assistant":
      return <AssistantText block={block} meta={meta} />;
    case "thinking":
      // §5.3's "Show thinking blocks". Off removes the block rather than collapsing it further: the
      // collapsed state is already the default, so a switch that only collapsed would do nothing.
      return getSetting(SHOW_THINKING_KEY) === false ? null : <ThinkingBlock block={block} />;
    case "plan":
      return (
        <ToolCard
          icon={ListChecks}
          name="Plan"
          target={planProgress(block.items)}
          body={<PlanBody items={block.items} />}
        />
      );
    case "read": {
      const files = readMeta(block.paths);
      return (
        <ToolCard
          icon={FileSearch}
          name="Read"
          target={block.paths.join("  ")}
          meta={files}
          metaTitle={files === MISSING ? NO_LINE_COUNT : undefined}
          status="done"
        />
      );
    }
    case "edit":
      return (
        <ToolCard
          icon={FilePenLine}
          name="Edit"
          target={block.path}
          meta={`+${String(block.adds)} −${String(block.dels)}`}
          status={block.status}
          body={<CodeLines text={block.diff} diff />}
        />
      );
    case "command": {
      const spent = commandMeta(block.durationMs);
      return (
        <ToolCard
          icon={SquareTerminal}
          name="Bash"
          target={block.command}
          meta={spent}
          metaTitle={spent === MISSING ? NO_DURATION : undefined}
          status={block.status}
          body={block.output.length === 0 ? undefined : <CodeLines text={block.output} />}
        />
      );
    }
    case "approval":
      return <ApprovalCard block={block} hint={hint} busy={busy} />;
    case "error":
      return <ErrorBlock message={block.message} />;
  }
}

// ── Response feedback (02-main-screens.md §2.6) ─────────────────────────────

/**
 * What `share-2` does, spelled out on the control.
 *
 * It was inert with a title saying nothing publishes a response. Something does: `share_session` starts
 * the read-only LAN viewer `share.rs` serves and `viewerUrl` builds the link for it — the same share
 * Settings → Remote manages. So the button copies that link, and the title says the share starts,
 * because a control that quietly opens a port on the network would be the wrong kind of surprise.
 */
const SHARE_TITLE =
  "Copy a read-only link to this run. This starts the LAN share — anyone on your network with the link can watch it.";

/** A stored rating can be appended to but not edited, so a second press does nothing. */
const ALREADY_RATED = "This response is already rated — the record can only be appended to.";

/**
 * The 34px row under a finished response — 02-main-screens.md §2.6.
 *
 * Once per *response*, and only once its run has ended: a verdict filed on an answer still arriving
 * would be about half of it. `feedbackMeta` builds the receipt on the right from the same frames the
 * header reads, so the two cannot disagree about the run they are describing.
 */
function FeedbackRow({
  view,
  draft,
  blocked,
}: {
  view: TurnView;
  draft: FeedbackDraft | undefined;
  blocked: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [shared, setShared] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const id = view.turn.id;
  const up = draft?.verdict === "up";
  const down = draft?.verdict === "down";
  const rated = draft?.savedPath !== null && draft?.savedPath !== undefined;
  const meta = feedbackMeta(view);

  // The tick is a confirmation, not a state: it says the write landed a moment ago.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => {
      setCopied(false);
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [copied]);

  useEffect(() => {
    if (!shared) return;
    const timer = setTimeout(() => {
      setShared(false);
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [shared]);

  return (
    <div className="flex h-[34px] w-full items-center gap-[3px] pl-[35px]">
      <IconButton
        icon={ThumbsUp}
        label="Good response"
        size={24}
        tone={up ? "accent" : "muted"}
        active={up}
        aria-pressed={up}
        title={rated ? ALREADY_RATED : "Good response"}
        onClick={() => {
          rateResponse(id, "up");
        }}
      />
      <IconButton
        icon={ThumbsDown}
        label="Bad response"
        size={24}
        tone={down ? "del" : "muted"}
        active={down}
        aria-pressed={down}
        title={rated ? ALREADY_RATED : "Bad response"}
        onClick={() => {
          rateResponse(id, "down");
        }}
      />
      <IconButton
        // The glyph is the confirmation: a tick where the copy icon was, for a moment.
        icon={copied ? Check : Copy}
        label={copied ? "Copied" : "Copy response"}
        size={24}
        tone={copied ? "accent" : "muted"}
        // A response with no assistant text is nothing to copy — a run that only
        // ran commands, or one that failed before it said anything.
        disabled={view.answer.length === 0}
        title={
          view.answer.length === 0
            ? "This turn produced no text to copy."
            : "Copy this response as markdown"
        }
        onClick={() => {
          void copyText(view.answer).then(setCopied);
        }}
      />
      <IconButton
        icon={RefreshCw}
        label="Try again"
        disabled={blocked}
        size={24}
        tone="muted"
        title="Ask again, carrying this rating as context"
        onClick={() => {
          void retryTurn(id);
        }}
      />
      <IconButton
        icon={shared ? Check : Share2}
        label="Share response"
        size={24}
        tone={shareError === null ? "muted" : "del"}
        // The failure replaces the title rather than opening a dialog: the row is 34px and the reason
        // (share disabled in settings, no LAN address) is one sentence.
        title={shareError ?? SHARE_TITLE}
        disabled={view.turn.runId === null}
        onClick={() => {
          const runId = view.turn.runId;
          if (runId === null) return;
          setShareError(null);
          void shareSession(runId)
            .then(async (share) => {
              const ok = await copyText(viewerUrl(share));
              setShared(ok);
              if (!ok) setShareError("The link could not be copied to the clipboard.");
            })
            .catch((cause: unknown) => {
              setShareError(cause instanceof Error ? cause.message : String(cause));
            });
        }}
      />
      {meta.length === 0 ? null : (
        <span className="ml-auto shrink-0 font-mono text-[10.5px] text-text-3">{meta}</span>
      )}
    </div>
  );
}

/**
 * The composer a thumb opens — 02-main-screens.md §2.6.
 *
 * Local until Send, so a note typed and then dismissed with `x` is never written anywhere. Two ways
 * out that both store the rating and one that does not: "Send feedback" stores the reasons and the
 * note, "Skip" stores the verdict alone, and `x` throws the whole thing away. Skip is deliberately
 * not a cancel — the thumb was a real judgement and discarding it because the user had nothing to add
 * would lose the most common rating there is.
 *
 * The "Nothing leaves this machine" line under it is a claim about `agent_feedback_append`, which is
 * a Tauri command writing `~/.zoc-studio/feedback.jsonl` and has no network path at all.
 */
function FeedbackComposer({ view, draft }: { view: TurnView; draft: FeedbackDraft }) {
  const id = view.turn.id;
  if (draft.savedPath !== null) {
    return (
      <div className="ml-[35px] flex w-auto items-center gap-[8px] self-start rounded-[9px] border border-add bg-add-soft p-[7px_11px]">
        <CircleCheck size={13} strokeWidth={1.9} className="shrink-0 text-add" aria-hidden />
        <span className="font-ui text-[11.5px] font-semibold text-text-1">{savedNote(view)}</span>
        <span
          className="min-w-0 truncate font-mono text-[10.5px] text-text-3"
          title={draft.savedPath}
        >
          {draft.savedPath}
        </span>
      </div>
    );
  }

  return (
    <div className="ml-[35px] w-full rounded-[10px] border border-border bg-bg-1 p-[11px_13px]">
      <div className="flex w-full items-start gap-[9px]">
        <MessageSquareQuote
          size={14}
          strokeWidth={1.9}
          className="mt-[1px] shrink-0 text-accent"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <div className="font-ui text-[12px] font-semibold text-text-1">
            {draft.verdict === "up" ? "What worked about this answer?" : "What was wrong with it?"}
          </div>
          <div className="pt-[2px] font-ui text-[10.5px] text-text-3">
            Applies to this response only.
          </div>
        </div>
        <IconButton
          icon={X}
          label="Discard this rating"
          size={22}
          tone="muted"
          onClick={() => {
            dismissFeedback(id);
          }}
        />
      </div>

      <div className="flex w-full flex-wrap items-center gap-[6px] pt-[10px]">
        {FEEDBACK_REASONS.map((reason) => (
          <Chip
            key={reason}
            size="sm"
            selected={draft.reasons.includes(reason)}
            onClick={() => {
              toggleFeedbackReason(id, reason);
            }}
          >
            {reason}
          </Chip>
        ))}
      </div>

      <textarea
        value={draft.note}
        aria-label="Anything else about this response"
        placeholder="Anything else? (optional)"
        spellCheck={false}
        rows={2}
        onChange={(event) => {
          setFeedbackNote(id, event.target.value);
        }}
        className="mt-[9px] w-full resize-none rounded-[8px] border border-border bg-bg-0 p-[7px_9px] font-ui text-[12px] leading-[18px] text-text-1 outline-none placeholder:text-text-3 focus:border-accent"
      />

      {draft.error === null ? null : (
        <p role="alert" className="pt-[6px] font-ui text-[11px] leading-[17px] text-del">
          {draft.error}
        </p>
      )}

      <div className="flex w-full flex-wrap items-center gap-[8px] pt-[9px]">
        <Button
          size="sm"
          icon={Send}
          disabled={draft.sending}
          onClick={() => {
            void sendFeedback(id);
          }}
        >
          {draft.sending ? "Saving…" : "Send feedback"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={draft.sending}
          title="Store the rating on its own, without the reasons or the note"
          onClick={() => {
            void sendFeedback(id, false);
          }}
        >
          Skip
        </Button>
        <span className="ml-auto shrink-0 font-ui text-[10.5px] text-text-3">
          Nothing leaves this machine — it is written to ~/.zoc-studio/feedback.jsonl
        </span>
      </div>
    </div>
  );
}

/** The transcript's drawn measure, from `theme.css`. Shared by the dock so the two columns line up. */
const COLUMN = "mx-auto w-full max-w-[var(--w-transcript)]";

export interface AgentChatProps {
  /** §2.4. Reachable only once a `review` frame has arrived, which is what makes a diff exist. */
  onOpenReview?: () => void;
  onSubmit?: () => void;
  submitBlocked?: string | null;
  browserFiles?: boolean;
}

export function AgentChat({ onOpenReview = noop, onSubmit, submitBlocked = null, browserFiles = false }: AgentChatProps = {}) {
  const data = useAgentChat();
  const live = isLive(data);
  const now = useNow(live);
  /* One commit per frame while a run streams — `features/chat/commit-discipline.ts`, tested and unused.
   *
   * Every frame on the bus patches the store, and at R20.3's 40 parts a second that is 40 renders of the
   * whole transcript in a second. `useFrameCoalesced` holds the newest value and commits it on the next
   * animation frame, so a burst of deltas paints once; `sameItems` compares turn identity so a genuinely
   * new turn is never held back by a coalesced one. The elapsed clock keeps its own 1Hz tick either way.
   *
   * Only while live: a settled transcript changes when the user does something, and deferring that by a
   * frame would make a click feel late for no gain. */
  // Coalesce the stable source. Derived TurnViews are new objects on every render,
  // so comparing their identity would schedule another frame after every commit.
  const coalescedTurns = useFrameCoalesced(data.turns, sameItems);
  const views = turnViews({ ...data, turns: live ? coalescedTurns : data.turns }, now);
  const done = lastDone(data.turns);
  /** A run that ended, as opposed to a screen that never started one. §2.6's finished header. */
  const finished = !live && data.turns.length > 0;
  const branch = useEditorStatus().branch;
  const vram = useVramText();
  /* 05-settings-pages.md §5.3. Both are read here rather than deep in the header and the dock so the
   * screen re-renders once per change, and so the hint line and the key handler resolve the same
   * chord — `sendsOnKey` is the handler's half of it. */
  const workingPage = useWorkingPage();
  /* R1.4: a shared-session viewer may read the transcript and write nothing. One predicate beside the
   * degraded-model one, so the two refusals read the same way. */
  const readOnly = currentViewerContext().readOnly;
  const blockedReason = replyBlockedReason(
    data,
    workingPage.llamaStatus,
    readOnly,
  ) ?? submitBlocked;
  const showTokenCounts = useBoolSetting(SHOW_TOKEN_COUNTS_KEY);
  const sendChord = sendShortcutLabel(useStringSetting(SEND_WITH_KEY));
  const scroller = useRef<HTMLDivElement>(null);
  /* The draft's own state, its autosize, its popovers and its send gate are all `features/composer`'s
   * now. The attachments are the Working Page store's for both screens — `runRequestFor` reads
   * `contextFiles` from there — so this screen only forwards them. */
  const attachments = workingPage.attachments;

  /* The chat scope's two window shortcuts, from the one registry — 06-polish.md §6.2.
   *
   * Escape is bound only while a run is live, so it stays free for whatever owns it on a finished
   * screen; `useShortcuts` sees no handler for the id and lets the key through. ⌘⇧A is the design's
   * attach chord and reaches the same action the composer's `+` does.
   *
   * Enter and Shift+Enter are `where: "element"` in the registry and stay on the textarea: a window
   * listener for Enter would fire for every focused button on the screen. */
  useShortcuts("chat", {
    "chat.interrupt": live && !readOnly
      ? () => {
          void interruptRun();
        }
      : undefined,
  });

  /* 06-polish.md §6.4: "Autoscroll only when pinned within 40px of the bottom; otherwise show a 'jump to
   * latest' pill with the pending-message count."
   *
   * The earlier version scrolled unconditionally and said so: it fought a reader who had scrolled up to
   * read an earlier tool call. `pinned` is measured on the scroller's own `scroll` event — passive, so it
   * never blocks the compositor — and the pending count is the blocks that arrived while it was false.
   *
   * Counted across every turn rather than read off one list, because the transcript is rendered per turn:
   * a follow-up run's first frame has to move the scroller too.
   */
  const blockCount = views.reduce((total, view) => total + view.blocks.length, 0);
  const [pinned, setPinned] = useState(true);
  const [pending, setPending] = useState(0);
  const pinnedRef = useRef(true);
  pinnedRef.current = pinned;

  useEffect(() => {
    const el = scroller.current;
    if (el === null) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_SLACK_PX;
      setPinned(atBottom);
      if (atBottom) setPending(0);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
    };
  }, []);

  useEffect(() => {
    const el = scroller.current;
    if (el === null) return;
    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
      setPending(0);
    } else {
      setPending((count) => count + 1);
    }
  }, [blockCount]);

  const jumpToLatest = () => {
    const el = scroller.current;
    if (el === null) return;
    el.scrollTop = el.scrollHeight;
    setPinned(true);
    setPending(0);
  };

  /* Read on every render rather than stored: the measure lives in the performance buffer, `useNow`
   * already re-renders this header once a second while a run is live, and a copy in the store would be a
   * second place for the same number to be stale in. */
  /* The gate the run is blocked on, across every turn's blocks: the newest unanswered approval. The
   * transcript draws it in place; the dock below repeats it where scrolling cannot hide it. */
  const saveFailures = useConversationSaveFailures(data.sessionId);
  const [retryingSave, setRetryingSave] = useState(false);
  const followedView = data.attachedRunId
    ? views.find((view) => view.turn.runId === data.attachedRunId)
    : views.at(-1);
  const recordedRunState = lifecycleOfMessage(followedView?.turn.message)?.state;
  const observedRunState = followedView?.done
    ? (recordedRunState ?? (followedView.done.ok ? "completed" : "failed"))
    : live
      ? (recordedRunState ?? "running")
      : data.status === "interrupted"
        ? "interrupted"
        : "unavailable";
  const pendingGate = live ? pendingApproval(followedView?.blocks ?? []) : null;
  const latency = firstPartLatencyMs();
  const title = sessionTitle(data.turns);
  const meta = assistantMeta(data);
  const hint = approvalHint(data);
  const reviewable = hasReview(data.turns);
  const modelName = data.model?.label ?? data.model?.model ?? MISSING;

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-bg-0">
      <header className="flex w-full shrink-0 items-center gap-[10px] border-b border-border p-[10px_16px]">
        <Dot live={live} ok={done?.ok === true} />
        <span
          title={title}
          className="min-w-0 max-w-[420px] truncate font-ui text-[13px] font-semibold text-text-1"
        >
          {title}
        </span>
        <span className="shrink-0 font-mono text-[10.5px] text-text-3">
          {compactElapsed(runElapsedMs(data.turns, now))}
        </span>
        {showTokenCounts ? (
          <span className="shrink-0 font-mono text-[10.5px] text-text-3">
            {tokensText(data.turns)}
          </span>
        ) : null}
        {/* R20.1/R20.2's own figure: the gesture-to-first-paint interval for the turn in this window.
            `features/chat/first-part-latency.ts` sets both marks — send and the turn's first frame — and
            had nowhere to report them. Absent rather than zero on a reopened run, which had no submit in
            this window and therefore no interval. */}
        {latency === null ? null : (
          <span
            className="shrink-0 font-mono text-[10.5px] text-text-3"
            title="From pressing send to the first thing drawn for this turn."
          >
            {`first part ${String(Math.round(latency))}ms`}
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-[8px]">
          <Chip
            icon={GitBranch}
            title={
              branch === null ? "No git branch — this folder is not a repository." : `On ${branch}`
            }
          >
            {branch ?? MISSING}
          </Chip>
          {/* Drawn with a caret, inert on purpose: the run's model was frozen by
              `postAgentRun` at start, so a switcher here would change nothing about it. */}
          <Chip
            icon={Sparkles}
            tone="accent"
            menu
            disabled
            title="This run's model. A run cannot change model once it has started."
          >
            {modelName}
          </Chip>
          {finished ? (
            /* §2.6's finished header: the stop becomes the run's end state. A status glyph rather
               than a disabled stop button, because there is nothing left to stop — and `StatusGlyph`
               draws nothing at all when the transport dropped without a `done` frame, which is the
               one case where we do not know how the run ended. */
            <span
              className="inline-flex size-[26px] shrink-0 items-center justify-center"
              title={
                done === null
                  ? "The connection to this run dropped, so there is no finish to report."
                  : done.ok
                    ? "The run finished."
                    : "The run stopped early — the reason is in the transcript."
              }
            >
              <StatusGlyph status={done === null ? null : done.ok ? "done" : "failed"} />
            </span>
          ) : (
            <IconButton
              icon={CircleStop}
              label="Stop the run"
              tone="del"
              disabled={!live || data.cancelling}
              onClick={() => {
                void interruptRun();
              }}
            />
          )}
          <IconButton
            icon={GitPullRequest}
            label="Review changes"
            disabled={!reviewable}
            title={
              reviewable
                ? "Review changes"
                : "Nothing to review yet — the run has not produced a diff."
            }
            onClick={onOpenReview}
          />
        </div>
      </header>

      {/* §6.3: "the transcript is a `log` with `aria-live="polite"` that announces completed messages
          only (not every streamed token)". `aria-busy` while a run is live is what buys the second half:
          a polite region defers its announcement until the busy state clears, so a screen reader reads
          the finished turn once instead of narrating the stream. */}
      <div className="relative flex min-h-0 w-full flex-1 flex-col">
        <div
          ref={scroller}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          aria-busy={live}
          aria-label="Agent transcript"
          data-session-id={data.sessionId ?? undefined}
          data-run-id={followedView?.turn.runId ?? undefined}
          data-stream-state={data.status}
          data-run-state={observedRunState}
          data-recorded-run-state={recordedRunState}
          className="min-h-0 w-full flex-1 overflow-y-auto"
        >
          <div className={cn(COLUMN, "flex flex-col gap-[12px] p-[18px_44px]")}>
            {views.map((view) => {
              const draft = data.feedback[view.turn.id];
              return (
                // Fragment rather than a wrapper: the blocks, the feedback row and its composer are
                // all direct children of the gap-12 column, so a turn boundary is not a spacing one.
                <Fragment key={view.turn.id}>
                  {view.blocks.map((block) => (
                    <BlockView
                      key={block.id}
                      block={block}
                      meta={meta}
                      hint={
                        live && view === followedView ? hint : "Saved request · run unavailable"
                      }
                      busy={data.deciding !== null || !live || view !== followedView}
                    />
                  ))}
                  {view.turn.runId === null ? null : (
                    <Suspense fallback={null}>
                      <InferenceReceipt
                        message={view.turn.message}
                        runId={view.turn.runId}
                        sessionId={data.sessionId}
                        workspaceRoot={data.workspaceRoot}
                        pending={live && view === followedView}
                      />
                    </Suspense>
                  )}
                  {/* Only once the turn's run has ended: rating an answer still arriving would
                    file a verdict on half of it. */}
                  {view.done === null ? null : (
                    <FeedbackRow
                      view={view}
                      draft={draft}
                      blocked={!!blockedReason || data.sending || live}
                    />
                  )}
                  {draft === undefined ? null : <FeedbackComposer view={view} draft={draft} />}
                </Fragment>
              );
            })}
          </div>
        </div>

        {/* §6.4's pill. Absolute inside the transcript's own wrapper so it floats over the last rows
          rather than pushing the composer; hidden while pinned, because then there is nothing behind. */}
        {pinned || pending === 0 ? null : (
          <button
            type="button"
            onClick={jumpToLatest}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 flex-row items-center gap-1.5 rounded-full border border-border-2 bg-bg-2 px-3 py-1.5 font-ui text-[11px] text-text-1 shadow-2xl transition-colors duration-fast ease-out hover:border-accent"
          >
            <ArrowDown size={12} strokeWidth={2} aria-hidden />
            {`${String(pending)} new ${pending === 1 ? "message" : "messages"}`}
          </button>
        )}
      </div>

      <div className="w-full shrink-0 border-t border-border bg-bg-0 px-4 pb-4 pt-3 lg:px-[44px]">
        <div className={cn(COLUMN, "flex flex-col gap-[8px]")}>
          {/* R11.8's dock. A pending approval is what pauses the run, and inline in the transcript it
              scrolls out of view — so the question is repeated here, outside the scroll container, with
              the same two answers and a control that puts focus on the card itself. `dock-handle.ts`
              owns both halves of that: the dom id, and the focus move. */}
          {pendingGate === null || readOnly ? null : (
            <div
              id={PERMISSION_DOCK_ID}
              role="group"
              aria-label="Approval required"
              tabIndex={-1}
              className="flex w-full flex-row items-center gap-[9px] rounded-[9px] border border-warn bg-warn-soft p-[8px_12px]"
            >
              <ShieldAlert size={14} strokeWidth={1.9} className="shrink-0 text-warn" aria-hidden />
              <span
                className="min-w-0 flex-1 truncate font-ui text-[11.5px] text-text-1"
                title={pendingGate.prompt}
              >
                {pendingGate.prompt}
              </span>
              <Button
                size="sm"
                disabled={data.deciding !== null || !!pendingGate.proposalId}
                title={
                  pendingGate.proposalId
                    ? "Select and apply hunks in the proposal review."
                    : undefined
                }
                onClick={() => {
                  void decideApproval(pendingGate.id, "approve");
                }}
              >
                Allow once
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={data.deciding !== null}
                onClick={() => {
                  void decideApproval(pendingGate.id, "reject");
                }}
              >
                Deny
              </Button>
              <Button
                size="sm"
                variant="ghost"
                title="Move focus to the request in the transcript"
                onClick={() => {
                  /* The transcript, not the dock: `focusRequest` finds `[data-zoc-permission-row]`
                     *inside* the element it is given, and the request row is the card in the log. The dock
                     is where the user is; the card is where they are going. */
                  focusRequest(scroller.current);
                }}
              >
                Review
              </Button>
            </div>
          )}

          {data.error === null ? null : (
            <p
              role="alert"
              aria-label="Run connection failure"
              className="w-full font-ui text-[11.5px] leading-[17px] text-del"
            >
              {data.error}
            </p>
          )}

          {data.restoration ? (
            <div
              role={data.restoration.status === "loading" ? "status" : "alert"}
              aria-label="Session restoration"
              data-session-id={data.restoration.sessionId}
              data-restore-state={data.restoration.status}
              data-restore-attempt={data.restoration.attempt}
              className="rounded-md border border-warn p-3 font-ui text-[11.5px] text-text-1"
            >
              <p>{data.restoration.message}</p>
              <p>
                Current messages and local input are retained. Sending and draft saving are paused.
              </p>
              {data.restoration.status === "unavailable" ? (
                <Button
                  size="sm"
                  onClick={() => {
                    const target = data.restoration;
                    if (target)
                      void reopenAgentChatSession(target.sessionId, target.preferredRunId);
                  }}
                >
                  Retry restore
                </Button>
              ) : null}
            </div>
          ) : null}
          {data.historyWarning ? (
            <div
              role="alert"
              aria-label="Session history notice"
              data-session-id={data.sessionId ?? undefined}
              data-recovery-state={data.backupRecovered ? "backup" : "partial"}
              data-backup-name={data.backupName ?? undefined}
              className="font-ui text-[11.5px] text-warn"
            >
              {data.historyWarning}
            </div>
          ) : null}

          {saveFailures.length === 0 ? null : (
            <div
              role="alert"
              className="flex items-center gap-3 rounded-md border border-warn p-3 font-ui text-[11.5px] text-text-1"
            >
              <span className="min-w-0 flex-1">
                {saveFailures.map((failure) => failure.message).join(" ")} Unsaved content is
                retained for retry.
              </span>
              <Button
                size="sm"
                disabled={retryingSave || !!data.restoration}
                onClick={() => {
                  if (!data.sessionId) return;
                  setRetryingSave(true);
                  void retryConversationSaves(data.sessionId)
                    .catch(() => undefined)
                    .finally(() => setRetryingSave(false));
                }}
              >
                {retryingSave ? "Saving…" : "Retry save"}
              </Button>
            </div>
          )}

          <Composer
            value={data.reply}
            onChange={setReply}
            onSubmit={onSubmit ?? (() => void sendReply())}
            onAttach={(paths) => void attachReplyFiles(paths)}
            browserFiles={browserFiles}
            readOnly={readOnly}
            attachments={attachments}
            onRemoveAttachment={removeReplyAttachment}
            mode={data.mode}
            onModeChange={(mode) => {
              // The next turn's mode. This run's is frozen — `postAgentRun` snapshotted it — which is
              // why the chip changes what happens next rather than what is happening.
              patchAgentChat({ mode, error: null });
            }}
            approvals={data.approvals}
            workspaceRoot={data.workspaceRoot}
            live={live}
            queued={data.queued.length}
            queuedText={data.queued.join("\n\n")}
            sending={data.sending}
            blocked={blockedReason}
            sendTitle={`${sendChord} to send`}
            /* §2.6: the placeholder changes with the run, because what the box does changes with it.
               A reply while a run is live is steered into the loop when the Gateway takes a steer and
               queued for the next turn when it does not, so the label says "steer" either way. */
            ariaLabel={
              finished ? "Ask a follow-up, or start a new task" : "Steer the agent, or add context"
            }
            placeholder={
              finished
                ? "Ask a follow-up, or start a new task…"
                : "Steer the agent, or add context…"
            }
            hint={
              <>
                <span className="min-w-0 truncate font-ui text-[10.5px] text-text-3">
                  {finished
                    ? `${sendChord} starts the next turn · Shift+Enter for a new line`
                    : `${sendChord} sends into the run · Esc interrupts it`}
                </span>
                <span className="ml-auto shrink-0 font-mono text-[10.5px] text-text-3">
                  {`${contextText(data.turns)} · ${vram ?? MISSING} VRAM`}
                </span>
              </>
            }
          />
        </div>
      </div>
    </div>
  );
}
