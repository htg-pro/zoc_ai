/**
 * The Conversation_Mode control — zoc-agent-chat-rebuild R11.10, R32.1, R32.2, task 20.2.
 *
 * Feature: zoc-agent-chat-rebuild, task 20.2 (R11.10, R32.1, R32.2).
 *
 * `Ask` / `Plan` / `Agent`, leftmost in the composer's control row, labelled **Mode**. A single trigger
 * button showing the active mode, opening a popover to switch — the same primitive and interaction the
 * header's Approval control uses, deliberately: the two axes are siblings, and using a different pattern
 * to signal "different axis" would make one of them behave differently under the keyboard in order to
 * communicate something the labels already say.
 *
 * ## Why the shapes come from the timeline
 *
 * Hollow circle, list glyph, filled circle — the vocabulary the tool timeline already teaches, where a
 * hollow circle is a read and a filled one is a write. So the control says what each mode *does* in a
 * language the transcript has been teaching since the first Run, and R21.7 holds without colour.
 *
 * ## Why the active mode is still always visible
 *
 * R32.1 requires the active Conversation_Mode to be visible at all times. The trigger button itself
 * carries the active mode's shape and label whether the popover is open or closed — `data-zoc-mode-item`
 * and `data-state="active"` sit on the trigger, not just on a menu row that can be scrolled past — so
 * collapsing the other two options behind a click never hides which one is running.
 *
 * ## Why the mode is submitted from here and nowhere else
 *
 * R32.2 retires `routeModeForPrompt`, the prompt-text inspection that rewrote a selected `agent` to `ask`.
 * The mode the Run executes is the mode this control holds, and Property 75 asserts it against drafts
 * seeded with that router's own trigger vocabulary.
 */
import { useState } from "react";
import { Check, ChevronDown, Circle, CircleDot, List } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { ConversationMode } from "@zoc-studio/shared-types";

interface ModeItem {
  readonly mode: ConversationMode;
  readonly label: string;
  /** One sentence, on the item itself, so the choice is explained where it is made. */
  readonly description: string;
  readonly Glyph: typeof Circle;
}

/**
 * The three items, narrowest capability first.
 *
 * Ordered by what each mode may attempt rather than by frequency of use: a control whose left end is the
 * safest option is one a user can reason about, and it matches the Approval control's own ordering.
 */
const ITEMS: readonly ModeItem[] = [
  {
    mode: "ask",
    label: "Ask",
    description: "Answers questions and reads files. Changes nothing.",
    // Hollow: the timeline's read shape.
    Glyph: Circle,
  },
  {
    mode: "plan",
    label: "Plan",
    description: "Proposes a plan for you to review before anything changes.",
    Glyph: List,
  },
  {
    mode: "agent",
    label: "Agent",
    description: "Works on its own, within the approval settings.",
    // Filled: the timeline's write shape.
    Glyph: CircleDot,
  },
];

export interface ConversationModeControlProps {
  value: ConversationMode;
  onChange: (mode: ConversationMode) => void;
  className?: string;
}

export function ConversationModeControl({
  value,
  onChange,
  className,
}: ConversationModeControlProps) {
  const [open, setOpen] = useState(false);
  // Falls back to the last item only if `value` were ever something outside `ITEMS`, which the
  // `ConversationMode` type does not allow — the fallback exists so the trigger never renders empty.
  const active = ITEMS.find((item) => item.mode === value) ?? ITEMS[ITEMS.length - 1]!;

  return (
    <div className={cn("flex items-center gap-1.5", className)} data-zoc-mode-control="">
      <span
        // A visible label, not a placeholder: two three-value controls in one row need naming, and
        // "Mode" beside "Approval" is what tells a user they are different axes.
        id="zoc-conversation-mode-label"
        style={{
          color: "var(--zoc-text-faint)",
          fontSize: "var(--zoc-text-label)",
          letterSpacing: "var(--zoc-tracking-label)",
        }}
      >
        Mode
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            // The active mode's own attributes, on the trigger: R32.1 is satisfied by the closed
            // button naming the mode, not by the popover it opens.
            data-zoc-mode-item={active.mode}
            data-state="active"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-labelledby="zoc-conversation-mode-label"
            aria-label={`${active.label}. ${active.description}`}
            title={active.description}
            className={cn(
              "flex items-center gap-1 rounded-md px-1.5 py-0.5 outline-none",
              "bg-[color:var(--zoc-row-bg)] hover:bg-[color:var(--zoc-elev-2)]",
            )}
            style={{ color: "var(--zoc-text)", fontSize: "var(--zoc-text-label)" }}
          >
            <active.Glyph aria-hidden className="size-3 shrink-0" />
            <span className="zoc-mode-item-text">{active.label}</span>
            <ChevronDown aria-hidden className="size-3 shrink-0 opacity-60" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="top" className="w-[240px] p-1.5">
          <div
            role="menu"
            // The accessible name is the question the control answers, rather than its own noun.
            aria-label="Conversation mode — what Zoc AI may attempt this turn"
            className="space-y-0.5"
          >
            {ITEMS.map((item) => {
              const selected = item.mode === value;
              return (
                <button
                  key={item.mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-zoc-mode-item={item.mode}
                  data-state={selected ? "active" : "inactive"}
                  // The description rides on the item, so the difference between the three is readable
                  // at the point of choosing rather than in a tooltip nobody opens.
                  aria-label={`${item.label}. ${item.description}`}
                  title={item.description}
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
                    onChange(item.mode);
                    setOpen(false);
                  }}
                >
                  <item.Glyph aria-hidden className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">{item.label}</span>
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
