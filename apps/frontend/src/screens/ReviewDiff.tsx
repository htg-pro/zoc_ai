/**
 * Review Diff — 02-main-screens.md §2.4, frame 04 of the export.
 *
 * A pure render over `review-store.ts`. The queue is the run's own `review` frame, not a git status
 * read: an isolated run's edits are in a worktree the index has never seen, so `git status` would show
 * nothing at all here. Every write goes through `review-actions.ts`, and there is exactly one write
 * that leaves this process — the decision the gateway is blocked on.
 *
 * ## Reused rather than rebuilt
 *
 * | Need | Reused |
 * |---|---|
 * | portal, focus trap, focus restore, Esc | `@radix-ui/react-dialog`, already a dependency |
 * | 5k-line body under 100ms | `@tanstack/react-virtual`, already a dependency |
 * | hunks with line numbers | `parseUnifiedDiff` from `lib/diff-utils.ts` |
 * | Unified │ Split | the `Segmented` primitive, with no `accentValue` — neither is "the good one" |
 *
 * The acceptance criterion "popup traps focus, restores it on close" is Radix's contract, not a
 * hand-rolled key handler: `Dialog.Content` mounts a `FocusScope` with `trapped` and returns focus to
 * the trigger on unmount. Writing that here would be sixty lines to reimplement, worse.
 *
 * ## Split view has no scroll listener, by construction
 *
 * "Split view keeps both panes scroll-synced" is satisfied by there being one scroller: split is a
 * four-column grid inside the same scrolling element as unified, so the panes cannot desync. What it
 * does *not* do is pair a deletion with its replacement on the same visual row — a `del` occupies the
 * left pane, the `add` that follows it the right, in the order the diff already gives them.
 *
 * ## The drawing's per-hunk actions are not here at all
 *
 * "Keep hunk / Revert hunk" were drawn on the hunk header, disabled, with a title explaining that the
 * decision carries `accepted_paths` and the gateway copies whole files. They are gone now, for the reason
 * the rest of the shell drops a control it cannot honour: a disabled button beside a working one reads as
 * a feature that is broken rather than one that does not exist, and the hunk band is the wrong place to
 * explain a protocol. The reason lives in `review-store.ts`'s header, where the decision shape is
 * documented, and the band keeps what it can honestly carry — the range and the file's own counts.
 *
 * Making them real is a protocol change, not a wiring one: `POST /v1/agent/decision` would need a field
 * for partial acceptance and `_copy_review_paths` would have to apply a filtered patch instead of copying
 * whole file bytes, inside the transaction that currently guarantees all-or-nothing. `features/chat/review/
 * hunk-selection.ts` already models the selection for the *other* review path — the runtime's
 * `workspace_apply_hunks`, which the deleted plan card drove — and that is where it belongs.
 */

import * as Dialog from "@radix-ui/react-dialog";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  FileCode,
  GitCompare,
  GitPullRequest,
  Maximize2,
  Minimize2,
  Undo2,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, type KeyboardEvent } from "react";

import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Segmented } from "@/components/ui/Segmented";
import { useShortcuts } from "@/keyboard/shortcuts";
import { cn } from "@/lib/utils";
import { MISSING } from "@/screens/overview-loader";
import {
  closeDiff,
  keepAllFiles,
  keepFile,
  moveSelection,
  nextFile,
  openDiff,
  revertFile,
  selectRow,
  setView,
  submitReview,
  toggleMaximized,
} from "@/screens/review-actions";
import {
  acceptedPaths,
  diffRows,
  fileBadge,
  fileDirectory,
  filePosition,
  fileSubtitle,
  keepAllLabel,
  languageOf,
  lineEnding,
  nextFileLabel,
  queueSummary,
  rowState,
  runLabel,
  useReview,
  type DiffRow,
  type DiffView,
  type ReviewData,
  type ReviewValidation,
  type RowState,
} from "@/screens/review-store";

/** Above this many rows the body virtualizes. Below it, everything renders — see `DiffBody`. */
const VIRTUALIZE_ABOVE = 400;

/** Row height at mono 11.5px / 1.6, which is what the virtualizer estimates from. */
const ROW_H = 19;

const STATE_TONE: Record<RowState, string> = {
  open: "text-accent",
  reviewed: "text-add",
  reverted: "text-del",
  pending: "text-text-3",
};

const noop = () => {
  /* the caller owns routing */
};

export interface ReviewDiffProps {
  /**
   * Where a settled review goes. §2.3, because the run is still open: the gateway resumes the
   * pipeline the moment the decision lands and reports what it wrote on its own `done` frame, which
   * is a transcript event. Staying here would leave the user watching a queue that is finished.
   */
  onSettled?: () => void;
}

