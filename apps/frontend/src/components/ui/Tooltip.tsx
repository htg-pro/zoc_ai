import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { cn } from "@/lib/utils";

/* Tooltip — 400ms open delay (06-polish.md §6.1: "Tooltip appears after 400ms").
 *
 *   <Tooltip content="Review changes  ^⌥R"><IconButton … /></Tooltip>
 *
 * The Provider lives inside this component rather than at the app root. Radix
 * allows nested providers (inner wins), so a tooltip works wherever it is
 * mounted — including in an isolated render inside a test — with no root wiring.
 *
 * ponytail: per-tooltip provider, so skipDelayDuration does not group across
 * adjacent triggers. Hoist one Provider into AppShell if scrubbing a toolbar
 * ever feels slow.
 */
export interface TooltipProps {
  content: React.ReactNode;
  children: React.ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  /** Off for controls whose aria-label already says it — avoids a duplicate announcement. */
  describes?: boolean;
  delay?: number;
}

export function Tooltip({
  content,
  children,
  side = "top",
  align = "center",
  describes = false,
  delay = 400,
}: TooltipProps) {
  return (
    <TooltipPrimitive.Provider delayDuration={delay} skipDelayDuration={200}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            side={side}
            align={align}
            sideOffset={6}
            // IconButton already carries the label as its accessible name; a
            // description here would have the reader say it twice.
            aria-hidden={!describes}
            className={cn(
              "z-50 max-w-[260px] rounded-chip border border-border-2 bg-bg-3 px-2 py-1 font-ui text-[11px] leading-snug text-text-1",
              "data-[state=delayed-open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95",
            )}
          >
            {content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
