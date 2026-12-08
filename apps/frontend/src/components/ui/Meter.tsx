import { cn } from "@/lib/utils";
import { TRACK_WIDTH, memoryTone, type MeterKind, type MeterProps } from "./meter-values";

/* Meter — 01-shell.md §"StatusBar": a 44×5 track with a rounded fill.
 *
 *   <Meter value={vram.used / vram.total} kind="vram" />
 *
 * `fill = round(value × 44)` is spelled out in the brief, so the width is
 * computed in px rather than as a percentage — a percentage of a flex-shrunk
 * track would drift by a subpixel and the QA checklist measures this bar.
 */

/* Base tone per meter, from 01-shell.md §1.2's item list and the ResourcePanel's
 * utilisation block: VRAM accent, RAM info, CPU info, GPU violet. Only VRAM and
 * RAM are memory, so only they cross to warn/del on fill — a GPU at 99%
 * utilisation is a working GPU, not a warning. */
const BASE: Record<MeterKind, string> = {
  vram: "bg-accent",
  ram: "bg-info",
  cpu: "bg-info",
  gpu: "bg-violet",
};

export function Meter({ value, kind = "vram", tone, width = TRACK_WIDTH, className }: MeterProps) {
  const fraction = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  // Only memory escalates on fill. A GPU pinned at 99% is a busy GPU, and a
  // 16-core CPU at 90% is a compile — neither is a warning, and colouring them
  // like one would train the eye to ignore the two meters that mean it.
  const resolved = tone ?? (kind === "vram" || kind === "ram" ? memoryTone(fraction) : "base");
  return (
    <span
      // Decorative: the adjacent text ("8.2 / 24.0 GB") is the accessible value,
      // so announcing the bar too would double every stat read.
      aria-hidden
      className={cn(
        "inline-block h-[5px] shrink-0 overflow-hidden rounded-full bg-bg-3",
        className,
      )}
      style={{ width }}
    >
      <span
        className={cn(
          // 120ms, not the 180ms `duration-base`: §1.2 says "never animate width
          // per token; ease 120ms on change only", and at 1Hz a 180ms tween is
          // still easing when the next sample lands.
          "block h-full rounded-full transition-[width] duration-fast ease-out",
          resolved === "critical" ? "bg-del" : resolved === "warn" ? "bg-warn" : BASE[kind],
        )}
        style={{ width: Math.round(fraction * width) }}
      />
    </span>
  );
}
