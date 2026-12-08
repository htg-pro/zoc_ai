/**
 * §3.2 Hardware — "We found your hardware".
 *
 * ## The probe was extended so this screen could keep its own promise
 *
 * "ZOC picked a runtime that matches your GPU. Everything below is detected, not guessed." It was not:
 * `probe_hardware` returned three nullable numbers, so the step drew `model —· driver —`, offered CUDA /
 * Vulkan / CPU, and preselected **CUDA on every machine** — including the AMD one this was written on,
 * where CUDA cannot load at all. `crates/hardware-probe` now also reads the PCI vendor, the bound kernel
 * driver, the card count, the CPU brand and its core/thread split, all from the same DRM card the VRAM
 * figure came from. `recommendedRuntime` turns the driver into the selection.
 *
 * ROCm is the fourth card, for the same reason: it is AMD's compute stack, llama.cpp ships a HIP backend,
 * and without it an AMD user's only accelerated option was a runtime for someone else's hardware.
 *
 * What still has no producer is the GPU's *marketing name* (`NVIDIA RTX 4070`) and the AVX flags: neither
 * is in DRM sysfs, and reading them would mean shelling out to `nvidia-smi`/`lscpu` from a 500 ms probe.
 * Those stay `—`. The vendor and driver are what the runtime choice actually needs.
 *
 * ## No mono tok/s cell on the runtime cards
 *
 * §3.2 asks for one on the right of each card. Nothing on this machine has measured throughput before
 * the first run, and the export does not draw the cell — it puts the expectation in each card's
 * description instead ("30-45 tok/s on a 30B MoE"), hedged as prose. A right-aligned mono figure
 * reads as a reading, so the description keeps it and the trailing slot stays empty.
 */

import { Cpu } from "lucide-react";
import { useEffect } from "react";

import { Button, RadioCardGroup, Skeleton, StatTile, WarnStrip } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";

import type { HardwareProfile } from "@/lib/tauri-bridge";

import { OnboardingBar, StepLayout } from "./OnboardingChrome";
import { describeGpu, recommendedRuntime, type RuntimeBackend, useOnboarding } from "./store";

export interface HardwareStepProps {
  onContinue: () => void;
  onBack: () => void;
  onSkip: () => void;
}

interface RuntimeOption {
  value: RuntimeBackend;
  title: string;
  description: string;
  badge?: string;
  badgeTone?: "accent" | "warn";
  disabled?: boolean;
}

/**
 * The four backends, with the recommendation and the mismatch warnings computed from the probe.
 *
 * A card the machine cannot load is **disabled** rather than hidden: seeing "CUDA — needs an NVIDIA card"
 * is how a user learns why their AMD machine is on ROCm, and hiding it would look like the app had simply
 * forgotten CUDA exists. `RadioCardGroup`'s roving navigation already skips disabled entries.
 */
function runtimeOptions(hardware: HardwareProfile | null): RuntimeOption[] {
  const recommended = recommendedRuntime(hardware);
  const driver = (hardware?.gpu_driver ?? "").toLowerCase();
  const vendor = (hardware?.gpu_vendor ?? "").toLowerCase();
  const probed = hardware !== null;
  // Only claim a mismatch when something was actually read; outside the desktop shell nothing is known and
  // every card stays selectable.
  const nvidia = !probed || driver === "nvidia" || driver === "nvidia_drm" || vendor === "nvidia";
  const amd = !probed || driver === "amdgpu" || vendor === "amd";
  const anyGpu = !probed || (hardware?.gpu_count ?? 0) > 0;

  const badge = (value: RuntimeBackend) =>
    value === recommended ? { badge: "recommended", badgeTone: "accent" as const } : {};

  return [
    {
      value: "cuda",
      title: "CUDA",
      description: nvidia
        ? "Full GPU offload on an NVIDIA card. The fastest option where it is available."
        : `Needs an NVIDIA card on the proprietary driver. This machine reports ${describeGpu(hardware)}.`,
      disabled: !nvidia,
      ...badge("cuda"),
    },
    {
      value: "rocm",
      title: "ROCm",
      description: amd
        ? "Full GPU offload on an AMD card — AMD's equivalent of CUDA, through llama.cpp's HIP backend."
        : `Needs an AMD card on amdgpu. This machine reports ${describeGpu(hardware)}.`,
      disabled: !amd,
      ...badge("rocm"),
    },
    {
      value: "vulkan",
      title: "Vulkan",
      description: anyGpu
        ? "Vendor-neutral GPU offload when the driver and selected engine support it. Setup verifies compatibility before continuing."
        : "No GPU was detected, so there is nothing for Vulkan to offload to.",
      disabled: !anyGpu,
      ...badge("vulkan"),
    },
    {
      value: "cpu",
      title: "CPU only",
      description:
        "No GPU offload. Setup checks that your chosen model can generate using system memory.",
      ...(recommended === "cpu"
        ? { badge: "recommended", badgeTone: "accent" as const }
        : { badge: "slow", badgeTone: "warn" as const }),
    },
  ];
}

