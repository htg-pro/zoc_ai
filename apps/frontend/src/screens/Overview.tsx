import type { LucideIcon } from "lucide-react";
import { ArrowUp, Cpu, GitPullRequestArrow, History, Zap } from "lucide-react";

import { AsyncBoundary, EmptyState, StatTile } from "@/components/ui";
import { settingsNavItem } from "@/features/settings/settingsNav";
import { cn } from "@/lib/utils";
import { useOverview } from "./overview-store";
import type { Customization, RunState, RunSummary, SettingsPage, StatId } from "./overview-store";

/* Overview — 02-main-screens.md §2.1, the workspace home, in AppShell's centre column.
 *
 * ## Where the measurements come from
 *
 * There is no Overview PNG. The screen is drawn once in the whole design pack, as
 * the blurred backdrop of every settings frame — `settings-screens-a.html:613`,
 * "Overview Page" — and that frame is the authority. It disagrees with §2.1's prose
 * on nine values, and the export wins each time (the house rule from 00-foundation):
 *
 *   H1            27px text-0        → 22px semibold text-1
 *   sub           14px text-2        → 12.5px/19px text-3, 720px wide
 *   column gap    24                 → 26 page gap, 14 stat gap, 16 column gap
 *   card radius   —                  → 10px (rounded-card), bg-1, 1px border
 *   run row       56px, title 12.5px → 56px, title 12px medium
 *   run meta      model · dur · ±    → model · dur only; the export draws no diffstat
 *   run time      relative, right    → no time column at all; the state label sits there
 *   custom row    44px, name 12.5px  → 44px, name 12px regular, count text-2
 *   custom row    chevron-right      → no chevron
 *
 * The two omissions are worth being explicit about, because they are the ones a
 * reader will look for. The export has no relative-time column and no `+18/−6`
 * diffstat on a run row: both are real data this app could supply, and both were
 * dropped by whoever drew the frame in favour of the state word. Adding them back
 * would put four values in a 56px row, and the state word is the one that decides
 * whether you click.
 *
 * ## Why the page is not 1260px wide
 *
 * §2.1 asks for a 1260px content column, and 1260 is what the export measures —
 * but only because it is drawn with the right panel closed: 1600 − 252 sidebar =
 * 1348, less the 44px page padding either side. With the right panel open the same
 * screen has 930px to work in. So the padding is the measured value and the width
 * falls out of it; pinning 1260 would clip the Customizations card whenever the
 * panel is open. The screen also does not close the right panel to get its drawn
 * width back — that toggle is the user's, and §1.1 persists it deliberately.
 */

/* Glyph, not data. Every delta in the export is accent — including `trending-down`
 * on a *faster* median duration in the Activity KPI row, which is why StatTile has
 * no `trend` prop that could colour it del. */
const STAT_ICON: Record<StatId, LucideIcon> = {
  sessions: ArrowUp,
  models: Cpu,
  tokens: Zap,
  runs: GitPullRequestArrow,
};

/* The glyph belongs to the rail, so `settingsNav.ts` is where it is read from — the row
 * that opens a page and the rail item that highlights it now cannot draw two icons. */

/** Dot and label share one tone. The export's four: #3FB950, #E3B341, #35D0A5, #F0616D.
 *  `cancelled` is the fifth and the export drew it grey — a stopped run is not an
 *  error, so it must not borrow the failure red. */
const RUN_STATE: Record<RunState, { dot: string; label: string }> = {
  merged: { dot: "bg-add", label: "text-add" },
  review: { dot: "bg-warn", label: "text-warn" },
  running: { dot: "bg-accent", label: "text-accent" },
  failed: { dot: "bg-del", label: "text-del" },
  cancelled: { dot: "bg-text-3", label: "text-text-3" },
};

/**
 * Every destination on this screen belongs to a phase that has not run yet — Agent
 * Chat (§2.3), Activity (§2.5), the Working Page (§2.2) and the Settings popup
 * (04-settings-shell.md). So they arrive as props with no-op defaults rather than
 * imports: the screen is complete and testable now, and wiring it later is four
 * lines in `App.tsx` instead of a change here.
 */
export interface OverviewProps {
  onOpenRun?: (id: string) => void;
  onOpenSettings?: (page?: SettingsPage, opener?: HTMLElement) => void;
  onStartSession?: () => void;
  onViewAllRuns?: () => void;
}

const noop = () => {};

