/**
 * Activity & Runs — 02-main-screens.md §2.5.
 *
 * A pure render over `activity-store`. Every string it draws comes from a derivation in that module,
 * and every derivation there is a claim about the diary — so the reasons this screen departs from the
 * export live in the store's header, next to the code that makes the departure.
 *
 * Three things are worth knowing before reading this file:
 *
 * **The whole body is one `AsyncBoundary`.** The KPIs, the chart and the table are three views of one
 * read, so they succeed and fail together. Splitting them would draw an empty chart under an error
 * card and invite the reader to believe the flat bars.
 *
 * **The table is virtualized above `VIRTUALIZE_ABOVE` rows and not below it.** Same reason as §2.4's
 * diff body: jsdom reports every element as 0×0, so an always-on virtualizer measures a zero-height
 * scroller and renders nothing, which would make the table untestable. The threshold sits far above
 * any hand-written case and far below the 1000-row acceptance, so both paths are the real one for
 * their size. `aria-rowcount` reports the full list rather than the window, so a screen reader is not
 * told the table is 20 rows long.
 *
 * **The row's `chevron-right` is drawn inert.** `GET /v1/agent/diary?runId=` exists and would return
 * the run's events, but turning those raw JSONL objects back into a transcript needs a validating
 * parser for the whole `AgentEvent` union that nothing in this app has yet — so the control says that
 * rather than pretending. Same treatment §2.4 gives "Keep hunk".
 * ponytail: inert marker, not a button. Wire it when a diary→`AgentEvent` parser exists; the seed is
 * then `openTurn` + `bindTurnRun` + one `appendTurnEvent` per parsed frame.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Calendar,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  Download,
  Hash,
  History,
  Timer,
  TrendingUp,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useRef, useState } from "react";
import { TaskBoard } from "@/features/tasks/TaskBoard";

import { AsyncBoundary } from "@/components/ui/AsyncBoundary";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { EmptyState } from "@/components/ui/EmptyState";
import { SkeletonRows, SkeletonTile } from "@/components/ui/Skeleton";
import { StatTile } from "@/components/ui/StatTile";
import { cn } from "@/lib/utils";
import type { AgentRunSummary } from "@/lib/workspace-services-client";
import {
  cycleRange,
  exportCsv,
  loadActivity,
  setFilter,
  toggleSort,
} from "@/screens/activity-actions";
import {
  filesText,
  kpis,
  loadedLabel,
  modelText,
  patchActivity,
  relativeWhen,
  runRef,
  runsPerDay,
  STATUS_PILL,
  tokensPerSecond,
  useActivity,
  visibleRuns,
  type DayBucket,
  type Kpi,
  type RunFilter,
} from "@/screens/activity-store";
import { compactCount } from "@/lib/format-elapsed";
import { durationText, startOfToday } from "@/screens/overview-loader";

/** The export's KPI glyphs, minus the two that would be direction claims. See the store's header. */
const KPI_ICON: Record<Kpi["id"], LucideIcon> = {
  runs: TrendingUp,
  success: CircleCheck,
  median: Timer,
  runtime: Zap,
};

/** The export's four chips, in its order. */
const FILTERS: readonly { id: RunFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "completed", label: "Completed" },
  { id: "failed", label: "Failed" },
  { id: "cancelled", label: "Cancelled" },
];

type SegmentKey = "completed" | "failed" | "cancelled" | "open";

const SEGMENT: Record<SegmentKey, { label: string; bar: string }> = {
  completed: { label: "Completed", bar: "bg-accent" },
  failed: { label: "Failed", bar: "bg-del" },
  cancelled: { label: "Cancelled", bar: "bg-text-3" },
  open: { label: "In progress", bar: "bg-warn" },
};

/** Legend order is the export's. */
const LEGEND: readonly SegmentKey[] = ["completed", "failed", "cancelled", "open"];

/** Stack order is top-down, completed at the base — also the export's. */
const STACK: readonly SegmentKey[] = ["failed", "cancelled", "open", "completed"];

/** Column widths, from the export's header row. SESSION is the flexible one. */
const COL = {
  status: "w-[118px]",
  model: "w-[108px]",
  duration: "w-[86px]",
  files: "w-[62px]",
  tokens: "w-[84px]",
  rate: "w-[74px]",
  when: "w-[96px]",
};

const ROW_H = 51;
const VIRTUALIZE_ABOVE = 200;

