import { useId } from "react";

import { cn } from "@/lib/utils";
import { rovingDirection, rovingNext } from "@/lib/roving";

/* Segmented — 00-foundation.md: 2–3 slots, the OFF|ON pattern.
 *   active ON  = accent fill + on-accent label
 *   active OFF = border-2 frame + text-1 label
 *   inactive   = transparent + text-3
 *
 *   <Segmented value={g.enabled} onChange={set}
 *              options={[{value:false,label:"OFF"},{value:true,label:"ON"}]}
 *              accentValue={true} label="GPU 0 offload" />
 *
 * `accentValue` names the one slot that earns the accent fill when active. A
 * neutral pair (Unified | Split) omits it, so whichever slot is active gets the
 * border-2 treatment and neither reads as "the good one".
 *
 * 06-polish §6.3 requires a radiogroup, so this is a real radiogroup with
 * roving tabindex — arrow keys move, Space/Enter select, one tab stop.
 */
export interface SegmentedOption<T> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SegmentedProps<T> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** The slot that renders as an accent fill when active. */
  accentValue?: T;
  /** Accessible name for the group. */
  label: string;
  size?: "sm" | "md";
  className?: string;
}

export function Segmented<T extends string | number | boolean>({
  options,
  value,
  onChange,
  accentValue,
  label,
  size = "md",
  className,
}: SegmentedProps<T>) {
  const groupId = useId();
  const activeIndex = options.findIndex((o) => o.value === value);

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-control border border-border-2 bg-bg-3 p-[2px]",
        className,
      )}
      onKeyDown={(e) => {
        const direction = rovingDirection(e.key);
        if (!direction) return;
        e.preventDefault();
        const next = rovingNext(options, activeIndex, direction);
        if (next >= 0) onChange(options[next]!.value);
      }}
    >
      {options.map((option) => {
        const active = option.value === value;
        const accent = active && accentValue !== undefined && option.value === accentValue;
        return (
          <button
            key={String(option.value)}
            id={`${groupId}-${String(option.value)}`}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={option.disabled}
            // Roving tabindex: the group is one tab stop (06-polish §6.2).
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(option.value)}
            className={cn(
              "rounded-[5px] font-mono font-medium transition-colors duration-fast ease-out disabled:pointer-events-none disabled:opacity-40",
              size === "sm" ? "h-[20px] px-2 text-[10px]" : "h-[22px] px-2.5 text-[10.5px]",
              accent && "bg-accent text-on-accent",
              active && !accent && "border border-border-2 text-text-1",
              !active && "text-text-3 hover:text-text-2",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
