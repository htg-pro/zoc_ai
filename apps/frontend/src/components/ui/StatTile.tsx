import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

/* StatTile — 02-main-screens.md §2.1 / §2.5.
 *
 * Six values here come from the HTML export rather than from the brief's prose,
 * which is the house rule (the export is the measurement authority) and worth
 * listing because the brief describes a visibly different tile:
 *
 *   surface  bg-2               → bg-1, separated by the hairline alone
 *   radius   rounded-card (10)  → 11px
 *   height   103px fixed        → h-fit; 16 + 13 + 7 + 31 + 7 + 12 + 16 ≈ 103,
 *                                 so the brief's number is this box's natural
 *                                 height and pinning it would clip a wrapped label
 *   label    10.5px uppercase   → 11px medium, mixed case
 *   value    26px mono text-0   → 26px Inter semibold, text-1
 *   delta    tone-coloured text → 12px tone-coloured icon + text-3 text
 *
 * Verified identical in both frames that draw it: `settings-screens-a.html:639`
 * (the Overview stat row) and `app-screens.html:7863` (the Activity KPI row).
 *
 *   <StatTile label="Active sessions" value="3" delta="+1 today" deltaIcon={ArrowUp} />
 *   <StatTile label="Spend this month" value="$0.00" delta="4.8M tokens"
 *             deltaIcon={Zap} deltaTone="muted" />
 *
 * ## Why there is no `trend` prop
 *
 * The glyph carries the direction and the colour carries only "notable or not".
 * The export draws `trending-down` on "−22s vs last week" in the *same* accent as
 * `trending-up` on "+18% vs last week", because a faster median is good news — a
 * `trend="down" → text-del` rule would have inverted the meaning of half the
 * tiles in the design. The one muted delta ("Spend this month") is muted because
 * a token count is context, not a change.
 */
export interface StatTileProps {
  label: string;
  value: string;
  delta?: string;
  /** Drawn at 12px in the tone. A delta without one renders as text alone. */
  deltaIcon?: LucideIcon;
  /** `muted` is the export's own text-3 glyph on "Spend this month". */
  deltaTone?: "accent" | "muted";
  className?: string;
}

export function StatTile({
  label,
  value,
  delta,
  deltaIcon: Icon,
  deltaTone = "accent",
  className,
}: StatTileProps) {
  return (
    <div
      className={cn(
        "flex h-fit min-w-0 flex-1 flex-col items-start gap-[7px] rounded-[11px] border border-border bg-bg-1 p-4",
        className,
      )}
    >
      <span className="max-w-full truncate font-ui text-[11px] font-medium text-text-3">
        {label}
      </span>
      {/* `leading-[normal]` rather than a leading token: the export authors every
          text node `/[normal]`, and at 26px the difference between that and the
          root 1.5 is 8px of tile height. */}
      <span className="max-w-full truncate font-ui text-[26px] font-semibold leading-[normal] text-text-1">
        {value}
      </span>
      {delta ? (
        <span className="flex max-w-full items-center gap-[5px]">
          {Icon ? (
            <Icon
              size={12}
              strokeWidth={2}
              className={cn("shrink-0", deltaTone === "muted" ? "text-text-3" : "text-accent")}
              aria-hidden
            />
          ) : null}
          <span className="truncate font-ui text-[10.5px] text-text-3">{delta}</span>
        </span>
      ) : null}
    </div>
  );
}
