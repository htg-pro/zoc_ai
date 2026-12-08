/**
 * §3.3 First model — "Your first model".
 *
 * ## One Download control, not four
 *
 * §3.3 asks for a primary `Download` on the recommended card, secondary ones on the other two, *and*
 * a "Download and continue" CTA at the bottom. That is four controls for one decision, and the export
 * draws none of the per-card ones: it selects a card and puts a single CTA underneath that names the
 * chosen model ("Download qwen3-coder-30b"). The export wins, and the store agrees with it —
 * {@link useOnboarding.beginDownload} takes no argument, because the selection *is* the argument.
 *
 * ## The fit chip is measured, the card copy is not
 *
 * Every card in the export reads "fits in 12 GB VRAM", which is true of the machine the design was
 * shot on. {@link fitLabel} substitutes whatever this machine's probe read, and a model that does not
 * fit disables its own card — but only when there is a reading to compare against. With no probe
 * (browser preview, or a failed read) nothing is disabled, because "does not fit" would be a verdict
 * about a card nobody saw.
 */

import { FolderOpen, HardDrive } from "lucide-react";

import { Button, Chip } from "@/components/ui";
import { rovingDirection, rovingNext } from "@/lib/roving";
import { cn } from "@/lib/utils";

import { OnboardingBar, StepLayout } from "./OnboardingChrome";
import {
  fitLabel,
  localModelName,
  ONBOARDING_MODELS,
  useOnboarding,
  type OnboardingModel,
} from "./store";

export interface ModelStepProps {
  /** Starts the download and moves to §3.4. */
  onDownload: () => void;
  /**
   * A `.gguf` already on disk was chosen, so there is nothing to download — skip §3.4.
   *
   * A separate callback rather than a flag on `onDownload`, because the *route* differs: the download step
   * is a progress card for a transfer, and walking a user onto it with no transfer running is the dead
   * screen `walkFrom` already exists to step over.
   */
  onUseLocal: () => void;
  /** "Skip for now" — leaves `modelName` null and jumps past the download step. */
  onSkip: () => void;
  onBack: () => void;
  browser?: boolean;
}