export function ReviewDiff({ onSettled = noop }: ReviewDiffProps = {}) {
  const data = useReview();
  const selected = data.files[data.selected];
  const kept = acceptedPaths(data.files, data.verdicts);
  const answered = data.settled !== null;

  const decide = (intent: "apply" | "discard") => {
    void submitReview(intent).then((ok) => {
      if (ok) onSettled();
    });
  };

  /* `j`/`k`/Enter/`a`/`x` — on the list, not the window.
   *
   * Scoped so the popup's own keys and the terminal dock below keep theirs: a window handler would
   * make `x` revert a file while the user was typing in the dock. */
  /* The review scope, from the one registry — 06-polish.md §6.2: "j/k move selection, Enter open diff,
   * a keep file, x revert file" — §6.2 words them per hunk and the registry binds them per file, which is
   * the same reason the band has no buttons. The four bare letters are window-scoped, so they work wherever focus
   * is on this screen, and `useShortcuts` ignores them while focus is in a text field.
   *
   * Enter stays on the queue container below: a window listener would also fire while a Keep or Revert
   * button has focus and open the row behind the click the user just made. */
  useShortcuts("review", {
    "review.next": () => {
      moveSelection(1);
    },
    "review.prev": () => {
      moveSelection(-1);
    },
    "review.keep": () => {
      const path = data.files[data.selected]?.path;
      if (path !== undefined) keepFile(path);
    },
    "review.revert": () => {
      const path = data.files[data.selected]?.path;
      if (path !== undefined) revertFile(path);
    },
  });

  /** The queue's own keys: Enter opens, and the arrows are the list's roving navigation. */
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown") moveSelection(1);
    else if (event.key === "ArrowUp") moveSelection(-1);
    else if (event.key === "Enter") openDiff();
    else return;
    event.preventDefault();
  };

  // Keep the selection reachable as `j`/`k` walk past the edge of the scroller. By id rather than a
  // ref map: the rows are keyed by path already, so there is nothing to keep in sync.
  useEffect(() => {
    if (selected === undefined) return;
    document.getElementById(`review-row-${selected.path}`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-bg-0">
      <header className="flex h-[44px] w-full shrink-0 items-center gap-[10px] border-b border-border bg-bg-1 px-[16px]">
        <GitPullRequest className="size-[14px] shrink-0 text-accent" aria-hidden />
        <span className="shrink-0 font-ui text-[12.5px] font-medium text-text-0">Review queue</span>
        <span className="shrink-0 font-mono text-[11px] text-text-3">
          {queueSummary(data.files)}
        </span>
        <span className="ml-auto shrink-0 font-mono text-[11px] text-text-3">
          {runLabel(data.runId, data.model)}
        </span>
        {/* Not in the drawing, and the screen cannot work without it: the run is blocked inside
            `_review_and_maybe_apply` until one decision arrives, and the export draws no control that
            sends one. Retired once answered, because the gateway's waiter is a one-shot. */}
        <Button
          size="sm"
          variant="secondary"
          disabled={answered || data.submitting}
          title={
            answered
              ? `This review was already answered: ${data.settled ?? ""}.`
              : "Leave every file in the worktree and let the run finish."
          }
          onClick={() => {
            decide("discard");
          }}
        >
          Discard all
        </Button>
        <Button
          size="sm"
          disabled={answered || data.submitting || kept.length === 0}
          title={
            kept.length === 0
              ? "Keep at least one file first — nothing is applied until you do."
              : `Copy ${String(kept.length)} reviewed ${kept.length === 1 ? "file" : "files"} into your workspace.`
          }
          onClick={() => {
            decide("apply");
          }}
        >
          {`Apply ${String(kept.length)}`}
        </Button>
      </header>

      {data.error !== null && (
        <div
          role="alert"
          className="shrink-0 border-b border-del bg-del-soft px-[16px] py-[8px] font-ui text-[11.5px] text-del"
        >
          {data.error}
        </div>
      )}
      {answered && (
        <div className="shrink-0 border-b border-border bg-bg-2 px-[16px] py-[8px] font-ui text-[11.5px] text-text-2">
          {data.settled === "apply"
            ? `Applied ${String(kept.length)} ${kept.length === 1 ? "file" : "files"}. The run reports the result on its own summary.`
            : "Discarded. Your workspace was left unchanged."}
        </div>
      )}

      {data.validation !== null && <ValidationStrip validation={data.validation} />}

      {data.files.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-[16px] text-center font-ui text-[12px] text-text-3">
          No run is waiting for a review. A run started with “New worktree” pauses here when it has
          changes to show.
        </div>
      ) : (
        <div
          role="listbox"
          tabIndex={0}
          aria-label="Files to review"
          aria-activedescendant={selected === undefined ? undefined : `review-row-${selected.path}`}
          onKeyDown={onKey}
          className="flex min-h-0 w-full flex-1 flex-col gap-[6px] overflow-y-auto p-[18px_16px] outline-none focus-visible:ring-1 focus-visible:ring-accent"
        >
          {data.files.map((file, index) => (
            <QueueRow key={file.path} data={data} index={index} />
          ))}
        </div>
      )}

      {data.open && selected !== undefined ? (
        /* The boundary is here rather than inside `DiffPopup`, because it must mount *empty*: §6.4's
         * lazy popup suspends on first open, and a boundary that already has content on screen when a
         * synchronous store update suspends it is the violation `screens/lazy.ts` documents — the one no
         * error boundary can catch. Nothing is mounted under this one until the diff opens, so React
         * shows the `null` fallback instead of throwing. */
        <Suspense fallback={null}>
          <DiffPopup data={data} onDecide={decide} />
        </Suspense>
      ) : null}
    </div>
  );
}

