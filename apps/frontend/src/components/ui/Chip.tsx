import type { LucideIcon } from "lucide-react";
import { ChevronDown } from "lucide-react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";

/* Chip — 00-foundation.md §"Primitives": 24–26px, bg-3, border-2, mono 11px
 * label, optional leading icon, optional trailing chevron (menu trigger).
 *
 *   <Chip icon={Folder}>zoc_canvas</Chip>                        // static
 *   <Chip icon={Cpu} menu onClick={openModelSwitcher}>qwen3-coder-30b · Q4_K_M</Chip>
 *   <Chip selected onClick={toggle}>Interactive</Chip>            // toggleable
 *
 * `selected` is the accent-soft state the feedback reason chips and the
 * Working Page option chips use (02-main-screens.md §2.2, §2.6).
 *
 * ## A label chip is a `<span>`, not a disabled button
 *
 * A chip with no `onClick` and no `menu` is metadata — the quantisation stamp, a tag, a branch name —
 * and it renders as a span. It used to render a disabled `<button>` with `tabIndex={-1}`, which read the
 * same to a keyboard user but is **invalid HTML inside another button**: §3.3's model card is a button
 * with tag chips in it, and React's `validateDOMNesting` fires on every render of it. Browsers are
 * entitled to re-parent nested buttons, which moves the tags out of the card.
 *
 * The span carries no `disabled` and no ref: neither means anything on a label, and forwarding a ref to
 * something that is not a control would let a caller believe it had a handle on one.
 */
export interface ChipProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: LucideIcon;
  /** Renders the trailing `chevron-down`, marking this as a menu trigger. */
  menu?: boolean;
  selected?: boolean;
  tone?: "default" | "accent" | "add" | "warn" | "del";
  size?: "sm" | "md";
}

const TONE = {
  default: "text-text-2",
  accent: "text-accent",
  add: "text-add",
  warn: "text-warn",
  del: "text-del",
} as const;

export const Chip = forwardRef<HTMLButtonElement, ChipProps>(function Chip(
  {
    icon: Icon,
    menu = false,
    selected = false,
    tone = "default",
    size = "md",
    className,
    children,
    type,
    disabled,
    onClick,
    ...props
  },
  ref,
) {
  const interactive = Boolean(onClick) || menu;
  const shell = cn(
    "inline-flex shrink-0 items-center gap-1.5 rounded-chip border font-mono transition-colors duration-fast ease-out disabled:pointer-events-none",
    size === "sm" ? "h-[22px] px-2 text-[10.5px]" : "h-[25px] px-2.5 text-[11px]",
    selected
      ? "border-accent bg-accent-soft text-accent"
      : cn("border-border-2 bg-bg-3", TONE[tone]),
    interactive && !selected && "hover:border-border-2 hover:text-text-1",
    className,
  );
  const inner = (
    <>
      {Icon ? <Icon size={12} strokeWidth={1.9} aria-hidden /> : null}
      <span className="truncate">{children}</span>
      {menu ? (
        <ChevronDown size={12} strokeWidth={1.9} className="-mr-0.5 text-text-3" aria-hidden />
      ) : null}
    </>
  );

  if (!interactive) {
    // `disabled` and `type` are button-only attributes, so they are dropped rather than spread onto a
    // span; everything else a caller passes (`title`, `aria-*`, `data-*`) is a global.
    return (
      <span className={shell} {...props}>
        {inner}
      </span>
    );
  }

  return (
    <button
      ref={ref}
      type={type ?? "button"}
      disabled={disabled}
      // A non-interactive chip is a label, not a control: keep it off the tab
      // ring so keyboard users are not walked through decorative metadata.
      aria-pressed={onClick && !menu ? selected : undefined}
      onClick={onClick}
      className={cn(shell, "disabled:opacity-100")}
      {...props}
    >
      {inner}
    </button>
  );
});
