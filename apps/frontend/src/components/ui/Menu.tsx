/**
 * The chip menu, lifted out of `screens/WorkingPage.tsx`.
 *
 * It was local to that screen while that screen was the only thing with menus. The composer is shared
 * now and needs the same three behaviours — roving focus, Escape, return-focus-to-trigger — so the
 * primitive moves here rather than being written twice. Nothing about it changed in the move.
 *
 * Radix Popover rather than DropdownMenu, uncontrolled: each menu is independent, none of them
 * survives its own close, and the status bar's panels already prove this primitive under jsdom.
 */

import * as Popover from "@radix-ui/react-popover";
import { Check } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

import { cn } from "@/lib/utils";

const MENU =
  "z-50 flex min-w-[190px] flex-col gap-[2px] overflow-hidden rounded-[11px] border border-border-2 bg-bg-1 p-[5px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";

export interface MenuProps {
  /** The accessible name of the popper, since the trigger's label is the current value. */
  label: string;
  /** A `Chip`/`Chiplet`/`IconButton` — anything that forwards a ref and spreads its props. */
  trigger: ReactNode;
  /** Wider poppers (the prompt library) opt out of the 190px minimum. */
  className?: string;
  /**
   * Controlled, for a menu whose *opening* does something — the status bar's branch list reads
   * `git_branches` when it opens rather than on a timer. Uncontrolled otherwise, which is every other
   * caller.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** A following dialog can take focus instead of returning it to the menu trigger. */
  onCloseAutoFocus?: ComponentPropsWithoutRef<typeof Popover.Content>["onCloseAutoFocus"];
  children: ReactNode;
}

export function Menu({
  label,
  trigger,
  className,
  open,
  onOpenChange,
  onCloseAutoFocus,
  children,
}: MenuProps) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label={label}
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={10}
          className={cn(MENU, className)}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export interface MenuItemProps {
  selected: boolean;
  onPick: () => void;
  children: ReactNode;
}

export function MenuItem({ selected, onPick, children }: MenuItemProps) {
  return (
    <Popover.Close asChild>
      <button
        type="button"
        onClick={onPick}
        className={cn(
          "flex w-full flex-row items-center justify-between gap-[10px] rounded-chip p-[6px_8px] text-left font-ui text-[12px] transition-colors duration-fast",
          selected ? "bg-accent-soft text-accent" : "text-text-2 hover:bg-bg-2 hover:text-text-1",
        )}
      >
        <span className="truncate">{children}</span>
        {selected ? <Check size={12} strokeWidth={2.2} aria-hidden /> : null}
      </button>
    </Popover.Close>
  );
}

/** A line of prose under a menu's items — what the current choice means, not a choice itself. */
export function MenuNote({ children }: { children: ReactNode }) {
  return (
    <p className="border-t border-border p-[7px_8px_5px_8px] font-ui text-[11px] leading-[1.45] text-text-3">
      {children}
    </p>
  );
}