/** One 38px queue row. `option` rather than `button`, because the list is the widget. */
function QueueRow({ data, index }: { data: ReviewData; index: number }) {
  const file = data.files[index];
  if (file === undefined) return null;
  const state = rowState(index, data);
  const isSelected = index === data.selected;
  const dir = fileDirectory(file.path);

  return (
    <div
      id={`review-row-${file.path}`}
      role="option"
      aria-selected={isSelected}
      onClick={() => {
        selectRow(index);
      }}
      onDoubleClick={() => {
        openDiff(index);
      }}
      className={cn(
        "flex h-[38px] w-full shrink-0 cursor-pointer items-center gap-[10px] rounded-control px-[12px]",
        isSelected
          ? "border-l-2 border-l-accent bg-bg-3 outline outline-1 -outline-offset-1 outline-border-2"
          : "bg-bg-1 outline outline-1 -outline-offset-1 outline-border hover:bg-bg-2",
      )}
    >
      <FileCode className="size-[13px] shrink-0 text-text-2" aria-hidden />
      <span className="shrink-0 font-mono text-[11.5px] text-text-1">
        {file.path.split("/").pop()}
      </span>
      {dir !== "" && <span className="truncate font-mono text-[10.5px] text-text-3">{dir}</span>}
      <span className="ml-auto shrink-0 font-mono text-[10.5px]">
        <span className="text-add">{`+${String(file.adds)}`}</span>{" "}
        <span className="text-del">{`−${String(file.dels)}`}</span>
      </span>
      <span className={cn("w-[62px] shrink-0 text-right font-mono text-[10px]", STATE_TONE[state])}>
        {state}
      </span>
    </div>
  );
}

/**
 * The run's own gate results, from `ReviewEvent.validation`.
 *
 * Not in the drawing, and a real producer: `_emit_review` carries `typecheck`/`build`/`tests`, and a
 * failing gate is the single most useful thing to know before keeping a file. `skipped` reads as
 * `MISSING` rather than as a pass, because a check that did not run has no result.
 */
function ValidationStrip({ validation }: { validation: ReviewValidation }) {
  const checks = [
    ["typecheck", validation.typecheck],
    ["build", validation.build],
    ["tests", validation.tests],
  ] as const;
  return (
    <div className="flex h-[30px] shrink-0 items-center gap-[14px] border-b border-border bg-bg-1 px-[16px] font-mono text-[10.5px]">
      {checks.map(([name, check]) => (
        <span key={name} className="flex items-center gap-[5px] text-text-3">
          {name}
          <span className={CHECK_TONE[check.status]} title={check.output ?? undefined}>
            {check.status === "skipped" ? MISSING : check.status}
          </span>
        </span>
      ))}
    </div>
  );
}

const CHECK_TONE: Record<ReviewValidation["typecheck"]["status"], string> = {
  pass: "text-add",
  fail: "text-del",
  running: "text-warn",
  skipped: "text-text-3",
};

/* §6.4's "Startup" list — "lazy-load the Settings popup, Code/Diff popup and Activity chart" — and the
 * one entry that was not honoured. `AppShell` imports this module with `lazy()`; a **static** import here
 * defeated both sites, because Rollup keeps a module in the initial chunk if any importer is static. The
 * build said so on every run: "dynamically imported by AppShell but also statically imported by
 * ReviewDiff, dynamic import will not move module into another chunk". Same binding shape as the shell's,
 * so the two lazy sites resolve one chunk between them. */
