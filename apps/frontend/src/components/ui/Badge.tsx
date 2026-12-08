import { cn } from "@/lib/utils";

/* Badge — the status pill. 00-foundation.md lists `Pill`/`Badge` as one
 * primitive, so `Pill` is an alias, not a second component.
 *
 *   <Badge tone="add">passing</Badge>
 *   <Badge tone="warn" dot>degraded</Badge>
 *   <Badge tone="info" soft={false}>3</Badge>
 *
 * Soft is the default: a tinted background at the *-soft alpha with the full
 * colour as the label. That is how every status reads in the PNGs — never a
 * saturated fill, which would compete with the accent.
 */
export type BadgeTone = "neutral" | "accent" | "add" | "warn" | "del" | "info" | "violet";

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  /** Leading 5px status dot. */
  dot?: boolean;
  size?: "sm" | "md";
  /** Off = text only, no tinted background. Used inline in dense tables. */
  soft?: boolean;
}

const TONE: Record<BadgeTone, { text: string; bg: string; dot: string }> = {
  neutral: { text: "text-text-2", bg: "bg-bg-3", dot: "bg-text-3" },
  accent: { text: "text-accent", bg: "bg-accent-soft", dot: "bg-accent" },
  add: { text: "text-add", bg: "bg-add-soft", dot: "bg-add" },
  warn: { text: "text-warn", bg: "bg-warn-soft", dot: "bg-warn" },
  del: { text: "text-del", bg: "bg-del-soft", dot: "bg-del" },
  info: { text: "text-info", bg: "bg-info-soft", dot: "bg-info" },
  violet: { text: "text-violet", bg: "bg-violet-soft", dot: "bg-violet" },
};

export function Badge({
  tone = "neutral",
  dot = false,
  size = "md",
  soft = true,
  className,
  children,
  ...props
}: BadgeProps) {
  const t = TONE[tone];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-chip font-mono font-medium",
        size === "sm" ? "h-[17px] px-1.5 text-[9.5px]" : "h-[19px] px-2 text-[10px]",
        t.text,
        soft && t.bg,
        className,
      )}
      {...props}
    >
      {dot ? (
        <span className={cn("h-[5px] w-[5px] shrink-0 rounded-full", t.dot)} aria-hidden />
      ) : null}
      {children}
    </span>
  );
}

export { Badge as Pill };