export function Overview({
  onOpenRun = noop,
  onOpenSettings = noop,
  onStartSession = noop,
  onViewAllRuns = noop,
}: OverviewProps = {}) {
  const { stats, runs, customizations } = useOverview();

  return (
    <div className="flex h-full flex-col gap-[26px] overflow-y-auto p-4 lg:p-[34px_44px]">
      <header className="flex shrink-0 flex-col gap-[7px]">
        <h1 className="font-ui text-[22px] font-semibold leading-[normal] text-text-1">Overview</h1>
        <p className="max-w-[720px] font-ui text-[12.5px] leading-[19px] text-text-3">
          Everything ZOC is running on this machine — sessions, local models, and the customizations
          you have installed.
        </p>
      </header>

      <div className="flex shrink-0 flex-wrap items-start gap-[14px]">
        {stats.map((stat) => (
          <StatTile
            key={stat.id}
            label={stat.label}
            value={stat.value}
            delta={stat.delta}
            deltaIcon={STAT_ICON[stat.id]}
            className="min-w-[110px]"
          />
        ))}
      </div>

      {/* `min-h-0` so a long run list scrolls the page rather than growing the row
          past the viewport, which is what pushes the status bar off-screen. */}
      <div className="grid flex-1 auto-rows-[minmax(240px,1fr)] grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_min(400px,42%)]">
        <Card
          title="Recent runs"
          link={{ label: "View all", onClick: onViewAllRuns }}
          className="min-w-0"
        >
          <AsyncBoundary
            className="flex-1 overflow-y-auto"
            empty={runs.length === 0}
            emptyState={
              <EmptyState
                icon={History}
                title="No runs yet"
                hint="Start a session and every run the agent finishes shows up here, with its diff ready to review."
                action={{ label: "Start a session", onClick: onStartSession }}
              />
            }
          >
            {runs.map((run) => (
              <RunRow key={run.id} run={run} onOpen={onOpenRun} />
            ))}
          </AsyncBoundary>
        </Card>

        <Card
          title="Customizations"
          link={{ label: "Open Settings", onClick: (event) => onOpenSettings(undefined, event.currentTarget) }}
          className="min-w-0"
        >
          {customizations.map((row) => (
            <CustomizationRow key={row.page} row={row} onOpen={onOpenSettings} />
          ))}
          {/* The export draws this box empty — `p-[14px_16px] justify-end`, flexing to
              fill whatever the seven rows leave. The frame is the export's, the copy
              is §2.1's ("a note card: local-first reminder, 11px text-3"). */}
          <p className="flex-1 p-[14px_16px] font-ui text-[11px] leading-[1.5] text-text-3">
            Everything here runs on this machine. Agents, skills and transcripts live in ~/.zoc —
            nothing is uploaded, and nothing needs an account.
          </p>
        </Card>
      </div>
    </div>
  );
}

/** Both columns: bg-1 card, 10px radius, one hairline, 44px head with an accent link. */
function Card({
  title,
  link,
  children,
  className,
}: {
  title: string;
  link: { label: string; onClick: React.MouseEventHandler<HTMLButtonElement> };
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={title}
      className={cn(
        "flex h-full flex-col overflow-hidden rounded-card border border-border bg-bg-1",
        className,
      )}
    >
      <div className="flex h-11 shrink-0 flex-row items-center gap-[10px] border-b border-border px-4">
        <h2 className="truncate font-ui text-[12.5px] font-semibold text-text-0">{title}</h2>
        <div className="flex-1" />
        <button
          type="button"
          onClick={link.onClick}
          className="shrink-0 rounded-control font-ui text-[11.5px] text-accent transition-colors duration-fast ease-out hover:underline"
        >
          {link.label}
        </button>
      </div>
      {children}
    </section>
  );
}

function RunRow({ run, onOpen }: { run: RunSummary; onOpen: (id: string) => void }) {
  const tone = RUN_STATE[run.state];
  return (
    <button
      type="button"
      onClick={() => onOpen(run.id)}
      /* Spelled out rather than left to the name computation, which is the same rule
         §1.2 applies to every status-bar item. Without it the row announces
         "Rewrite stream parserqwen3-coder-30b · 4m 12smerged" — the three text nodes
         concatenate with no separator, and the interpunct is read as a word. */
      aria-label={`${run.title}, ${run.model}, ${run.duration}, ${run.state}`}
      className="flex h-14 shrink-0 flex-row items-center gap-3 border-b border-border px-4 text-left transition-colors duration-fast ease-out hover:bg-bg-2"
    >
      <span aria-hidden className={cn("size-[7px] shrink-0 rounded-full", tone.dot)} />
      <span className="flex min-w-0 flex-1 flex-col items-start gap-[3px]">
        <span className="max-w-full truncate font-ui text-[12px] font-medium text-text-1">
          {run.title}
        </span>
        <span className="max-w-full truncate font-mono text-[10.5px] text-text-3">
          {run.model} · {run.duration}
        </span>
      </span>
      <span className={cn("shrink-0 font-mono text-[10.5px]", tone.label)}>{run.state}</span>
    </button>
  );
}

function CustomizationRow({
  row,
  onOpen,
}: {
  row: Customization;
  onOpen: (page: SettingsPage, opener: HTMLElement) => void;
}) {
  const Icon = settingsNavItem(row.page).icon;
  return (
    <button
      type="button"
      onClick={(event) => onOpen(row.page, event.currentTarget)}
      aria-label={`${row.label}, ${row.count}`}
      className="flex h-11 shrink-0 flex-row items-center gap-[11px] border-b border-border px-4 text-left transition-colors duration-fast ease-out hover:bg-bg-2"
    >
      {/* 14px in text-2, which is the export's `fill="#9AA0A8"` — a step brighter than
          the row's own meta tier, because the glyph is how you find the row. */}
      <Icon size={14} strokeWidth={1.9} className="shrink-0 text-text-2" aria-hidden />
      <span className="min-w-0 flex-1 truncate font-ui text-[12px] text-text-1">{row.label}</span>
      <span className="shrink-0 font-mono text-[10.5px] text-text-2">{row.count}</span>
    </button>
  );
}