export interface ActivityProps {
  /** Injected in tests so relative dates and day buckets are deterministic. */
  now?: number;
  /**
   * Open a past run in §2.3.
   *
   * The row's chevron was inert with a title saying a reopened run needs its transcript rebuilt from
   * the diary. That is exactly what `reopenAgentChat` does — `GET /v1/agent/diary?runId=…` — so the
   * chevron is a control now. `App` owns the routing, as it does for every other screen's destinations.
   */
  onOpenRun?: (runId: string, title: string) => void;
  onOpenSession?: (sessionId: string, runId?: string) => void;
}

export function Activity({ now = Date.now(), onOpenRun, onOpenSession }: ActivityProps = {}) {
  const [tasksVisible, setTasksVisible] = useState(false);
  const data = useActivity();
  const rows = visibleRuns(data, now);
  const tiles = kpis(data, now);
  const days = runsPerDay(data.runs, data.range, now);
  if (tasksVisible) return <div className="flex h-full flex-col overflow-hidden"><div className="border-b border-border px-6 py-3"><Button variant="secondary" onClick={() => setTasksVisible(false)}>Back to activity</Button></div><TaskBoard onOpenSession={onOpenSession} /></div>;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex h-[75.5px] shrink-0 flex-row items-center gap-3 border-b border-border px-8 py-[18px]">
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <h1 className="font-ui text-[19px] font-semibold leading-[normal] text-text-1">
            Activity
          </h1>
          {/* The export says "and what your GPU spent on it". There is no GPU producer, so this
              names what the diary actually records — see the store's header. */}
          <p className="truncate font-ui text-[11.5px] text-text-3">
            Every agent run this workspace recorded, and what it spent in wall time and tokens.
          </p>
        </div>
        {/* Search over the rows in view, by `lib/session-query`'s own rule — the module was written for a
            Sessions screen that the rebuild replaced with this one, and its records carry the title and
            model this searches on. */}
        <input
          value={data.search}
          onChange={(event) => {
            patchActivity({ search: event.target.value });
          }}
          aria-label="Search runs"
          placeholder="Search runs"
          className="h-[26px] w-[190px] shrink-0 rounded-chip border border-border bg-bg-2 px-[9px] font-ui text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus:border-accent"
        />
        <Chip
          icon={Calendar}
          menu
          size="sm"
          onClick={cycleRange}
          title="Cycle the window this screen covers: 7, 14 or 30 days"
        >
          {`Last ${String(data.range)} days`}
        </Chip>
        <Button
          variant="secondary"
          icon={Download}
          onClick={() => void exportCsv(now)}
          title={
            data.exported === null
              ? "Write the rows in view to zoc-activity.csv in your workspace"
              : `Last written to ${data.exported}`
          }
        >
          Export CSV
        </Button>
        <Button variant="secondary" onClick={() => setTasksVisible(true)}>Task board</Button>
      </header>

      <AsyncBoundary
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        loading={data.loading}
        error={data.error === null ? null : { cause: data.error }}
        onRetry={() => void loadActivity()}
        empty={data.runs !== null && data.runs.length === 0}
        skeleton={<BodySkeleton />}
        emptyState={
          <div className="m-8 flex flex-1 rounded-[11px] border border-border bg-bg-1">
            <EmptyState
              icon={History}
              title="No runs recorded here yet"
              hint="Every agent run in this workspace is written to .zocai/session_diary.jsonl, and this screen is that file folded up. Finish a run and it shows up with its duration, files and token count."
            />
          </div>
        }
      >
        <div className="flex shrink-0 flex-row items-start gap-[14px] px-8 pt-5">
          {tiles.map((tile) => (
            <StatTile
              key={tile.id}
              label={tile.label}
              value={tile.value}
              delta={tile.delta}
              deltaIcon={KPI_ICON[tile.id]}
              deltaTone={tile.muted ? "muted" : "accent"}
            />
          ))}
        </div>

        <div className="shrink-0 px-8 pt-4">
          <Plot days={days} now={now} />
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-[10px] p-[20px_32px]">
          <div className="flex shrink-0 flex-row items-center gap-[10px]">
            <h2 className="font-ui text-[12.5px] font-semibold text-text-1">Recent runs</h2>
            <p className="flex-1 font-ui text-[11px] text-text-3">
              {loadedLabel(rows.length, data.runs)}
            </p>
            {FILTERS.map((filter) => (
              <Chip
                key={filter.id}
                size="sm"
                selected={data.filter === filter.id}
                aria-pressed={data.filter === filter.id}
                onClick={() => {
                  setFilter(filter.id);
                }}
                className="rounded-full"
              >
                {filter.label}
              </Chip>
            ))}
          </div>
          <RunsTable rows={rows} sort={data.sort} now={now} onOpenRun={onOpenRun} />
        </div>
      </AsyncBoundary>
    </div>
  );
}