export function ModelStep({
  onDownload,
  onUseLocal,
  onSkip,
  onBack,
  browser = false,
}: ModelStepProps) {
  const { modelName, chooseModel, chooseLocalModel, hardware, runtime, localPath, localFit } =
    useOnboarding();
  const selected = ONBOARDING_MODELS.find((model) => model.name === modelName) ?? null;
  const fits = (model: OnboardingModel) => fitLabel(model, hardware, runtime);
  const recommended = ONBOARDING_MODELS.find((model) => fits(model).tone === "add");
  const cards = [
    ...(recommended ? [recommended] : []),
    ...ONBOARDING_MODELS.filter((model) => model !== recommended),
  ].map((model) => ({ model, disabled: browser }));

  const move = (direction: 1 | -1, group: HTMLElement) => {
    const index = cards.findIndex((card) => card.model.name === modelName);
    const next = rovingNext(cards, index, direction);
    if (next >= 0) {
      chooseModel(cards[next]!.model.name);
      group.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
    }
  };

  return (
    <>
      <OnboardingBar step="model" onBack={onBack} onSkip={onSkip} />
      <StepLayout
        icon={HardDrive}
        title="Your first model"
        sub={
          browser
            ? "Open the desktop app to download a model or choose a local GGUF."
            : "Models run on-device. These estimates compare model weights with detected memory."
        }
        onSubmit={browser ? onSkip : localPath === null ? onDownload : onUseLocal}
        cta={
          <>
            {!browser ? (
              <Button type="submit" disabled={selected === null && localPath === null}>
                {localPath !== null
                  ? `Use ${localModelName(localPath)}`
                  : selected
                    ? `Download ${shortName(selected)}`
                    : "Pick a model"}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              onClick={() => {
                chooseModel(null);
                onSkip();
              }}
            >
              Skip for now — set a model up later
            </Button>
          </>
        }
      >
        <div
          role="radiogroup"
          aria-label="First model"
          className="flex h-fit w-[900px] max-w-full shrink-0 flex-col gap-2"
          onKeyDown={(event) => {
            const direction = rovingDirection(event.key);
            if (!direction) return;
            event.preventDefault();
            move(direction, event.currentTarget);
          }}
        >
          {cards.map(({ model, disabled }) => (
            <ModelCard
              key={model.name}
              model={model}
              checked={modelName === model.name}
              disabled={disabled}
              ribbon={model === recommended ? "Recommended" : undefined}
              onSelect={() => chooseModel(model.name)}
              fit={fits(model)}
            />
          ))}

          {/* §3.3's third way in, and the one that was missing entirely.
              A catalogue download needs Hugging Face reachable, and `catalog_enabled` is **off by default**
              (Privacy, and `desktop.json`) — so on a fresh install the three cards above could not be
              downloaded at all and the only way past this step was "Skip for now", leaving a set-up machine
              with no model. This picks a file the user already has. */}
          {!browser ? (
            <button
              type="button"
              onClick={() => {
                void chooseLocalModel();
              }}
              className={cn(
                "flex h-fit w-full flex-row items-center gap-2 rounded-card border px-4 py-3 text-left transition-colors duration-fast ease-out",
                localPath === null
                  ? "border-border bg-bg-2 hover:border-border-2"
                  : "border-accent bg-accent-soft",
              )}
            >
              <FolderOpen
                size={15}
                strokeWidth={1.9}
                className="shrink-0 text-text-2"
                aria-hidden
              />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="font-ui text-[12.5px] font-medium text-text-1">
                  I already have a model on this machine
                </span>
                {localPath === null ? (
                  <span className="font-ui text-[11px] text-text-3">
                    Point ZOC at a <code className="font-mono">.gguf</code> file — nothing is
                    downloaded.
                  </span>
                ) : (
                  /* `dir="rtl"` keeps the filename visible when the path is long, the same trick §3.6's path
                   row uses. The U+200E stops the leading slash jumping to the end. */
                  <span
                    dir="rtl"
                    className="truncate text-left font-mono text-[11px] text-text-2"
                    title={localPath}
                  >
                    {`\u200e${localPath}`}
                  </span>
                )}
              </span>
              <span className="shrink-0 font-ui text-[11px] text-accent">
                {localPath === null ? "Browse…" : "Change"}
              </span>
            </button>
          ) : null}

          {/* The same guardrail the model picker uses, on the file that was just chosen. Advisory, not a
              refusal: `tight` still loads, and the user picked this file deliberately. */}
          {localFit === null || localPath === null || localFit.state === "fits" ? null : (
            <p
              className={cn(
                "font-ui text-[11px] leading-[1.5]",
                localFit.state === "exceeds" ? "text-del" : "text-warn",
              )}
            >
              {localFit.reason}
            </p>
          )}
        </div>
      </StepLayout>
    </>
  );
}

interface ModelCardProps {
  model: OnboardingModel;
  checked: boolean;
  disabled: boolean;
  ribbon?: string;
  fit: { text: string; tone: "add" | "warn" | "muted" };
  onSelect: () => void;
}

const FIT_CLASS = { add: "text-add", warn: "text-warn", muted: "" } as const;

function ModelCard({ model, checked, disabled, ribbon, fit, onSelect }: ModelCardProps) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      tabIndex={checked ? 0 : -1}
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col items-start gap-2 rounded-card border bg-bg-2 px-4 py-3 text-left transition-colors duration-fast ease-out",
        checked ? "border-accent bg-accent-soft" : "border-border hover:border-border-2",
        // Not `disabled:opacity-40`: the card still has to be readable, because its
        // whole job in this state is to explain *why* it cannot be picked.
        disabled && "pointer-events-none border-border opacity-70",
      )}
    >
      <span className="flex w-full flex-row items-center gap-2">
        <span className="font-mono text-[11px] text-text-3">{model.org} /</span>
        <span className="min-w-0 truncate font-mono text-[14px] text-text-0">{model.name}</span>
        {ribbon ? (
          <span className="ml-auto shrink-0 rounded-chip bg-accent px-2 py-[3px] font-ui text-[9.5px] font-semibold uppercase tracking-[0.08em] text-on-accent">
            {ribbon}
          </span>
        ) : null}
      </span>

      <span className="flex flex-row flex-wrap items-center gap-1.5">
        {model.tags.map((tag) => (
          <Chip key={tag} size="sm">
            {tag}
          </Chip>
        ))}
      </span>

      <span className="font-ui text-[11.5px] leading-[1.45] text-text-2">{model.description}</span>

      <span className="flex flex-row flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-text-3">
        <span>{model.downloadLabel}</span>
        <span>{model.contextLabel}</span>
        <span className={FIT_CLASS[fit.tone]}>{fit.text}</span>
      </span>
    </button>
  );
}

/** The CTA names the model without its parameter suffix, as the export's own label does. */
function shortName(model: OnboardingModel): string {
  return model.name.replace(/-a\d+b$/, "");
}
