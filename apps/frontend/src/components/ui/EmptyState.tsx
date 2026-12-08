import type { LucideIcon } from "lucide-react";

import { Button } from "./Button";
import { cn } from "@/lib/utils";

/* EmptyState — 06-polish.md §6.1.
 *
 *   <EmptyState
 *     icon={History}
 *     title="No runs yet"
 *     hint="Start a session and the agent's work shows up here."
 *     action={{ label: "Start a session", onClick: startSession }}
 *   />
 *
 * Geometry is the brief's, exactly: 20px icon in text-3, 12.5px title in text-1,
 * 11px hint in text-3 capped at 360px and centred, one primary action. The card
 * frame is the *caller's* — 6.1 requires the empty state to keep "the same card
 * styling as the loaded state", so this fills a region rather than drawing its
 * own bg-2 box, and dropping it into a card that is already there cannot produce
 * two nested borders.
 *
 * `hint` is required rather than optional on purpose. "No runs yet" alone tells a
 * user what is absent but not how to make one, and every example in the brief
 * pairs the two.
 */
export interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  hint: string;
  action?: { label: string; onClick: () => void };
  /** Rendered beside the primary action as a ghost button (e.g. "Learn more"). */
  secondary?: { label: string; onClick: () => void };
  className?: string;
}

export function EmptyState({
  icon: Icon,
  title,
  hint,
  action,
  secondary,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center",
        className,
      )}
    >
      <Icon size={20} className="shrink-0 text-text-3" aria-hidden />
      <p className="font-ui text-[12.5px] font-medium text-text-1">{title}</p>
      <p className="max-w-[360px] font-ui text-[11px] leading-[1.5] text-text-3">{hint}</p>
      {(action ?? secondary) ? (
        <div className="mt-1.5 flex items-center gap-2">
          {action ? (
            <Button size="sm" onClick={action.onClick}>
              {action.label}
            </Button>
          ) : null}
          {secondary ? (
            <Button size="sm" variant="ghost" onClick={secondary.onClick}>
              {secondary.label}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
