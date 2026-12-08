import type { ReactNode } from "react";

import { ErrorState } from "./ErrorState";
import { cn } from "@/lib/utils";

/* AsyncBoundary — 06-polish.md §6.1: "Implement as `<AsyncBoundary loading empty
 * error>` wrapping each data region".
 *
 *   <AsyncBoundary
 *     loading={runs === undefined}
 *     error={failure && { cause: "Couldn't load recent runs.", detail: failure.message }}
 *     onRetry={refetch}
 *     empty={runs?.length === 0}
 *     skeleton={<SkeletonRows count={6} />}
 *     emptyState={<EmptyState icon={History} title="No runs yet" hint="…" />}
 *   >
 *     <RunsTable runs={runs} />
 *   </AsyncBoundary>
 *
 * ## Why this is a component and not a ternary
 *
 * The chain it replaces fits on one line, so the only thing that justifies a
 * component is a decision the one-liner keeps getting wrong. There is one:
 * **precedence**. Write `loading ? skeleton : error ? …` at twenty call sites and
 * at least one of them shows a shimmering skeleton for ever after a failed
 * refetch, because the query is both loading and failed and the wrong branch won.
 * Error wins here, once, for every region.
 *
 * The wrapper also carries `aria-busy`, which is what lets `Skeleton` be
 * `aria-hidden`: the area announces "busy" once instead of once per shimmer bar.
 *
 * `loading` means *nothing to show yet*. A refetch behind data the user is already
 * reading must not set it — replacing read content with a skeleton is a worse
 * answer than a slightly stale table.
 */
export interface AsyncBoundaryProps {
  loading?: boolean;
  /** Falsy when the query succeeded. The card is rendered from this, so no surface hand-writes one. */
  error?: { cause: string; detail?: string } | null | false;
  /** Re-runs only this region's query. */
  onRetry?: () => void;
  empty?: boolean;
  /** Geometry-matched placeholder. Omitted only where the region has no shape yet. */
  skeleton?: ReactNode;
  /** An `<EmptyState>`. Its absence with `empty` set renders nothing, which is a caller bug. */
  emptyState?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function AsyncBoundary({
  loading = false,
  error,
  onRetry,
  empty = false,
  skeleton,
  emptyState,
  children,
  className,
}: AsyncBoundaryProps) {
  const content = error ? (
    <ErrorState cause={error.cause} detail={error.detail} onRetry={onRetry} />
  ) : loading ? (
    skeleton
  ) : empty ? (
    emptyState
  ) : (
    children
  );

  return (
    <div
      aria-busy={loading || undefined}
      className={cn("flex min-h-0 min-w-0 flex-col", className)}
    >
      {content}
    </div>
  );
}
