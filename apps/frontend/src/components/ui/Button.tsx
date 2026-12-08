import { cva, type VariantProps } from "class-variance-authority";
import type { LucideIcon } from "lucide-react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";

/* Button — 00-foundation.md §"Primitives".
 *
 *   <Button>Save</Button>                            primary, md
 *   <Button variant="secondary" icon={Download}>Export CSV</Button>
 *   <Button variant="ghost" size="sm">Skip</Button>
 *   <Button variant="danger">Delete workspace</Button>
 *
 * The label on a primary button is --color-on-accent, never white: at 12px on
 * #35D0A5 white sits near 1.9:1 and the accent green is bright enough that the
 * dark label is the accessible pairing, not a stylistic one.
 */
const button = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control font-ui font-medium transition-colors duration-fast ease-out disabled:pointer-events-none disabled:opacity-40",
  {
    variants: {
      variant: {
        primary: "bg-accent text-on-accent hover:brightness-105 active:brightness-95",
        // brightness rather than a fifth surface token: the palette stops at
        // bg-3 and the QA grep (06-polish §6.5) fails on a raw hex here.
        secondary: "border border-border-2 bg-bg-3 text-text-1 hover:brightness-125",
        ghost: "bg-transparent text-text-2 hover:bg-bg-3 hover:text-text-1",
        danger: "border border-del bg-transparent text-del hover:bg-del-soft",
      },
      size: {
        sm: "h-[28px] px-2.5 text-[11.5px]",
        md: "h-[32px] px-3 text-[12px]",
        lg: "h-[42px] px-4 text-[12.5px]",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof button> {
  /** Leading lucide icon. Sized to the slot so the label baseline never shifts. */
  icon?: LucideIcon;
  /** Trailing lucide icon (e.g. `chevron-right` on a deep link). */
  iconRight?: LucideIcon;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant, size, icon: Icon, iconRight: IconRight, children, type, ...props },
  ref,
) {
  const glyph = size === "lg" ? 15 : 13;
  return (
    <button
      ref={ref}
      // A button inside a form defaults to submit and would reload the webview.
      type={type ?? "button"}
      className={cn(button({ variant, size }), className)}
      {...props}
    >
      {Icon ? <Icon size={glyph} strokeWidth={1.9} aria-hidden /> : null}
      {children}
      {IconRight ? <IconRight size={glyph} strokeWidth={1.9} aria-hidden /> : null}
    </button>
  );
});
