import { Gauge, RefreshCw, SlidersHorizontal, X } from "lucide-react";

import { Button, IconButton, Meter, gpuTempTone } from "@/components/ui";
import { cn } from "@/lib/utils";
import { SAMPLE_INTERVAL_MS, ramBreakdown, useRuntimeStats, vramSegments } from "@/shell/runtime";

/* ResourcePanel — 01-shell.md §1.2, the popover the three status-bar meters open.
 *
 * 328 × 349, anchored bottom-left at a 10px window inset. The shell (border,
 * radius, "no drop shadow") and the anchoring both live in `StatusBar.tsx`, which
 * owns the Radix Popover; this file is head + body + foot only.
 *
 * Measured in `png/38-status-bar-resource-panels.png`: the 34px head and 38px foot
 * are bg-2 strips against a bg-1 body, which the brief does not mention and the PNG
 * shows plainly.
 *
 * ## Every number here is derived from one reading
 *
 * §1.2: "Segment widths come from the same numbers, computed — never hand-tuned."
 * `vramSegments()` divides by `totalGb` and takes Free as the remainder, so the
 * stacked bar and its four legend rows always sum to the capacity even when a probe
 * reports segments that do not add up to `usedGb`.
 */

/** 328 less two 1px borders less the body's 11px padding either side. */
const BAR_WIDTH = 304;
/** §1.2: the utilisation rows use a 118px track and a fixed 44px value column. */
const ROW_TRACK = 118;

export interface ResourcePanelProps {
  onClose: () => void;
  onRefresh?: () => void;
  /** Frees the resident model's VRAM. Wired to the llama.cpp pool when its slice lands. */
  onUnload?: () => void;
  onOpenHardware?: () => void;
}

export function ResourcePanel({
  onClose,
  onRefresh,
  onUnload,
  onOpenHardware,
}: ResourcePanelProps) {
  const { ram, vram, cpu, gpu, model } = useRuntimeStats();
  const breakdown = ram ? ramBreakdown(ram) : null;

  return (
    <>
      <div className="box-border flex h-[34px] w-full shrink-0 flex-row items-center gap-2 border-b border-border bg-bg-2 px-[11px]">
        <Gauge size={13} strokeWidth={1.9} className="shrink-0 text-accent" aria-hidden />
        <span className="flex-1 whitespace-nowrap font-ui text-[12px] font-semibold text-text-0">
          System resources
        </span>
        <IconButton
          icon={RefreshCw}
          size={20}
          tone="muted"
          label="Refresh now"
          onClick={onRefresh}
        />
        <IconButton icon={X} size={20} tone="muted" label="Close" onClick={onClose} />
      </div>

      <div className="zoc-scroll flex w-full flex-1 flex-col gap-[11px] overflow-y-auto p-[11px]">
        {vram ? (
          <section className="flex w-full flex-col gap-[7px]">
            <Caption
              label={vram.gpuName ? `VRAM · ${vram.gpuName}` : "VRAM"}
              value={`${vram.usedGb.toFixed(1)} / ${vram.totalGb.toFixed(1)} GB`}
            />
            <VramBar vram={vram} />
          </section>
        ) : (
          <Unavailable label="VRAM" />
        )}

        <Divider />

        {ram ? (
          <section className="flex w-full flex-col gap-[7px]">
            <Caption
              label="System RAM"
              value={`${ram.usedGb.toFixed(1)} / ${ram.totalGb.toFixed(1)} GB`}
            />
            <Meter
              value={ram.usedGb / ram.totalGb}
              kind="ram"
              width={BAR_WIDTH}
              className="h-[8px]"
            />
            {breakdown ? (
              <span className="font-mono text-[10px] text-text-3">{breakdown}</span>
            ) : null}
          </section>
        ) : (
          <Unavailable label="System RAM" />
        )}

        <Divider />

        <section className="flex w-full flex-col gap-[6px]">
          {cpu ? (
            <UtilRow
              label={cpu.cores ? `CPU · ${cpu.cores} cores` : "CPU"}
              fraction={cpu.percent / 100}
              kind="cpu"
              value={`${Math.round(cpu.percent)}%`}
            />
          ) : null}
          {gpu ? (
            <>
              {/* Only when a busy-percentage has a producer. sysfs publishes the temperature and not
                  the utilisation, so this row is absent rather than showing a permanent 0 %. */}
              {gpu.utilPercent === undefined ? null : (
                <UtilRow
                  label="GPU"
                  fraction={gpu.utilPercent / 100}
                  kind="gpu"
                  value={`${Math.round(gpu.utilPercent)}%`}
                />
              )}
              {/* Warn-toned at any reading — §1.2 names this row warn the way it
                  names the two above it info and violet — and del from 90°C.
                  Fraction is over a 0–100°C span, the only scale a temperature has
                  here; the number beside it is the reading either way. */}
              <UtilRow
                label="GPU temp"
                fraction={gpu.tempC / 100}
                kind="gpu"
                tone={gpuTempTone(gpu.tempC) === "critical" ? "critical" : "warn"}
                value={`${Math.round(gpu.tempC)} °C`}
              />
            </>
          ) : null}
          {!cpu && !gpu ? <Unavailable label="Utilisation" /> : null}
        </section>
      </div>

      <div className="box-border flex h-[38px] w-full shrink-0 flex-row items-center gap-2 border-t border-border bg-bg-2 px-[11px]">
        <span className="flex-1 whitespace-nowrap font-mono text-[10px] text-text-3">
          sampled {SAMPLE_INTERVAL_MS / 1000}s
        </span>
        <Button size="sm" variant="ghost" className="bg-bg-3" disabled={!model} onClick={onUnload}>
          Unload model
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon={SlidersHorizontal}
          className="text-accent"
          onClick={onOpenHardware}
        >
          Hardware
        </Button>
      </div>
    </>
  );
}