/** "an AMD card on amdgpu", for the sentence that explains why a card is unavailable. Shared with
 *  Settings → Runtime, so it lives in `store.ts` beside the verdict it explains. */

export function HardwareStep({ onContinue, onBack, onSkip }: HardwareStepProps) {
  const { hardware, hardwareState, runtime, setRuntime, probe } = useOnboarding();

  /* The probe fires from the step rather than from the flow, because it is this step's reading and
   * §3.2's promise ("detected, not guessed") is only kept if it is re-taken on arrival. The `idle`
   * guard is what stops a back-navigation re-probing; `probe()` guards `probing` itself. */
  useEffect(() => {
    if (hardwareState === "idle") void probe();
  }, [hardwareState, probe]);

  const probing = hardwareState === "probing";
  const noGpu = hardwareState === "ready" && hardware?.gpu_memory_gb == null;

  return (
    <>
      <OnboardingBar step="hardware" onBack={onBack} onSkip={onSkip} />
      <StepLayout
        icon={Cpu}
        title="We found your hardware"
        sub="Hardware readings suggest a runtime to try. Setup checks the selected engine and actual text generation."
        onSubmit={onContinue}
        cta={<Button type="submit">Continue</Button>}
        note="Change the runtime any time in Settings → Runtime & hardware."
      >
        <div className="flex h-fit w-[960px] max-w-full shrink-0 flex-row gap-3">
          {probing ? (
            <>
              <Skeleton className="h-[95px] flex-1" />
              <Skeleton className="h-[95px] flex-1" />
              <Skeleton className="h-[95px] flex-1" />
            </>
          ) : (
            <>
              <StatTile
                label="GPU"
                value={gb(hardware?.gpu_memory_gb, "VRAM")}
                // Vendor and driver are reads now. The marketing name is not in DRM sysfs, so it is absent
                // from the line rather than drawn as a dash beside two values that are present.
                delta={gpuLine(hardware)}
                deltaTone="muted"
              />
              <StatTile
                label="CPU"
                value={cpuValue(hardware)}
                delta={hardware?.cpu_model ?? `model ${MISSING}`}
                deltaTone="muted"
              />
              <StatTile
                label="MEMORY"
                value={gb(hardware?.system_memory_gb, "RAM")}
                delta={
                  hardware?.available_memory_gb == null
                    ? `free ${MISSING}`
                    : `${hardware.available_memory_gb.toFixed(1)} GB free right now`
                }
              />
            </>
          )}
        </div>

        {/* §3.2: "a warn card if no GPU is found (then CPU-only is preselected)". The preselection
            itself is the store's — `probe()` flips `runtime` and zeroes the offload — so this only
            has to say why the card below moved. */}
        {noGpu ? (
          <WarnStrip
            className="w-[960px] max-w-full"
            message="No GPU was detected, so CPU-only is selected. Setup will check your model before enabling AI."
          />
        ) : null}
        {hardwareState === "unavailable" ? (
          <WarnStrip
            className="w-[960px] max-w-full"
            message="Hardware could not be probed — this build is running outside the desktop shell. Pick a runtime by hand."
          />
        ) : null}

        <div className="flex h-fit w-[960px] max-w-full shrink-0 flex-col gap-2.5 pt-1.5">
          <span className="font-ui text-[12px] font-medium uppercase tracking-[0.06em] text-text-3">
            Inference runtime
          </span>
          <RadioCardGroup
            label="Inference runtime"
            value={runtime}
            onValueChange={setRuntime}
            options={runtimeOptions(hardware)}
          />
        </div>
      </StepLayout>
    </>
  );
}

/** `12 GB VRAM`, or `—` when the probe read nothing. Never `0 GB`. */
function gb(value: number | null | undefined, suffix: string): string {
  if (value == null || !Number.isFinite(value)) return MISSING;
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} GB ${suffix}`;
}

/**
 * "6 cores · 12 threads", or the half that was read.
 *
 * The probe is preferred over `navigator.hardwareConcurrency` because it distinguishes cores from threads —
 * the browser reports one number and calls it neither. The browser figure is the fallback for a build
 * running outside the desktop shell, where there is no probe at all.
 */
function cpuValue(hardware: HardwareProfile | null): string {
  const threads =
    hardware?.cpu_threads ?? (typeof navigator === "undefined" ? 0 : navigator.hardwareConcurrency);
  const cores = hardware?.cpu_cores ?? null;
  if (!threads) return MISSING;
  return cores !== null && cores !== threads
    ? `${String(cores)} cores · ${String(threads)} threads`
    : `${String(threads)} threads`;
}

/** "amd · amdgpu · 2 GPUs", from the probe. `—` only for what genuinely was not read. */
function gpuLine(hardware: HardwareProfile | null): string {
  if (hardware === null) return `vendor ${MISSING} · driver ${MISSING}`;
  const parts = [hardware.gpu_vendor ?? MISSING, hardware.gpu_driver ?? MISSING];
  const count = hardware.gpu_count ?? 0;
  if (count > 1) parts.push(`${String(count)} GPUs`);
  return parts.join(" · ");
}
