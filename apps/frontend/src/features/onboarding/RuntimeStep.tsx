/**
 * §3.5 Runtime tuning — "Tune it for your GPU".
 *
 * ## Two of the three toggles are drawn disabled
 *
 * Residency is managed by the native pool, and cache precision is configured in Settings → Hardware.
 * Setup preserves an existing model's advanced settings and only edits the tuning controls wired here.
 *
 * ## The context slider is an index, not a token count
 *
 * §3.5 asks for "4k…262k snapped to powers of two". A slider over raw tokens can land between two
 * legal values; a slider over {@link CONTEXT_STEPS}' indices cannot. The maximum is the model's own
 * `contextMax`, not the array's end — offering 262k for a 131k model would produce an `--ctx-size`
 * llama-server refuses.
 */

import { Gauge } from "lucide-react";

import { Button, SettingRow, Slider, Toggle } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { formatBytes } from "@/lib/model-catalog";
import { cn } from "@/lib/utils";

import { CONTEXT_STEPS, estimateVram } from "./estimate-vram";
import { OnboardingBar, StepLayout } from "./OnboardingChrome";
import { modelByName, useOnboarding, vramBytes } from "./store";

export interface RuntimeStepProps {
  onContinue: () => void;
  onBack: () => void;
  onSkip: () => void;
}

/** 32 is `Tuning.threads`' own ceiling; the machine's count is the honest default maximum. */
const THREAD_CEILING = 32;

