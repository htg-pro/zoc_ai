import { Plug, RefreshCw, X } from "lucide-react";

import { Button, IconButton } from "@/components/ui";
import { cn } from "@/lib/utils";
import type { ConnectionRow, HealthTone } from "@/shell/runtime";
import { onlineSummary, useConnections } from "@/shell/runtime";

/* ConnectionsPanel — 01-shell.md §1.2, the popover the servers and connection
 * items open. 328 × 382, anchored bottom-right at a 10px window inset; the shell
 * and the anchoring live in `StatusBar.tsx`.
 *
 * ## The failed row expands rather than navigating
 *
 * §1.2: rows are buttons, "healthy → open that provider/server's settings page;
 * failed → show the last error and a 'Retry' action inline". A row that expands in
 * place is `<details>`/`<summary>` — keyboard-operable, toggles on Enter and Space,
 * announces its expanded state, and needs no state, no handler and no id. The
 * healthy rows stay plain buttons.
 *
 * A row that is offline but has no error (a provider missing its key) navigates like
 * a healthy one: there is nothing to retry, and its fix is a settings page.
 */

/** §1.2's foot: "Retries every 15s". */
const RETRY_INTERVAL_S = 15;

const DOT: Record<HealthTone, string> = { add: "bg-add", warn: "bg-warn", del: "bg-del" };
/** §1.2: "Meta is tone-colored except healthy rows, which use text-3." */
const META: Record<HealthTone, string> = { add: "text-text-3", warn: "text-warn", del: "text-del" };

export interface ConnectionsPanelProps {
  onClose: () => void;
  /** A healthy or unconfigured row was activated — its settings page. */
  /**
   * A healthy or unconfigured row was activated — open its settings page.
   *
   * The group id travels with it because the row alone cannot say which page owns it: `filesystem` is an MCP
   * server and `openai` is a provider, and both are just an id string.
   */
  onOpenSettings?: (row: ConnectionRow, groupId: string) => void;
  onRetry?: (row: ConnectionRow) => void;
  onReconnectAll?: () => void;
}

export function ConnectionsPanel({
  onClose,
  onOpenSettings,
  onRetry,
  onReconnectAll,
}: ConnectionsPanelProps) {
  const connections = useConnections();

  return (
    <>
      <div className="box-border flex h-[34px] w-full shrink-0 flex-row items-center gap-2 border-b border-border bg-bg-2 px-[11px]">
        <Plug size={13} strokeWidth={1.9} className="shrink-0 text-accent" aria-hidden />
        <span className="flex-1 whitespace-nowrap font-ui text-[12px] font-semibold text-text-0">
          Connections
        </span>
        {/* Counted from the rows, never stored — see `onlineSummary`. */}
        <span className="whitespace-nowrap font-mono text-[10.5px] text-text-3">
          {onlineSummary(connections)}
        </span>
        <IconButton icon={X} size={20} tone="muted" label="Close" onClick={onClose} />
      </div>

      <div className="zoc-scroll flex w-full flex-1 flex-col gap-[9px] overflow-y-auto px-[11px] py-[9px]">
        {connections.groups.map((group) => (
          <section key={group.id} className="flex w-full flex-col gap-[3px]">
            <h3 className="whitespace-nowrap px-[3px] pb-[2px] font-ui text-[10px] font-semibold uppercase tracking-[0.6px] text-text-3">
              {group.label}
            </h3>
            {group.rows.map((row) =>
              row.error ? (
                <FailedRow key={row.id} row={row} onRetry={onRetry} />
              ) : (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => onOpenSettings?.(row, group.id)}
                  className={cn(ROW, "hover:bg-bg-2")}
                >
                  <RowBody row={row} />
                </button>
              ),
            )}
          </section>
        ))}
      </div>

      <div className="box-border flex h-[36px] w-full shrink-0 flex-row items-center gap-2 border-t border-border bg-bg-2 px-[11px]">
        <span className="flex-1 whitespace-nowrap font-mono text-[10px] text-text-3">
          Retries every {RETRY_INTERVAL_S}s
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={RefreshCw}
          className="bg-bg-3"
          onClick={onReconnectAll}
        >
          Reconnect all
        </Button>
      </div>
    </>
  );
}

const ROW =
  "flex h-[22px] w-full shrink-0 flex-row items-center gap-2 rounded-chip px-[3px] text-left transition-colors duration-fast ease-out";

function RowBody({ row }: { row: ConnectionRow }) {
  return (
    <>
      <span aria-hidden className={cn("size-[6px] shrink-0 rounded-full", DOT[row.tone])} />
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-1">{row.name}</span>
      <span className={cn("whitespace-nowrap font-mono text-[10px]", META[row.tone])}>
        {row.meta}
      </span>
    </>
  );
}

function FailedRow({
  row,
  onRetry,
}: {
  row: ConnectionRow;
  onRetry?: (row: ConnectionRow) => void;
}) {
  return (
    <details className="w-full">
      {/* `list-none` plus the webkit pseudo-element: the two engines hide the
          disclosure triangle differently and this row has no room for either. */}
      <summary
        className={cn(
          ROW,
          "cursor-pointer list-none hover:bg-bg-2 [&::-webkit-details-marker]:hidden",
        )}
      >
        <RowBody row={row} />
      </summary>
      <div className="flex w-full flex-col items-start gap-[6px] px-[3px] pb-[6px] pt-[5px]">
        {/* The error is a spawn command and a timeout across two lines — it is
            copied into a bug report far more often than it is read, so it keeps its
            newlines rather than being flattened into a sentence. */}
        <pre className="zoc-scroll w-full overflow-x-auto whitespace-pre rounded-control border border-border bg-bg-0 px-2 py-[6px] font-mono text-[10px] leading-[15px] text-text-3">
          {row.error}
        </pre>
        <Button size="sm" variant="secondary" onClick={() => onRetry?.(row)}>
          Retry
        </Button>
      </div>
    </details>
  );
}
