import { TriangleAlert } from "lucide-react";

import { Button } from "./Button";
import { cn } from "@/lib/utils";

/* The three sizes of "something is wrong" — 06-polish.md §6.1.
 *
 *   <ErrorState cause="Couldn't load recent runs." detail={err.message} onRetry={refetch} />
 *   <ResultLine tone="del">Error surveying hardware</ResultLine>
 *   <WarnStrip message="No model is loaded." action={{ label: "Load qwen3-coder-30b", … }} />
 *
 * They are one file because they are one decision made at three scales — a region
 * that failed, a row that failed, a whole screen that is degraded — and they have
 * to agree on tone. Splitting them invites a fourth spelling of the same thing.
 *
 * `ResultLine`'s geometry is measured from the export rather than taken from the
 * prose: `settings-screens-a.html` draws its one error affordance as a 13px
 * `triangle-alert` beside 10.5px del copy at gap 6 ("Error surveying hardware").
 * Where the export and the brief disagree on a number, the export is what the
 * user will hold this next to.
 */
export interface ErrorStateProps {
  /** One sentence, in the user's terms. Not the exception text. */
  cause: string;
  /** The underlying message. Collapsed, because it is for a bug report. */
  detail?: string;
  /** Re-runs only the failed query — never a whole-page reload. */
  onRetry?: () => void;
  className?: string;
}

export function ErrorState({ cause, detail, onRetry, className }: ErrorStateProps) {
  return (
    <div
      // `alert` rather than `status`: a failed region is the one state a user has
      // to hear about without polling the screen for it.
      role="alert"
      className={cn(
        "flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 rounded-card border border-del bg-del-soft px-6 py-8 text-center",
        className,
      )}
    >
      <TriangleAlert size={20} className="shrink-0 text-del" aria-hidden />
      <p className="max-w-[360px] font-ui text-[12.5px] leading-[1.5] text-text-1">{cause}</p>
      {detail ? (
        // <details> rather than a useState toggle: collapsed by default, keyboard
        // operable, and announced as expandable without an aria-expanded of ours.
        <details className="w-full max-w-[420px] text-left">
          <summary className="cursor-pointer list-none font-ui text-[11px] text-text-3 outline-none hover:text-text-2 focus-visible:text-text-2">
            Details
          </summary>
          <pre className="zoc-scroll mt-1.5 max-h-[124px] overflow-auto whitespace-pre-wrap break-words rounded-chip border border-border-2 bg-bg-3 p-2 font-mono text-[10.5px] leading-[1.45] text-text-3">
            {detail}
          </pre>
        </details>
      ) : null}
      {onRetry ? (
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

export interface ResultLineProps {
  /** `del` for a failure, `add` for a confirmation, `warn` for a caveat. */
  tone: "add" | "del" | "warn";
  /** Suppresses the icon for a success line, where the tone alone reads fine. */
  icon?: boolean;
  children: React.ReactNode;
  className?: string;
}

const RESULT_TONE = {
  add: "text-add",
  del: "text-del",
  warn: "text-warn",
} as const;

/** The one-line form: a settings row's result, an inline probe failure. */
export function ResultLine({ tone, icon = tone !== "add", children, className }: ResultLineProps) {
  return (
    <span
      role={tone === "del" ? "alert" : "status"}
      className={cn(
        "inline-flex items-center gap-1.5 font-ui text-[10.5px]",
        RESULT_TONE[tone],
        className,
      )}
    >
      {icon ? <TriangleAlert size={13} className="shrink-0" aria-hidden /> : null}
      {children}
    </span>
  );
}

export interface WarnStripProps {
  message: string;
  action?: { label: string; onClick: () => void };
  className?: string;
}

/**
 * The degraded-screen form: 34px across the top of the centre column.
 *
 * 6.1 pairs it with a rule that lives on the composer, not here — "the composer's
 * send button stays disabled while it shows" — so whatever owns both reads one
 * piece of state and this component stays presentational. A strip that could
 * disable a control three panels away would be the wrong place for that wire.
 */
export function WarnStrip({ message, action, className }: WarnStripProps) {
  return (
    <div
      role="status"
      className={cn(
        "flex h-[34px] shrink-0 items-center gap-2 border-b border-warn bg-warn-soft px-3",
        className,
      )}
    >
      <TriangleAlert size={13} className="shrink-0 text-warn" aria-hidden />
      <span className="min-w-0 flex-1 truncate font-ui text-[11.5px] text-text-1">{message}</span>
      {action ? (
        <Button size="sm" variant="ghost" className="-mr-1 h-[24px]" onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}
