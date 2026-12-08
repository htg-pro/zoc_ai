/**
 * §3.4 Downloading — "Fetching the weights".
 *
 * The only step whose numbers are all live: every figure in the card comes from a
 * `modelcatalog://download-progress` event, and where the backend sent nothing the cell says
 * {@link MISSING} rather than `0`. `formatBytes` and `formatEta` are `lib/model-catalog`'s, because
 * Settings → Models already renders the same three cells and two roundings of "48.2 MB/s" is how they
 * come to disagree.
 *
 * ## What the two icon buttons do
 *
 * `pause` and `x` both cancel, because there is no pause command in `model_catalog.rs` — see
 * {@link useOnboarding.pauseDownload}. Neither deletes the `.part`, so pause can resume in place and
 * `x` leaves a partial file that Settings → Models lists as resumable.
 */

import { Check, Circle, Download, Loader2, Pause, Play, X } from "lucide-react";

import { Button, IconButton } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { formatBytes, formatEta } from "@/lib/model-catalog";
import { cn } from "@/lib/utils";

import { downloadPhases, PHASE_LABEL, type PhaseState } from "./download-phases";
import { OnboardingBar, StepLayout } from "./OnboardingChrome";
import { modelByName, useOnboarding } from "./store";

export interface DownloadingStepProps {
  /** "Keep setting up while it downloads" — §3.4's whole point is that this is not blocking. */
  onContinue: () => void;
  onBack: () => void;
}

export function DownloadingStep({ onContinue, onBack }: DownloadingStepProps) {
  const {
    modelName,
    download,
    downloadId,
    downloadError,
    downloadStarting,
    finished,
    pauseDownload,
    resumeActiveDownload,
    cancelActiveDownload,
  } = useOnboarding();
  const model = modelByName(modelName);

  const state = download?.state ?? null;
  const paused = state === "paused" || state === "cancelled";
  const failed = state === "error" || downloadError !== null;
  const phases = downloadPhases(failed ? "error" : state, finished);
  const active = downloadId !== null || downloadStarting || download !== null;

  // `bytes_total` is 0 until `Content-Length` arrives, and a percentage of zero bytes is not 0% —
  // it is unknown. The bar renders empty and the cell renders `—`.
  const total = download?.bytes_total ?? 0;
  const done = download?.bytes_downloaded ?? 0;
  const fraction = total > 0 ? Math.min(1, done / total) : null;

  return (
    <>
      <OnboardingBar step="download" onBack={onBack} onSkip={onContinue} />
      <StepLayout
        icon={Download}
        title={active || failed ? "Fetching the weights" : "No download started"}
        sub={
          active || failed
            ? `${model ? formatBytes(model.sizeBytes) : "The weights"} download directly to your machine.`
            : "Choose a model to start a download, or continue with setup."
        }
        onSubmit={onContinue}
        cta={
          <Button type="submit" variant="ghost">
            {active ? "Keep setting up while it downloads" : "Continue setup"}
          </Button>
        }
        note={active ? "Finish setup to load and verify the downloaded model." : undefined}
      >
        {active || failed ? (
          <>
            <div className="flex h-fit w-[900px] max-w-full shrink-0 flex-col gap-2.5 rounded-card border border-border bg-bg-1 px-4 py-3.5">
              <div className="flex flex-row items-center gap-3">
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-text-1">
                  {download?.filename ?? (model ? `${model.name}.${model.quant}.gguf` : MISSING)}
                </span>
                <span className="shrink-0 font-mono text-[13px] text-text-0">
                  {fraction === null ? MISSING : `${Math.floor(fraction * 100)}%`}
                </span>
              </div>

              {/* `aria-valuenow` omitted rather than zeroed when the length is unknown: that is exactly
              what an indeterminate progressbar is, and 0% would be a claim. */}
              <div
                role="progressbar"
                aria-label="Download progress"
                aria-valuemin={0}
                aria-valuemax={100}
                {...(fraction === null ? {} : { "aria-valuenow": Math.floor(fraction * 100) })}
                className="h-[8px] w-full overflow-hidden rounded-full bg-bg-3"
              >
                <div
                  className={cn(
                    "h-full rounded-full bg-accent transition-[width] duration-base ease-out",
                    // No sheen once the bytes have stopped moving — a shimmering paused bar reads as
                    // progress.
                    state === "downloading" && "zoc-sheen",
                  )}
                  style={{ width: `${(fraction ?? 0) * 100}%` }}
                />
              </div>

              <div className="flex h-[26px] flex-row items-center gap-6">
                <span className="font-mono text-[11px] text-text-3">
                  {total > 0 ? `${formatBytes(done)} of ${formatBytes(total)}` : MISSING}
                </span>
                <span className="font-mono text-[11px] text-text-3">
                  {download && download.bytes_per_sec > 0
                    ? `${formatBytes(download.bytes_per_sec)}/s`
                    : MISSING}
                </span>
                <span className="font-mono text-[11px] text-text-3">
                  {formatEta(download?.eta_seconds ?? null)} left
                </span>

                <div className="ml-auto flex shrink-0 flex-row items-center gap-1">
                  <IconButton
                    icon={paused ? Play : Pause}
                    label={paused ? "Resume download" : "Pause download"}
                    disabled={downloadId === null && !paused}
                    onClick={() => void (paused ? resumeActiveDownload() : pauseDownload())}
                  />
                  <IconButton
                    icon={X}
                    label="Stop downloading"
                    disabled={downloadId === null}
                    onClick={() => void cancelActiveDownload()}
                  />
                </div>
              </div>
            </div>

            {/* §3.4: "on failure the card turns `del` and offers Retry, resuming from the last shard."
            Not `ErrorState` — that primitive owns the whole region, and the checklist below still has
            three true rows in it worth reading. */}
            {failed ? (
              <div className="flex h-fit w-[900px] max-w-full shrink-0 flex-row items-center gap-3 rounded-card border border-del bg-del-soft px-4 py-3">
                <p className="min-w-0 flex-1 font-ui text-[11.5px] leading-[1.5] text-text-1">
                  {downloadError ?? download?.error ?? "The download stopped."}
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void resumeActiveDownload()}
                  disabled={downloadStarting}
                >
                  Retry
                </Button>
              </div>
            ) : null}

            <ul className="flex h-fit w-[900px] max-w-full shrink-0 list-none flex-col">
              {phases.map((phase) => (
                <li
                  key={phase.label}
                  className="flex h-[37px] flex-row items-center gap-2.5 border-b border-border last:border-b-0"
                >
                  <PhaseIcon state={phase.state} />
                  <span className="min-w-0 flex-1 truncate font-ui text-[11.5px] text-text-2">
                    {phase.label}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] text-text-3">
                    {PHASE_LABEL[phase.state]}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </StepLayout>
    </>
  );
}

function PhaseIcon({ state }: { state: PhaseState }) {
  if (state === "done") {
    return <Check size={14} strokeWidth={2.2} className="shrink-0 text-add" aria-hidden />;
  }
  if (state === "active") {
    return (
      <Loader2
        size={14}
        strokeWidth={2}
        className="shrink-0 animate-spin text-accent"
        aria-hidden
      />
    );
  }
  return (
    <Circle
      size={14}
      strokeWidth={1.8}
      className={cn("shrink-0", state === "failed" ? "text-del" : "text-text-3")}
      aria-hidden
    />
  );
}