export function RuntimeStep({ onContinue, onBack, onSkip }: RuntimeStepProps) {
  const { modelName, localPath, tuning, runtime, hardware, patchTuning } = useOnboarding();
  const model = modelByName(modelName);
  const vram = vramBytes(hardware);

  const machineThreads =
    typeof navigator === "undefined" ? THREAD_CEILING : navigator.hardwareConcurrency;
  const threadMax = Math.min(THREAD_CEILING, Math.max(1, machineThreads || THREAD_CEILING));

  // llama.cpp interprets 99 as all layers. A manual file's true layer count is
  // validated by the native loader before memory admission.
  const layerMax = model?.layers ?? (localPath ? 99 : 0);
  const steps = CONTEXT_STEPS.filter((step) => step <= (model?.contextMax ?? Infinity));
  // `-1` means the stored value sits above every legal step, which the top of the track is the
  // honest place for — `Math.max(0, …)` would silently drop the user to 4k instead.
  const found = steps.findIndex((step) => step >= tuning.contextTokens);
  const contextIndex = found === -1 ? steps.length - 1 : found;

  const estimate = estimateVram(
    { sizeBytes: model?.sizeBytes ?? 0, layers: layerMax },
    tuning,
    vram,
  );

  return (
    <>
      <OnboardingBar step="runtime" onBack={onBack} onSkip={onSkip} />
      <StepLayout
        icon={Gauge}
        title="Tune your local model"
        sub={
          runtime === "cpu"
            ? "CPU mode keeps the model in system memory. Setup checks whether the chosen context can generate."
            : "GPU offload and context affect memory use. Setup validates the file and checks the actual engine before continuing."
        }
        onSubmit={onContinue}
        cta={<Button type="submit">Continue</Button>}
      >
        <div className="flex h-fit w-[900px] max-w-full shrink-0 flex-col gap-1 rounded-card border border-border bg-bg-1 px-5 py-4">
          <SliderRow
            title="GPU offload"
            value={tuning.gpuLayers}
            valueText={`${tuning.gpuLayers} / ${layerMax || MISSING} layers`}
            min={0}
            max={layerMax}
            // Nothing to offload to, and `setRuntime` already zeroed the value — a live knob here
            // would let the user contradict the runtime they picked one step ago.
            disabled={runtime === "cpu" || layerMax === 0}
            onChange={(gpuLayers) => patchTuning({ gpuLayers })}
          />
          <SliderRow
            title="Context length"
            value={contextIndex}
            valueText={`${steps[contextIndex]?.toLocaleString() ?? MISSING} of ${(model?.contextMax ?? CONTEXT_STEPS.at(-1)!).toLocaleString()} tokens`}
            min={0}
            max={Math.max(0, steps.length - 1)}
            onChange={(index) => patchTuning({ contextTokens: steps[index] ?? steps[0]! })}
          />
          <SliderRow
            title="CPU threads"
            value={tuning.threads}
            valueText={`${tuning.threads} of ${threadMax}`}
            min={1}
            max={threadMax}
            onChange={(threads) => patchTuning({ threads })}
          />

          <div className="my-2 h-px w-full shrink-0 bg-border" />

          <SettingRow
            title="Flash attention"
            description="Can reduce attention memory. The selected model and engine must support it; setup checks generation."
            control={(ids) => (
              <Toggle
                checked={tuning.flashAttention}
                onCheckedChange={(flashAttention) => patchTuning({ flashAttention })}
                aria-labelledby={ids.titleId}
              />
            )}
          />
          <SettingRow
            title="Keep the model resident"
            description="The runtime manages loaded models and releases them when another model needs memory."
            control={(ids) => (
              <Toggle
                checked={tuning.keepResident}
                onCheckedChange={() => undefined}
                disabled
                aria-labelledby={ids.titleId}
                aria-describedby={ids.descriptionId}
              />
            )}
          />
          <SettingRow
            title="Quantize the K/V cache to Q8"
            description="Cache precision can reduce memory use. Configure it in Settings → Hardware after setup."
            control={(ids) => (
              <Toggle
                checked={tuning.quantizeKvCache}
                onCheckedChange={() => undefined}
                disabled
                aria-labelledby={ids.titleId}
                aria-describedby={ids.descriptionId}
              />
            )}
          />
        </div>

        {/* The strip. `aria-live` because the numbers change as a slider is dragged and the change is
            the only feedback a screen-reader user gets that the drag did anything. */}
        <div
          aria-live="polite"
          className="flex h-[44px] w-[900px] max-w-full shrink-0 flex-row items-center gap-4 rounded-card border border-border bg-bg-2 px-4"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-text-1">
            {runtime === "cpu"
              ? "CPU memory is checked during setup"
              : localPath
                ? "Manual GGUF memory is checked during setup"
                : `Estimated ${formatBytes(estimate.totalBytes)} of ${vram === null ? MISSING : formatBytes(vram)} VRAM`}
            {/* estimate-vram.ts: throughput is deliberately not estimated. Nothing has measured a
                token on this machine yet, and a figure derived from a layer count would read as one. */}
            {" · "}
            {MISSING} tokens/s until the first run
          </span>
          <span
            className={cn(
              "shrink-0 rounded-chip border px-2 py-[3px] font-ui text-[10.5px]",
              runtime === "cpu" || localPath || estimate.fraction === null
                ? "border-border-2 bg-bg-3 text-text-3"
                : estimate.thin
                  ? "border-warn bg-warn-soft text-warn"
                  : "border-add bg-add-soft text-add",
            )}
          >
            {runtime === "cpu" || localPath
              ? "requires engine check"
              : estimate.fraction === null
                ? "no VRAM reading"
                : estimate.thin
                  ? "headroom is thin — close other GPU apps"
                  : "estimated headroom — verify in setup"}
          </span>
        </div>
      </StepLayout>
    </>
  );
}

interface SliderRowProps {
  title: string;
  value: number;
  valueText: string;
  min: number;
  max: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}

/**
 * §3.5's 39px slider row: label left, track centre, mono value right.
 *
 * Not `SettingRow` — that primitive stacks its description under the title and puts the control on
 * the right, which is the shape the three toggles below want and the opposite of this one's.
 */
function SliderRow({ title, value, valueText, min, max, disabled, onChange }: SliderRowProps) {
  return (
    <div className="flex h-[39px] shrink-0 flex-row items-center gap-4">
      <span
        className={cn(
          "w-[150px] shrink-0 font-ui text-[12px]",
          disabled ? "text-text-3" : "text-text-1",
        )}
      >
        {title}
      </span>
      <Slider
        className="flex-1"
        label={title}
        valueText={valueText}
        value={value}
        min={min}
        max={max}
        disabled={disabled}
        onChange={onChange}
      />
      <span className="w-[170px] shrink-0 text-right font-mono text-[11px] text-text-2">
        {valueText}
      </span>
    </div>
  );
}