const CodePopup = lazy(() =>
  import("@/components/CodePopup").then((m) => ({ default: m.CodePopup })),
);

/**
 * The 1260×801 diff popup — `CodePopup`'s `mode="diff"`, which owns the portal, backdrop, focus trap,
 * Esc and focus restore for both this and §2.7's file preview.
 *
 * `onOpenChange` is the only close path, which is why `closeDiff` is not also wired to the X twice.
 * The header's file name is a plain `span`: the dialog's accessible name is the full path, set once by
 * `CodePopup`, and a second `Dialog.Title` here would duplicate Radix's title id in the DOM.
 */function DiffPopup({
  data,
  onDecide,
}: {
  data: ReviewData;
  onDecide: (intent: "apply" | "discard") => void;
}) {
  const file = data.files[data.selected];
  if (file === undefined) return null;
  const answered = data.settled !== null;

  return (
    <CodePopup
      mode="diff"
      open
      maximized={data.maximized}
      title={`Diff: ${file.path}`}
      onOpenChange={(next) => {
        if (!next) closeDiff();
      }}
    >
      <header className="flex h-[44px] shrink-0 items-center gap-[10px] border-b border-border px-[14px]">
        <GitCompare className="size-[14px] shrink-0 text-accent" aria-hidden />
        <span className="shrink-0 font-ui text-[12.5px] font-medium text-text-0">
          {file.path.split("/").pop()}
        </span>
        <span className="truncate font-mono text-[11px] text-text-3">{fileSubtitle(file)}</span>
        <span
          title={
            data.drifted.includes(file.path)
              ? "This file changed in your workspace after the run proposed these edits (R12.7). Keeping it overwrites what is on disk now."
              : "Lines added and removed by this proposal."
          }
          className={cn(
            "shrink-0 rounded-chip bg-bg-3 px-[6px] py-[2px] font-mono text-[10.5px]",
            data.drifted.includes(file.path) ? "text-warn" : "text-text-2",
          )}
        >
          {fileBadge(file, data.drifted)}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-[6px]">
          <IconButton
            icon={data.maximized ? Minimize2 : Maximize2}
            label={data.maximized ? "Restore the popup size" : "Maximize the popup"}
            onClick={toggleMaximized}
          />
          <Dialog.Close asChild>
            <IconButton icon={X} label="Close the diff" />
          </Dialog.Close>
        </div>
      </header>

      <div className="flex h-[38px] shrink-0 items-center gap-[10px] border-b border-border bg-bg-2 px-[14px]">
        <FileCode className="size-[13px] shrink-0 text-text-2" aria-hidden />
        <span className="truncate font-mono text-[11px] text-text-2">{file.path}</span>
        <span className="shrink-0 font-mono text-[11px] text-add">{`+${String(file.adds)}`}</span>
        <span className="shrink-0 font-mono text-[11px] text-del">{`−${String(file.dels)}`}</span>
        <div className="ml-auto flex shrink-0 items-center gap-[8px]">
          <Segmented<DiffView>
            label="Diff layout"
            size="sm"
            value={data.view}
            onChange={setView}
            options={[
              { value: "unified", label: "Unified" },
              { value: "split", label: "Split" },
            ]}
          />
          <Button
            size="sm"
            variant="secondary"
            icon={Check}
            disabled={answered}
            title="Include this file in the changes the gateway copies into your workspace."
            onClick={() => {
              keepFile(file.path);
            }}
          >
            Keep file
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={Undo2}
            disabled={answered}
            title="Leave this file behind in the worktree. Nothing is written either way until you answer the review."
            onClick={() => {
              revertFile(file.path);
            }}
          >
            Revert
          </Button>
        </div>
      </div>

      <DiffBody diff={file.diff} view={data.view} />

      <div className="flex h-[44px] shrink-0 items-center gap-[10px] border-t border-border px-[14px]">
        <span className="shrink-0 font-mono text-[11px] text-text-2">
          {filePosition(data.selected, data.files.length)}
        </span>
        <span className="shrink-0 font-mono text-[11px] text-text-3">
          {nextFileLabel(data.files, data.selected) ?? ""}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-[6px]">
          <IconButton
            icon={ChevronUp}
            label="Previous file"
            disabled={data.selected === 0}
            onClick={() => {
              moveSelection(-1);
            }}
          />
          <IconButton
            icon={ChevronDown}
            label="Next file"
            disabled={data.selected >= data.files.length - 1}
            onClick={nextFile}
          />
          <Button
            size="sm"
            icon={CheckCheck}
            disabled={answered || data.submitting}
            title="Keep every file in this review and answer the run's review gate now."
            onClick={() => {
              keepAllFiles();
              onDecide("apply");
            }}
          >
            {keepAllLabel(data.files.length)}
          </Button>
        </div>
      </div>

      <footer className="flex h-[27px] shrink-0 items-center gap-[14px] border-t border-border bg-bg-2 px-[14px] font-mono text-[10.5px] text-text-3">
        <span>{languageOf(file.path)}</span>
        <span className="ml-auto">{lineEnding(file.diff)}</span>
        {/* A constant, and a true one: the gateway decoded these bytes as UTF-8 to produce a
                unified diff at all, so anything else would not have reached this screen. */}
        <span>UTF-8</span>
      </footer>
    </CodePopup>
  );
}

