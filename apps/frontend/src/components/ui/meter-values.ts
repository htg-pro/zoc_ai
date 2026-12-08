/** Default status-bar track width in pixels. */
export const TRACK_WIDTH = 44;

/* Shared by meter fills and adjacent labels. The brief requires thresholds in
 * one THRESHOLDS const rather than inline in components. */
export const THRESHOLDS = {
  /** Fraction of capacity. ≥ warn → warn tone, ≥ critical → del tone. */
  memory: { warn: 0.85, critical: 0.95 },
  /** Degrees Celsius. */
  gpuTemp: { warn: 80, critical: 90 },
} as const;

export type MeterKind = "vram" | "ram" | "cpu" | "gpu";

/** The tone a *value* earns, so the meter fill and its numeric label always agree. */
export function memoryTone(fraction: number): "base" | "warn" | "critical" {
  if (fraction >= THRESHOLDS.memory.critical) return "critical";
  if (fraction >= THRESHOLDS.memory.warn) return "warn";
  return "base";
}

export function gpuTempTone(celsius: number): "base" | "warn" | "critical" {
  if (celsius >= THRESHOLDS.gpuTemp.critical) return "critical";
  if (celsius >= THRESHOLDS.gpuTemp.warn) return "warn";
  return "base";
}

export interface MeterProps {
  /** 0–1. Values outside the range are clamped, so a bad probe cannot overflow the track. */
  value: number;
  kind?: MeterKind;
  /** Overrides the value-derived tone. Pass when the tone comes from temperature, not fill. */
  tone?: "base" | "warn" | "critical";
  /** Track width in px. The status bar uses the 44 default; ResourcePanel's rows are 118. */
  width?: number;
  className?: string;
}
