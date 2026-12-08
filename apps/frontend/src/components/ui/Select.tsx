import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronsUpDown } from "lucide-react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";

/* Select — 00-foundation.md: bg-3 + border-2 + 7px radius, mono value,
 * `chevrons-up-down` 12px.
 *
 *   <Select value={strategy} onValueChange={set} label="Strategy"
 *           options={[{value:"even",label:"Split evenly"}, …]} />
 *
 * Radix owns the listbox semantics and typeahead. The trigger width is the
 * caller's job — settings rows pin it (the design's right column is a fixed
 * measure), popovers let it hug.
 */
export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  /** Accessible name. Settings rows pass the row title. */
  label: string;
  placeholder?: string;
  disabled?: boolean;
  size?: "sm" | "md";
  className?: string;
}

export function Select({
  value,
  onValueChange,
  options,
  label,
  placeholder,
  disabled,
  size = "md",
  className,
}: SelectProps) {
  return (
    <SelectPrimitive.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <SelectPrimitive.Trigger
        aria-label={label}
        className={cn(
          "inline-flex shrink-0 items-center justify-between gap-2 rounded-control border border-border-2 bg-bg-3 font-mono text-text-1 transition-colors duration-fast ease-out data-[placeholder]:text-text-3 disabled:pointer-events-none disabled:opacity-40",
          size === "sm" ? "h-[24px] px-2 text-[10.5px]" : "h-[28px] px-2.5 text-[11px]",
          className,
        )}
      >
        <SelectPrimitive.Value placeholder={placeholder} />
        <SelectPrimitive.Icon asChild>
          <ChevronsUpDown size={12} strokeWidth={1.9} className="shrink-0 text-text-3" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          sideOffset={4}
          className="zoc-scroll z-50 max-h-[280px] min-w-[var(--radix-select-trigger-width)] overflow-hidden overflow-y-auto rounded-control border border-border-2 bg-bg-2 p-1"
        >
          <SelectPrimitive.Viewport>
            {options.map((option) => (
              <SelectItem key={option.value} option={option} />
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

const SelectItem = forwardRef<HTMLDivElement, { option: SelectOption }>(function SelectItem(
  { option },
  ref,
) {
  return (
    <SelectPrimitive.Item
      ref={ref}
      value={option.value}
      disabled={option.disabled}
      className="flex cursor-default select-none items-center gap-2 rounded-chip px-2 py-1.5 font-mono text-[11px] text-text-2 outline-none data-[highlighted]:bg-bg-3 data-[highlighted]:text-text-1 data-[disabled]:opacity-40"
    >
      <SelectPrimitive.ItemIndicator className="flex w-3 shrink-0 justify-center">
        <Check size={11} strokeWidth={2.2} className="text-accent" />
      </SelectPrimitive.ItemIndicator>
      <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
      {option.hint ? <span className="ml-auto text-[10px] text-text-3">{option.hint}</span> : null}
    </SelectPrimitive.Item>
  );
});