function Divider() {
  return <span aria-hidden className="h-px w-full shrink-0 bg-border-2" />;
}

/** The uppercase caption / mono reading pair that heads the VRAM and RAM blocks. */
function Caption({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex w-full flex-row items-center gap-2">
      <span className="flex-1 whitespace-nowrap font-ui text-[10px] font-semibold uppercase tracking-[0.5px] text-text-3">
        {label}
      </span>
      <span className="whitespace-nowrap font-mono text-[10.5px] text-text-2">{value}</span>
    </div>
  );
}

/**
 * The VRAM bar, stacked when the segments are known and plain when they are not.
 *
 * `hardware_probe` reports used and total VRAM and cannot attribute either, so on
 * a real machine this draws the same single bar the RAM block does. The three-way
 * split appears only when a producer actually breaks the usage down; inventing the
 * split from the total would draw a "Model weights" figure nobody measured.
 */
function VramBar({ vram }: { vram: NonNullable<ReturnType<typeof useRuntimeStats>["vram"]> }) {
  const segments = vramSegments(vram);
  if (segments === null) {
    return (
      <Meter value={vram.usedGb / vram.totalGb} kind="vram" width={BAR_WIDTH} className="h-[8px]" />
    );
  }
  const { modelWeights, kvCache, otherApps, modelWeightsGb, kvCacheGb, otherAppsGb, freeGb } =
    segments;
  return (
    <>
      <span
        // The legend below is the accessible version of this: four labelled rows
        // with their values. Announcing the bar too would say every number twice.
        //
        // Percentage widths, not the Meter's rounded px, because three adjacent
        // rounded px widths would leave a 1–2px seam that reads as a fourth
        // segment; the track is `overflow-hidden` so the last cannot overflow.
        aria-hidden
        className="flex h-[8px] w-full shrink-0 flex-row overflow-hidden rounded-[4px] bg-bg-3"
      >
        <span className="h-full bg-accent" style={{ width: `${modelWeights * 100}%` }} />
        <span className="h-full bg-violet" style={{ width: `${kvCache * 100}%` }} />
        <span className="h-full bg-warn" style={{ width: `${otherApps * 100}%` }} />
      </span>
      <div className="flex w-full flex-col gap-[3px]">
        <Legend dot="bg-accent" name="Model weights" gb={modelWeightsGb} />
        <Legend dot="bg-violet" name="K/V cache" gb={kvCacheGb} />
        <Legend dot="bg-warn" name="Other GPU apps" gb={otherAppsGb} />
        {/* Free is the remainder, so this row is what makes the four sum to
            capacity. Its dot is border-2 — the empty part of the track. */}
        <Legend dot="bg-border-2" name="Free" gb={freeGb} />
      </div>
    </>
  );
}

function Legend({ dot, name, gb }: { dot: string; name: string; gb: number }) {
  return (
    <div className="flex w-full flex-row items-center gap-2">
      <span aria-hidden className={cn("size-[6px] shrink-0 rounded-full", dot)} />
      <span className="flex-1 whitespace-nowrap font-ui text-[11px] text-text-2">{name}</span>
      <span className="whitespace-nowrap font-mono text-[10.5px] text-text-3">
        {gb.toFixed(1)} GB
      </span>
    </div>
  );
}

function UtilRow({
  label,
  fraction,
  kind,
  tone,
  value,
}: {
  label: string;
  fraction: number;
  kind: "cpu" | "gpu";
  tone?: "base" | "warn" | "critical";
  value: string;
}) {
  return (
    <div className="flex w-full flex-row items-center gap-2">
      <span className="flex-1 truncate font-ui text-[11px] text-text-2">{label}</span>
      <Meter value={fraction} kind={kind} tone={tone} width={ROW_TRACK} />
      {/* Fixed 44px so the three readings form a column rather than a ragged edge. */}
      <span className="w-[44px] shrink-0 text-right font-mono text-[10.5px] text-text-2">
        {value}
      </span>
    </div>
  );
}

/** A block whose probe returned nothing. Keeps the panel's rhythm without drawing
 *  a zeroed bar, which would read as a machine with no memory. */
function Unavailable({ label }: { label: string }) {
  return (
    <section className="flex w-full flex-col gap-[7px]">
      <Caption label={label} value="—" />
      <span className="font-ui text-[11px] text-text-3">No reading from the hardware probe.</span>
    </section>
  );
}
