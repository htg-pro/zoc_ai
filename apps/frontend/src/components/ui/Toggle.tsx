import * as SwitchPrimitive from "@radix-ui/react-switch";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";

/* Toggle — 00-foundation.md: 34×18 track, 14px knob; on = accent track +
 * on-accent knob, off = bg-3 track + text-3 knob.
 *
 *   <Toggle checked={v} onCheckedChange={set} label="Stream responses" />
 *
 * Radix Switch already renders role="switch" + aria-checked, which 06-polish
 * §6.3 requires. `label` becomes aria-label when the row's visible title is not
 * programmatically associated (SettingRow wires `id`/`aria-labelledby` instead).
 */
export interface ToggleProps extends SwitchPrimitive.SwitchProps {
  label?: string;
}

export const Toggle = forwardRef<HTMLButtonElement, ToggleProps>(function Toggle(
  { className, label, ...props },
  ref,
) {
  return (
    <SwitchPrimitive.Root
      ref={ref}
      aria-label={label}
      className={cn(
        "relative inline-flex h-[18px] w-[34px] shrink-0 items-center rounded-full border border-border-2 transition-colors duration-fast ease-out data-[state=checked]:border-accent data-[state=checked]:bg-accent data-[state=unchecked]:bg-bg-3 disabled:pointer-events-none disabled:opacity-40",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "block h-[14px] w-[14px] rounded-full transition-transform duration-fast ease-out",
          "translate-x-[2px] data-[state=checked]:translate-x-[18px]",
          "bg-text-3 data-[state=checked]:bg-on-accent",
        )}
      />
    </SwitchPrimitive.Root>
  );
});