/**
 * The diff body: one scroller, virtualized above `VIRTUALIZE_ABOVE` rows.
 *
 * ponytail: two render paths rather than always virtualizing, because a virtualizer measures its
 * scroll element and jsdom reports every element as 0×0 — always-on would make the body untestable
 * and every small diff empty in a test. The threshold is well above any hand-written case and well
 * below the 5k-line acceptance, so both paths are the real one for their size.
 */
function DiffBody({ diff, view }: { diff: string; view: DiffView }) {
  const rows = useMemo(() => diffRows(diff), [diff]);
  const scroller = useRef<HTMLDivElement>(null);
  const virtualized = rows.length > VIRTUALIZE_ABOVE;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_H,
    overscan: 24,
  });

  const visible = virtualized
    ? virtualizer.getVirtualItems().map((item) => ({ index: item.index, start: item.start }))
    : rows.map((_, index) => ({ index, start: 0 }));

  return (
    <div
      ref={scroller}
      className="min-h-0 w-full flex-1 overflow-auto bg-bg-1 font-mono text-[11.5px] leading-[1.6]"
    >
      <div
        style={
          virtualized ? { height: virtualizer.getTotalSize(), position: "relative" } : undefined
        }
      >
        {visible.map(({ index, start }) => {
          const row = rows[index];
          if (row === undefined) return null;
          return (
            <div
              key={index}
              style={
                virtualized
                  ? {
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${String(start)}px)`,
                    }
                  : undefined
              }
            >
              {row.kind === "hunk" ? (
                <HunkHeader header={row.header} />
              ) : (
                <DiffLineRow row={row} view={view} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * A hunk band: the range, and nothing that pretends to act on it.
 *
 * The drawing puts "Keep hunk / Revert hunk" here on hover. Both were rendered disabled with the
 * protocol reason in a `title`; they are gone, because a control that can never work is worse than an
 * absent one — see the module header for what would have to change first.
 */
function HunkHeader({ header }: { header: string }) {
  return (
    <div className="flex h-[19px] items-center gap-[8px] bg-bg-3 px-[10px] text-text-3">
      <span className="truncate">{header}</span>
    </div>
  );
}

const GUTTER = "w-[44px] shrink-0 select-none px-[6px] text-right text-text-3";

function DiffLineRow({ row, view }: { row: Extract<DiffRow, { kind: "line" }>; view: DiffView }) {
  const { kind, text, oldNum, newNum } = row.line;
  const tint =
    kind === "add"
      ? "bg-diff-add border-l-2 border-l-add"
      : kind === "del"
        ? "bg-diff-del border-l-2 border-l-del"
        : "border-l-2 border-l-transparent";

  if (view === "split") {
    return (
      <div className={cn("flex h-[19px] items-stretch", tint)}>
        <span className={GUTTER}>{kind === "add" ? "" : (oldNum ?? "")}</span>
        <span className="min-w-0 flex-1 whitespace-pre overflow-hidden px-[8px] text-text-1">
          {kind === "add" ? "" : text}
        </span>
        <span className={cn(GUTTER, "border-l border-border")}>
          {kind === "del" ? "" : (newNum ?? "")}
        </span>
        <span className="min-w-0 flex-1 whitespace-pre overflow-hidden px-[8px] text-text-1">
          {kind === "del" ? "" : text}
        </span>
      </div>
    );
  }

  return (
    <div className={cn("flex h-[19px] items-stretch", tint)}>
      <span className={GUTTER}>{kind === "add" ? "" : (oldNum ?? "")}</span>
      <span className={GUTTER}>{kind === "del" ? "" : (newNum ?? "")}</span>
      <span className="w-[12px] shrink-0 select-none text-center text-text-3">
        {kind === "add" ? "+" : kind === "del" ? "-" : ""}
      </span>
      <span className="min-w-0 flex-1 whitespace-pre overflow-hidden px-[4px] text-text-1">
        {text}
      </span>
    </div>
  );
}
