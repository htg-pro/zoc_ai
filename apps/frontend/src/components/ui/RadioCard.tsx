import { cn } from "@/lib/utils";
import { rovingDirection, rovingNext } from "@/lib/roving";
import { Badge, type BadgeTone } from "./Badge";

/* RadioCard — 64px tall selectable card. Onboarding uses it for the inference
 * runtime (03-onboarding.md §3.2) and the approval posture (§3.7).
 *
 *   <RadioCardGroup label="Approval posture" value={posture} onValueChange={set}
 *     options={[
 *       { value: "ask", title: "Ask every time", description: "…", trailing: "low", trailingTone: "add" },
 *       { value: "default", title: "Default approvals", description: "…", badge: "recommended" },
 *     ]} />
 *
 * Hand-rolled rather than Radix: `@radix-ui/react-radio-group` is not in this
 * workspace, and the whole contract is role + aria-checked + the roving
 * navigation that `lib/roving.ts` already owns for Segmented. Adding a dependency
 * for that would be more moving parts than the twenty lines below.
 */
export interface RadioCardOption<T extends string> {
  value: T;
  title: string;
  description?: string;
  /** Pill next to the title: "recommended" (accent), "slow"/"risky" (warn). */
  badge?: string;
  badgeTone?: BadgeTone;
  /** Right-aligned mono note: "≈ 38 tok/s", "low" / "medium" / "high". */
  trailing?: string;
  trailingTone?: "add" | "warn" | "del" | "neutral";
  disabled?: boolean;
}

export interface RadioCardGroupProps<T extends string> {
  options: RadioCardOption<T>[];
  value: T;
  onValueChange: (value: T) => void;
  label: string;
  className?: string;
}

const TRAILING = {
  add: "text-add",
  warn: "text-warn",
  del: "text-del",
  neutral: "text-text-3",
} as const;

export function RadioCardGroup<T extends string>({
  options,
  value,
  onValueChange,
  label,
  className,
}: RadioCardGroupProps<T>) {
  const activeIndex = options.findIndex((o) => o.value === value);

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn("flex flex-col gap-2", className)}
      onKeyDown={(event) => {
        const direction = rovingDirection(event.key);
        if (!direction) return;
        event.preventDefault();
        const next = rovingNext(options, activeIndex, direction);
        if (next >= 0) onValueChange(options[next]!.value);
      }}
    >
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={option.disabled}
            tabIndex={checked ? 0 : -1}
            onClick={() => onValueChange(option.value)}
            className={cn(
              "flex h-[64px] w-full items-center gap-3 rounded-card border bg-bg-2 px-4 text-left transition-colors duration-fast ease-out",
              checked ? "border-accent bg-accent-soft" : "border-border hover:border-border-2",
              "disabled:pointer-events-none disabled:opacity-40",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full border",
                checked ? "border-accent" : "border-border-2",
              )}
            >
              {checked ? <span className="block h-[7px] w-[7px] rounded-full bg-accent" /> : null}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
              <span className="flex items-center gap-2">
                <span className="truncate font-ui text-[13px] leading-none text-text-1">
                  {option.title}
                </span>
                {option.badge ? (
                  <Badge size="sm" tone={option.badgeTone ?? "accent"}>
                    {option.badge}
                  </Badge>
                ) : null}
              </span>
              {option.description ? (
                <span className="truncate font-ui text-[11px] leading-[1.35] text-text-3">
                  {option.description}
                </span>
              ) : null}
            </span>
            {option.trailing ? (
              <span
                className={cn(
                  "shrink-0 font-mono text-[11px]",
                  TRAILING[option.trailingTone ?? "neutral"],
                )}
              >
                {option.trailing}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
