import type { LucideIcon } from "lucide-react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";

/* IconButton — 26px square, bg-3 on hover, border-2, 13–14px icon.
 * 00-foundation.md §"Primitives"; a11y contract from 06-polish.md §6.3:
 * "Every IconButton has an aria-label matching its tooltip."
 *
 *   <IconButton icon={Search} label="Search sessions" />
 *   <IconButton icon={X} label="Close" size={20} />          // panel heads
 *   <IconButton icon={Send} label="Send" tone="accent" />
 */
export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  /** Required: this is the accessible name and the tooltip string. */
  label: string;
  /** Square edge. 26 is the default; panel heads use 20, composer send uses 28. */
  size?: number;
  /**
   * Glyph size, when it does not follow the box. The titlebar's window controls
   * are a 26px box around a **12px** glyph — that pairing is what makes them read
   * lighter than the seven app buttons beside them at the same size.
   */
  iconSize?: number;
  tone?: "default" | "accent" | "del" | "muted";
  /** Draws the 1px border-2 frame. Off for toolbar buttons that sit on chrome. */
  bordered?: boolean;
  active?: boolean;
}

const TONE = {
  default: "text-text-2 hover:text-text-1",
  accent: "text-accent hover:brightness-110",
  del: "text-del hover:brightness-110",
  muted: "text-text-3 hover:text-text-2",
} as const;

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    icon: Icon,
    label,
    size = 26,
    iconSize,
    tone = "default",
    bordered = false,
    active = false,
    className,
    type,
    ...props
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? "button"}
      aria-label={label}
      title={label}
      style={{ width: size, height: size }}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-chip transition-colors duration-fast ease-out hover:bg-bg-3 disabled:pointer-events-none disabled:opacity-40",
        bordered && "border border-border-2 bg-bg-3",
        active && "bg-bg-3 text-text-1",
        TONE[tone],
        className,
      )}
      {...props}
    >
      <Icon size={iconSize ?? (size >= 26 ? 14 : 13)} strokeWidth={1.9} aria-hidden />
    </button>
  );
});
