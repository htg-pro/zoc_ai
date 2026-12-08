/**
 * Elapsed-time and count formatting for values a human reads.
 *
 * Pure and dependency-free, which is the point: `MISSING` and the two compact
 * formatters were homed in `screens/overview-loader` and `screens/agent-chat-store`
 * respectively, and those two modules already import from each other's direction —
 * so §2.5's Activity screen, which needs both, could not have them without closing
 * an import cycle. A leaf module breaks it. Both original homes re-export, so the
 * dozen call sites that named them there still resolve.
 */

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * What a value with no producer renders as.
 *
 * The rule every screen in this app obeys: a number nobody measured is an em dash,
 * never `0`. `0` is a reading — "the user burned no tokens" — and claiming it where
 * the read failed or was never made is the most misleading thing a dashboard can
 * do, because it is indistinguishable from a working feed reporting nothing.
 */
export const MISSING = "—";

export interface ElapsedParts {
  hours: number;
  minutes: number;
  seconds: number;
}

/** Decompose a non-negative duration (ms) into H/M/S parts. */
export function elapsedParts(ms: number): ElapsedParts {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  return {
    hours: Math.floor(totalSeconds / 3600),
    minutes: Math.floor((totalSeconds % 3600) / 60),
    seconds: totalSeconds % 60,
  };
}

/** Format a non-negative duration (ms) as `HH:MM:SS`. */
export function formatElapsed(ms: number): string {
  const { hours, minutes, seconds } = elapsedParts(ms);
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

/** The export's "2h 41m", "4m 12s", "38s" — the largest two units that are non-zero. */
export function compactElapsed(ms: number | null): string {
  if (ms === null) return MISSING;
  const { hours, minutes, seconds } = elapsedParts(ms);
  if (hours > 0) return `${String(hours)}h ${String(minutes)}m`;
  if (minutes > 0) return `${String(minutes)}m ${String(seconds)}s`;
  return `${String(seconds)}s`;
}

/** The export's "48.2k" and "262k". One decimal below 10k of a unit, none above. */
export function compactCount(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return MISSING;
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  const [value, unit] = abs < 1_000_000 ? [n / 1000, "k"] : [n / 1_000_000, "M"];
  return `${Math.abs(value) < 100 ? value.toFixed(1) : String(Math.round(value))}${unit}`;
}

/**
 * A run id shortened to something a human can read back — git's own prefix length.
 *
 * Two screens draw where their design drew a git branch, because nothing in the event contract
 * carries one: §2.5's table row, and §2.6's `run #4182`. Both are the same claim ("this is which
 * run") about the same 36-character UUID, so they share the abbreviation rather than each
 * inventing a length.
 */
export function runRef(runId: string): string {
  return runId.slice(0, 8);
}

/**
 * "4 d ago", "1 w ago", "2 mos ago" — the sidebar's own relative age.
 *
 * Not {@link compactElapsed}, which pairs the two largest units ("2h 41m") because it is measuring a run's
 * duration. This is measuring *how long ago*, where a single coarse unit is what a human reads, and it is
 * the three abbreviations the export draws: `d`, `w`, `mos`. Weeks are kept as a unit rather than folded
 * into months because the export uses both.
 *
 * `now` is a parameter so the formatting is assertable without a clock.
 */
export function relativeAge(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return MISSING;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${String(days)} d ago`;
  const weeks = Math.floor(days / 7);
  if (days < 30) return `${String(weeks)} w ago`;
  const months = Math.floor(days / 30);
  return `${String(months)} mo${months === 1 ? "" : "s"} ago`;
}
