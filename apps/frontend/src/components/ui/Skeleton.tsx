import { cn } from "@/lib/utils";

/* Skeleton — 06-polish.md §6.1: "skeletons that match the real geometry".
 *
 *   <Skeleton className="h-[11px] w-[120px]" />        one bar
 *   <SkeletonTile />                                   a 103px StatTile
 *   <SkeletonRows count={6} />                         a table's header + rows
 *
 * The brief's rule is the reason this is not one generic spinner: "never a bare
 * centered spinner on a blank page". A skeleton is only useful if the layout it
 * stands in for does not move when the data lands, so the caller supplies the
 * geometry and this supplies the sweep. The two helpers below exist because the
 * brief names their exact numbers (103px tile, 51px rows) and three surfaces
 * each would otherwise re-derive them.
 *
 * The sweep is `.zoc-shimmer` in `theme.css`, not a class here: reduce-motion
 * has to disable it, and that rule belongs beside the other two motion opt-outs
 * rather than inside a component nobody would think to check.
 */
export interface SkeletonProps {
  className?: string;
}

export function Skeleton({ className }: SkeletonProps) {
  return (
    <div
      // Decorative by definition — there is nothing to announce yet. The region
      // that owns the skeleton carries aria-busy, so a screen reader is told the
      // area is loading once instead of once per bar.
      aria-hidden
      className={cn("zoc-shimmer rounded-chip", className)}
    />
  );
}

/** A StatTile-shaped placeholder: the real 103px card with a label and value bar. */
export function SkeletonTile({ className }: SkeletonProps) {
  return (
    <div
      className={cn(
        "flex h-[103px] min-w-0 flex-1 flex-col justify-center gap-2.5 rounded-card border border-border bg-bg-2 px-4",
        className,
      )}
    >
      <Skeleton className="h-[9px] w-[64px]" />
      <Skeleton className="h-[20px] w-[92px]" />
    </div>
  );
}

export interface SkeletonRowsProps extends SkeletonProps {
  /** 6.1 asks for six; a caller with a shorter list may ask for fewer. */
  count?: number;
  /** The real row height, so nothing reflows when the rows arrive. */
  rowHeight?: number;
  /** Rendered above the rows at 36px, matching the table's own header row. */
  header?: boolean;
}

export function SkeletonRows({
  count = 6,
  rowHeight = 51,
  header = true,
  className,
}: SkeletonRowsProps) {
  return (
    <div className={cn("min-w-0 divide-y divide-border", className)}>
      {header ? (
        <div className="flex h-[36px] items-center px-3">
          <Skeleton className="h-[8px] w-[72px]" />
        </div>
      ) : null}
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex items-center gap-3 px-3" style={{ height: rowHeight }}>
          <Skeleton className="h-[11px] flex-1" />
          <Skeleton className="h-[11px] w-[88px] shrink-0" />
          <Skeleton className="h-[11px] w-[52px] shrink-0" />
        </div>
      ))}
    </div>
  );
}
