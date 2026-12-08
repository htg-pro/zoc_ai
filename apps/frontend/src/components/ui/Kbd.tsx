import { cn } from "@/lib/utils";

/* Kbd — the shortcut hint. Mono, 10px, bg-3, 4px radius.
 *
 *   <Kbd>⌘K</Kbd>            <Kbd keys={["^", "⌥", "R"]} />
 *
 * `keys` renders each cap separately (the sidebar rail hints show `^⌥R` as one
 * cap in the PNGs, so the default single-child form is the common case).
 *
 * Glyphs, not words: 06-polish.md §6.2 writes the registry with ⌘/^/⌥/⇧, and
 * `formatShortcut()` in src/keyboard/shortcuts.ts is the only place that decides
 * ⌘ vs Ctrl per platform — this atom just draws what it is handed.
 */
export interface KbdProps extends React.HTMLAttributes<HTMLElement> {
  keys?: string[];
}

export function Kbd({ keys, className, children, ...props }: KbdProps) {
  if (keys) {
    return (
      <span className="inline-flex shrink-0 items-center gap-[3px]" {...props}>
        {keys.map((key) => (
          <Kbd key={key} className={className}>
            {key}
          </Kbd>
        ))}
      </span>
    );
  }
  return (
    <kbd
      className={cn(
        "inline-flex h-[17px] min-w-[17px] shrink-0 items-center justify-center rounded-[4px] border border-border-2 bg-bg-3 px-1 font-mono text-[10px] leading-none text-text-3",
        className,
      )}
      {...props}
    >
      {children}
    </kbd>
  );
}
