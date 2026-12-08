import { forwardRef } from "react";

import { cn } from "@/lib/utils";

/* Slider — a native `input[type=range]`.
 *
 *   <Slider label="Context length" min={4096} max={131072} step={4096}
 *           value={n} onChange={set} valueText={`${n / 1024}k tokens`} />
 *
 * Native because the platform already ships the whole slider contract:
 * role="slider", aria-valuenow/min/max, arrow + Home/End + PageUp/PageDown, drag,
 * and touch. 06-polish.md §6.3 only adds `aria-valuetext`, which is one attribute
 * on the native element — a JS reimplementation would be several hundred lines to
 * arrive back at the same semantics.
 *
 * The filled portion is a gradient on the track (the standard trick) so there is
 * no second element to keep in sync with the thumb. Thumb + track geometry lives
 * in `.zoc-range` in theme.css, because ::-webkit-slider-thumb is unreachable
 * from a utility class.
 */
export interface SliderProps extends Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  "onChange" | "value" | "type"
> {
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  /** Accessible name. Pass the row title when used inside a SettingRow. */
  label?: string;
  /** Human-readable value: "32k tokens", "0.7 (balanced)", "24 of 48 layers". */
  valueText?: string;
}

export const Slider = forwardRef<HTMLInputElement, SliderProps>(function Slider(
  { value, onChange, min, max, step = 1, label, valueText, className, disabled, ...props },
  ref,
) {
  const span = max - min;
  const pct = span > 0 ? ((Math.min(max, Math.max(min, value)) - min) / span) * 100 : 0;
  return (
    <input
      ref={ref}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      disabled={disabled}
      aria-label={label}
      aria-valuetext={valueText}
      onChange={(e) => onChange(Number(e.currentTarget.value))}
      className={cn("zoc-range h-[14px] w-full min-w-0 cursor-pointer", className)}
      style={{
        background: `linear-gradient(to right, var(--color-accent) 0 ${pct}%, var(--color-bg-3) ${pct}% 100%)`,
      }}
      {...props}
    />
  );
});
