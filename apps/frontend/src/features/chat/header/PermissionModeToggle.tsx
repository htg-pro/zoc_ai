/**
 * The Approval control — zoc-agent-chat-rebuild R11.1, R11.10, task 22.2.
 *
 * Feature: zoc-agent-chat-rebuild, task 22.2 (R11.1, R11.10).
 *
 * Permission_Mode, in the header, as a single trigger button that opens a popover to switch. It stays here
 * rather than moving to the composer beside Conversation_Mode because it is a *standing policy* that
 * outlives any Session, and R11.1 requires the active mode visible at all times — which the trigger
 * guarantees by always carrying the active mode's own shape and label, whether the popover is open or not.
 *
 * ## Two controls, one interaction, on purpose
 *
 * The composer's `ConversationModeControl` uses the same trigger-plus-popover pattern. Using a different
 * pattern to signal "different axis" would make one of them behave differently under the keyboard in order
 * to communicate something the labels already communicate. What distinguishes them is label, value
 * vocabulary, item shape, and position — all four, rather than any one.
 *
 * ## `ask` is displayed as `Confirm`, and the wire value does not change
 *
 * The mapping is `PERMISSION_MODE_LABELS` in `model-catalogue.ts`, where it can be asserted without mounting
 * this control. Display only: the value sent is `ask`.
 *
 * ## It never hides the active mode
 *
 * The header's container query drops the model name, then the context figure, then the session title. This
 * control is not in that order at all: R11.1 makes it the one mode that must always be visible, and
 * Conversation_Mode has the same guarantee under R32.1. The trigger's label is the active mode's name, so
 * collapsing the other two choices behind a click never hides which one is running.
 */
import { useState } from "react";
import { Check, ChevronDown, ShieldCheck, ShieldOff, ShieldQuestion } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { PermissionMode } from "../composer/mode-consequence";
import { PERMISSION_MODE_LABELS } from "./model-catalogue";

/** What each mode does, on the item, so the choice is explained where it is made. */
const DESCRIPTIONS: Readonly<Record<PermissionMode, string>> = {
  ask: "Ask before each change.",
  auto: "Make changes without asking. Destructive actions still ask.",
  deny: "Refuse every change. Reads and reports only.",
};

const GLYPHS: Readonly<Record<PermissionMode, typeof ShieldCheck>> = {
  ask: ShieldQuestion,
  auto: ShieldCheck,
  deny: ShieldOff,
};

/** Narrowest-permission first, matching the Mode control's own ordering. */
const ORDER: readonly PermissionMode[] = ["deny", "ask", "auto"];

export interface PermissionModeToggleProps {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  className?: string;
}

export function PermissionModeToggle({ value, onChange, className }: PermissionModeToggleProps) {
  const [open, setOpen] = useState(false);
  const ActiveGlyph = GLYPHS[value];

  return (
    <div
      className={cn("flex shrink-0 items-center gap-1.5", className)}
      data-zoc-approval-control={value}
    >
      <span
        style={{
          color: "var(--zoc-text-faint)",
          fontSize: "var(--zoc-text-label)",
          letterSpacing: "var(--zoc-tracking-label)",
        }}
      >
        Approval
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            // The active mode's own attributes, on the trigger: R11.1 is satisfied by the closed
            // button naming the mode, not by the popover it opens.
            data-zoc-approval-item={value}
            data-state="active"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={`${PERMISSION_MODE_LABELS[value]}. ${DESCRIPTIONS[value]}`}
            title={DESCRIPTIONS[value]}
            className={cn(
              "flex items-center gap-1 rounded-md px-1.5 py-0.5 outline-none",
              "bg-[color:var(--zoc-row-bg)] hover:bg-[color:var(--zoc-elev-2)]",
            )}
            style={{ color: "var(--zoc-text)", fontSize: "var(--zoc-text-label)" }}
          >
            <ActiveGlyph aria-hidden className="size-3 shrink-0" />
            {PERMISSION_MODE_LABELS[value]}
            <ChevronDown aria-hidden className="size-3 shrink-0 opacity-60" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="bottom" className="w-[220px] p-1.5">
          <div
            role="menu"
            // The accessible name is the question the control answers.
            aria-label="Approval policy — what Zoc AI may do without asking"
            className="space-y-0.5"
          >
            {ORDER.map((mode) => {
              const Glyph = GLYPHS[mode];
              const selected = mode === value;
              return (
                <button
                  key={mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-zoc-approval-item={mode}
                  data-state={selected ? "active" : "inactive"}
                  aria-label={`${PERMISSION_MODE_LABELS[mode]}. ${DESCRIPTIONS[mode]}`}
                  title={DESCRIPTIONS[mode]}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left",
                    selected
                      ? "bg-[color:var(--zoc-elev-2)]"
                      : "hover:bg-[color:var(--zoc-row-bg)]",
                  )}
                  style={{
                    color: selected ? "var(--zoc-text)" : "var(--zoc-text-muted)",
                    fontSize: "var(--zoc-text-label)",
                  }}
                  onClick={() => {
                    onChange(mode);
                    setOpen(false);
                  }}
                >
                  <Glyph aria-hidden className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">{PERMISSION_MODE_LABELS[mode]}</span>
                  {selected ? <Check aria-hidden className="size-3.5 shrink-0" /> : null}
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
