/**
 * §3.8 Ready — "Ready to work offline."
 *
 * Each summary row reads from the draft, so a row that has no value says so rather than filling in
 * the export's. The only row that is a claim about the world rather than about the draft is the
 * model's, and it is gated on `download.path` — the same condition `finish()` uses before writing a
 * `LocalModel`, because a model summarised as loaded that never landed is the one lie this screen
 * could tell.
 */

import { Cpu, FolderGit2, HardDrive, Shield } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import mascotUrl from "@/assets/mascot.svg";
import { Button } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import type { RunMode } from "@/lib/permissions-engine";

import { OnboardingBar, StepLayout } from "./OnboardingChrome";
import type { OnboardingStep } from "./steps";
import { localModelName, modelByName, RUNTIME_LABEL, useOnboarding } from "./store";

export interface ReadyStepProps {
  /** Writes every draft value to its real owner, then hands the window to the app. */
  onFinish: () => void;
  onWithoutAI: () => void;
  onModels?: () => void;
  browser?: boolean;
  onBack: () => void;
  /** Jumps back to the step a "Change" link names. */
  onJumpTo: (step: OnboardingStep) => void;
}

const RUN_MODE_LABEL: Record<RunMode, string> = {
  ask: "Ask every time",
  allowlist: "Default approvals",
  sandboxed: "Auto-approve in worktree",
  all: "Full auto",
};

export function ReadyStep({
  onFinish,
  onWithoutAI,
  onBack,
  onJumpTo,
  onModels,
  browser = false,
}: ReadyStepProps) {
  const {
    modelName,
    localPath,
    tuning,
    runtime,
    workspacePath,
    runMode,
    download,
    finishState,
    finishError,
    cancelFinish,
    inferenceVerified,
    verifiedBackend,
  } = useOnboarding();
  const model = modelByName(modelName);
  const landed = download?.state === "complete" && download.path !== "";
  const busy = ["loading", "verifying", "saving"].includes(finishState);
  const progress =
    finishState === "loading"
      ? "Loading the chosen model…"
      : finishState === "verifying"
        ? "Checking local text generation…"
        : "Saving setup…";

  return (
    <>
      <OnboardingBar step="ready" onBack={onBack} />
      <StepLayout
        title={inferenceVerified ? "Local inference verified." : "Check your setup."}
        sub={
          inferenceVerified
            ? `Text generation passed using ${verifiedBackend ?? "the local engine"}.`
            : browser
              ? "Local model setup requires the desktop app. You can continue to the workbench here."
              : "Start coding loads your chosen model and checks local text generation. You can also explore the IDE without AI."
        }
        onSubmit={browser ? onWithoutAI : onFinish}
        cta={
          // §3.8 pairs "Start coding" with a secondary "Open settings". `screens/nav.ts`' `Screen`
          // union has no settings member — that screen lands with 04-settings-shell.md — so the
          // second button has nowhere to go and is left out rather than rendered dead. The note
          // below already tells the user Settings is where to come back to.
          <div className="flex flex-wrap justify-center gap-2">
            {!browser ? (
              <Button type="submit" size="lg" disabled={busy}>
                {busy ? progress : finishError ? "Retry setup" : "Start coding"}
              </Button>
            ) : null}
            {busy ? (
              <Button type="button" onClick={cancelFinish}>
                Cancel setup
              </Button>
            ) : null}
            <Button
              type={browser ? "submit" : "button"}
              onClick={browser ? undefined : onWithoutAI}
              disabled={busy}
            >
              Continue without AI
            </Button>
            {onModels && !localPath && !landed ? (
              <Button type="button" variant="secondary" disabled={busy} onClick={onModels}>
                Open Model Defaults
              </Button>
            ) : null}
          </div>
        }
        note="Run setup again from Settings → General."
      >
        {finishError ? (
          <p role="alert" className="max-w-[820px] text-center text-[12.5px] text-del">
            {finishError}
          </p>
        ) : null}
        {busy ? (
          <p role="status" className="text-[12.5px] text-text-2">
            {progress}
          </p>
        ) : null}
        <img
          src={mascotUrl}
          alt=""
          aria-hidden
          draggable={false}
          className="h-[168px] w-[168px] shrink-0 select-none"
        />

        <div className="flex h-fit w-[820px] max-w-full shrink-0 flex-col gap-1.5">
          <SummaryRow
            icon={HardDrive}
            label="Model"
            value={
              localPath
                ? localModelName(localPath)
                : model === null || browser
                  ? "No local model selected"
                  : `${model.name} · ${model.quant}${landed ? "" : " · not downloaded yet"}`
            }
            onChange={() => onJumpTo("model")}
          />
          <SummaryRow
            icon={Cpu}
            label="Runtime"
            value={`${RUNTIME_LABEL[runtime]} · ${tuning.gpuLayers}/${model?.layers ?? MISSING} layers · ${contextLabel(tuning.contextTokens)} context`}
            onChange={() => onJumpTo("runtime")}
          />
          <SummaryRow
            icon={FolderGit2}
            label="Workspace"
            value={workspacePath === "" ? "none chosen" : workspacePath}
            onChange={() => onJumpTo("workspace")}
          />
          <SummaryRow
            icon={Shield}
            label="Approvals"
            value={RUN_MODE_LABEL[runMode]}
            onChange={() => onJumpTo("approvals")}
          />
        </div>
      </StepLayout>
    </>
  );
}

/** `32k`, `262k` — the unit the export's own summary row uses. */
function contextLabel(tokens: number): string {
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}k` : `${tokens}`;
}

interface SummaryRowProps {
  icon: LucideIcon;
  label: string;
  value: string;
  onChange: () => void;
}

function SummaryRow({ icon: Icon, label, value, onChange }: SummaryRowProps) {
  return (
    <div className="flex h-[39px] shrink-0 flex-row items-center gap-3 rounded-card border border-border bg-bg-1 px-4">
      <Icon size={15} strokeWidth={1.8} className="shrink-0 text-text-3" aria-hidden />
      <span className="w-[86px] shrink-0 font-ui text-[11px] text-text-3">{label}</span>
      <span
        dir="rtl"
        className="min-w-0 flex-1 truncate text-left font-mono text-[11.5px] text-text-1"
      >
        {"‎"}
        {value}
      </span>
      <button
        type="button"
        onClick={onChange}
        className="shrink-0 rounded-control font-ui text-[11px] text-text-3 transition-colors duration-fast ease-out hover:text-text-1"
      >
        Change
      </button>
    </div>
  );
}