/** Geometry-matched placeholder: four tiles, the chart card, and a table's worth of rows. */
function BodySkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-row gap-[14px] px-8 pt-5">
        {[0, 1, 2, 3].map((i) => (
          <SkeletonTile key={i} />
        ))}
      </div>
      <div className="shrink-0 px-8 pt-4">
        <div className="h-[214px] rounded-[11px] border border-border bg-bg-1" />
      </div>
      <div className="min-h-0 flex-1 p-[20px_32px]">
        <SkeletonRows count={8} />
      </div>
    </div>
  );
}

/**
 * Runs per day.
 *
 * The bar heights are computed in the store, because "how tall is this day" is a claim about the data
 * and belongs where it can be asserted. All this does is stack them.
 */
function Plot({ days, now }: { days: readonly DayBucket[]; now: number }) {
  const midnight = startOfToday(now);
  return (
    <section className="flex flex-col gap-[14px] rounded-[11px] border border-border bg-bg-1 p-[16px_18px]">
      <div className="flex flex-row items-center gap-[10px]">
        <h2 className="flex-1 font-ui text-[12.5px] font-semibold text-text-1">Runs per day</h2>
        {LEGEND.map((key) => (
          <span key={key} className="flex shrink-0 flex-row items-center gap-[6px]">
            <span
              aria-hidden
              className={cn("size-[8px] shrink-0 rounded-[2px]", SEGMENT[key].bar)}
            />
            <span className="font-ui text-[10.5px] text-text-3">{SEGMENT[key].label}</span>
          </span>
        ))}
      </div>
      <div className="flex h-[150px] flex-row items-end gap-[10px]">
        {days.map((day) => {
          // The export draws today's completed bar solid and every earlier day's at 0xAA. Kept
          // because it is the one thing in the plot that says which bar is still growing.
          const today = day.at === midnight;
          const top = STACK.find((key) => day.heights[key] > 0);
          return (
            <div key={day.at} className="flex min-w-0 flex-1 flex-col items-center gap-[6px]">
              <div
                className="flex w-full flex-col items-center gap-[2px]"
                title={`${day.label}: ${String(day.total)} ${day.total === 1 ? "run" : "runs"}`}
              >
                {STACK.map((key) => {
                  const height = day.heights[key];
                  if (height === 0) return null;
                  return (
                    <div
                      key={key}
                      aria-hidden
                      style={{ height }}
                      className={cn(
                        "w-full shrink-0",
                        key === "completed" && !today ? "bg-accent/70" : SEGMENT[key].bar,
                        key === top && "rounded-t-[3px]",
                      )}
                    />
                  );
                })}
              </div>
              <span className="font-mono text-[10px] text-text-3">{day.label}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function HeadCell({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div
      role="columnheader"
      className={cn(
        "flex shrink-0 flex-row items-center gap-[4px] font-ui text-[9.5px] font-semibold tracking-[0.8px] text-text-3",
        className,
      )}
    >
      {children}
    </div>
  );
}

function RunsTable({
  rows,
  sort,
  now,
  onOpenRun,
}: {
  rows: readonly AgentRunSummary[];
  sort: "newest" | "oldest";
  now: number;
  onOpenRun?: (runId: string, title: string) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const virtualized = rows.length > VIRTUALIZE_ABOVE;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });

  const visible = virtualized
    ? virtualizer.getVirtualItems().map((item) => ({ index: item.index, start: item.start }))
    : rows.map((_, index) => ({ index, start: 0 }));

  return (
    <div
      role="table"
      aria-label="Recent runs"
      // The full count, not the rendered window: a virtualized table that reported its window would
      // tell a screen-reader user there are twenty runs when there are a thousand.
      aria-rowcount={rows.length}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[11px] border border-border bg-bg-1"
    >
      <div
        role="row"
        className="flex h-[30.5px] shrink-0 flex-row items-center gap-3 border-b border-border bg-bg-2 px-4"
      >
        <HeadCell className={COL.status}>STATUS</HeadCell>
        <HeadCell className="min-w-0 flex-1">SESSION</HeadCell>
        <HeadCell className={COL.model}>MODEL</HeadCell>
        <HeadCell className={COL.duration}>DURATION</HeadCell>
        <HeadCell className={COL.files}>FILES</HeadCell>
        <HeadCell className={COL.tokens}>TOKENS</HeadCell>
        <HeadCell className={COL.rate}>TOK/S</HeadCell>
        <HeadCell className={COL.when}>
          <button
            type="button"
            onClick={toggleSort}
            aria-label={sort === "newest" ? "Sorted newest first" : "Sorted oldest first"}
            className="flex flex-row items-center gap-[4px] tracking-[0.8px] text-text-3 transition-colors duration-fast hover:text-text-2"
          >
            WHEN
            {sort === "newest" ? (
              <ChevronDown size={11} aria-hidden />
            ) : (
              <ChevronUp size={11} aria-hidden />
            )}
          </button>
        </HeadCell>
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div
          role="rowgroup"
          style={
            virtualized ? { height: virtualizer.getTotalSize(), position: "relative" } : undefined
          }
        >
          {visible.map(({ index, start }) => {
            const run = rows[index];
            if (run === undefined) return null;
            return (
              <Row
                key={run.runId}
                run={run}
                index={index}
                now={now}
                onOpen={onOpenRun}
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
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Row({
  run,
  index,
  now,
  style,
  onOpen,
}: {
  run: AgentRunSummary;
  index: number;
  now: number;
  style?: React.CSSProperties;
  onOpen?: (runId: string, title: string) => void;
}) {
  const status = STATUS_PILL[run.state];
  const files = filesText(run);
  return (
    <div
      role="row"
      // 1-based and offset by the header row, which is row 1 of the table.
      aria-rowindex={index + 2}
      style={style}
      className={cn(
        "flex h-[51px] flex-row items-center gap-3 border-b border-border px-4",
        // The export tints alternate rows with #FFFFFF04. `bg-bg-2/40` is the token equivalent; a
        // raw hex here fails the 06-polish §6.5 QA grep.
        index % 2 === 1 && "bg-bg-2/40",
      )}
    >
      <div role="cell" className={cn("flex shrink-0 flex-row items-center", COL.status)}>
        <span className="flex w-fit shrink-0 flex-row items-center gap-[6px] rounded-full bg-bg-3 px-[9px] py-[4px]">
          <span aria-hidden className={cn("size-[6px] shrink-0 rounded-full", status.dot)} />
          <span className={cn("font-ui text-[10.5px] font-medium", status.text)}>
            {status.label}
          </span>
        </span>
      </div>

      <div role="cell" className="flex min-w-0 flex-1 flex-col items-start gap-[3px]">
        <span className="max-w-full truncate font-ui text-[12.5px] font-medium text-text-1">
          {run.title}
        </span>
        {/* Where the export drew a git branch. Nothing in the event contract carries one, so this is
            the run's own id — see `runRef`. */}
        <span className="flex w-fit shrink-0 flex-row items-center gap-[4px]">
          <Hash size={10} className="shrink-0 text-text-3" aria-hidden />
          <span className="font-mono text-[10px] text-text-3">{runRef(run.runId)}</span>
        </span>
      </div>

      <div
        role="cell"
        className={cn("shrink-0 truncate font-ui text-[11px] text-text-2", COL.model)}
      >
        {modelText(run)}
      </div>
      <Cell className={COL.duration}>{durationText(run.durationMs)}</Cell>
      <div
        role="cell"
        className={cn(
          "shrink-0 font-mono text-[11px]",
          COL.files,
          files.startsWith("+") ? "text-add" : "text-text-3",
        )}
      >
        {files}
      </div>
      <Cell className={COL.tokens}>{compactCount(run.tokensUsed)}</Cell>
      <Cell className={COL.rate}>{tokensPerSecond(run)}</Cell>

      <div
        role="cell"
        className={cn("flex shrink-0 flex-row items-center justify-between gap-2", COL.when)}
      >
        <span className="truncate font-ui text-[11px] text-text-3">
          {relativeWhen(run.startedAt, now)}
        </span>
        {/* Real now: the transcript is rebuilt from the Session_Diary. Still a `title` on the element
            rather than the glyph, because a lucide icon takes no `title` and an SVG `<title>` child is
            not reliably surfaced as a tooltip. */}
        <button
          type="button"
          className="shrink-0 rounded-chip text-text-3 transition-colors duration-fast hover:text-text-1"
          aria-label={`Open ${run.title}`}
          title="Open this run — its transcript is rebuilt from the run diary"
          onClick={() => onOpen?.(run.runId, run.title)}
        >
          <ChevronRight size={13} aria-hidden />
        </button>
      </div>
    </div>
  );
}

function Cell({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div
      role="cell"
      className={cn("shrink-0 truncate font-mono text-[11px] text-text-2", className)}
    >
      {children}
    </div>
  );
}
