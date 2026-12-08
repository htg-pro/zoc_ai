/**
 * The chrome every onboarding step draws inside — 03-onboarding.md §3.0.
 *
 * Two components, in one file because neither is used without the other: the bar across the top and
 * the centred column under it. §3.0 calls this the "shared step layout", and keeping it in one place
 * is what stops eight steps drifting into eight paddings.
 *
 * ## The bar is the export's bar, not the brief's
 *
 * §3.0 describes "step pips `Hardware · Model · Download · Runtime · Workspace · Approvals`" with a
 * right-side "Step 2 of 6" and a ghost "Skip setup" link. `onboarding-screens.html` draws something
 * simpler in all seven framed steps: `Back` on the left, seven anonymous dots centred, `Skip` on the
 * right. The export wins, per the pack's own house rule (it is the authority for copy and spacing),
 * and {@link ONBOARDING_STEPS}' `PIP_COUNT` already committed to the export's seven — so a labelled
 * six-pip bar would disagree with the module the flow navigates by.
 *
 * The labels are not lost, only moved: the dots carry `aria-label`, so a screen reader still hears
 * "Step 2 of 7" where a sighted user reads position from the widened dot.
 */

import type { LucideIcon } from "lucide-react";
import { ArrowLeft, ArrowRight } from "lucide-react";

import { cn } from "@/lib/utils";

import { PIP_COUNT, pipStates, type OnboardingStep } from "./steps";

export interface OnboardingBarProps {
  step: OnboardingStep;
  /** Absent on the first and last steps, where there is nothing behind to go to. */
  onBack?: () => void;
  /** Absent once there is nothing left to skip. */
  onSkip?: () => void;
}

/**
 * The 43px bar. `p-[14px_28px]` around 15px of content is the export's own 43px.
 *
 * Back and Skip are fixed at 150px on both sides rather than `flex-1`, which is what keeps the dots
 * centred in the *window* rather than centred in the space left over — the export pins both.
 */
export function OnboardingBar({ step, onBack, onSkip }: OnboardingBarProps) {
  const states = pipStates(step);
  const position = states.findIndex((state) => state === "current") + 1;

  return (
    /* The window is `decorations: false` and onboarding draws no `Titlebar`, so without a drag
     * region the whole flow is a window the user cannot move. This bar is the only full-width strip
     * every step has, which makes it the handle — `="false"` on the two controls so a click on Back
     * is a click, not the start of a drag. */
    <div
      data-tauri-drag-region
      className="flex w-full shrink-0 flex-row items-center gap-3 px-7 py-[14px]"
    >
      <div
        data-tauri-drag-region="false"
        className="flex h-fit w-[150px] shrink-0 flex-row items-center justify-start gap-1.5"
      >
        {onBack ? (
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1.5 rounded-control font-ui text-[12.5px] text-text-2 transition-colors duration-fast ease-out hover:text-text-1"
          >
            <ArrowLeft size={14} strokeWidth={1.9} aria-hidden />
            Back
          </button>
        ) : null}
      </div>

      {/* One label on the group rather than one per dot: seven "step 4, upcoming" nodes is noise,
          and position is the only thing the indicator actually says. */}
      <div
        className="flex h-fit flex-1 flex-row items-center justify-center gap-1.5"
        role="progressbar"
        aria-valuemin={1}
        aria-valuemax={PIP_COUNT}
        aria-valuenow={position}
        aria-label={`Step ${position} of ${PIP_COUNT}`}
      >
        {states.map((state, index) => (
          <span
            key={index}
            aria-hidden
            className={cn(
              "h-[6px] shrink-0 rounded-full transition-all duration-fast ease-out",
              state === "current" ? "w-[18px] bg-accent" : "w-[6px]",
              state === "done" && "bg-accent/35",
              state === "upcoming" && "bg-border-2",
            )}
          />
        ))}
      </div>

      <div
        data-tauri-drag-region="false"
        className="flex h-fit w-[150px] shrink-0 flex-row items-center justify-end gap-1.5"
      >
        {onSkip ? (
          <button
            type="button"
            onClick={onSkip}
            className="flex items-center gap-1.5 rounded-control font-ui text-[12.5px] text-text-3 transition-colors duration-fast ease-out hover:text-text-2"
          >
            Skip
            <ArrowRight size={14} strokeWidth={1.9} aria-hidden />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface StepLayoutProps {
  /** The accent glyph in the 46px badge. Welcome is the one step that passes none. */
  icon?: LucideIcon;
  title: string;
  sub?: string;
  children?: React.ReactNode;
  /** The primary control and anything beside it. */
  cta?: React.ReactNode;
  /** The 11.5px line under the CTA. */
  note?: React.ReactNode;
  /**
   * §3.0: "Enter activates the primary CTA".
   *
   * Passing it makes the root a `<form>`, which is the whole implementation: implicit submission is
   * the platform's own Enter binding, it fires the *first* submit button (so the primary CTA has to
   * render first in `cta`, which it does), and it already knows not to fire from inside a textarea
   * or while a control is disabled. A `keydown` handler of ours would have to re-learn all three,
   * and would also fire on the step where the CTA is disabled mid-download.
   */
  onSubmit?: () => void;
  className?: string;
}

/**
 * The centred column: badge, headline, sub, body, CTA, note.
 *
 * `justify-center` on a `flex-1` stage is the export's arrangement, and it is why no step scrolls —
 * every frame in the design fits 1000px. A step that outgrows it (the workspace card is the tallest
 * at 297px) gets `overflow-y-auto` here rather than a bespoke wrapper.
 */
export function StepLayout({
  icon: Icon,
  title,
  sub,
  children,
  cta,
  note,
  onSubmit,
  className,
}: StepLayoutProps) {
  const Root = onSubmit ? "form" : "div";
  return (
    <Root
      onSubmit={
        onSubmit
          ? (event: React.FormEvent) => {
              event.preventDefault();
              onSubmit();
            }
          : undefined
      }
      className={cn(
        "flex w-full flex-1 flex-col items-center justify-center gap-[18px] overflow-y-auto px-20 pb-10 pt-2.5",
        className,
      )}
    >
      <div className="flex h-fit w-[820px] max-w-full shrink-0 flex-col items-center gap-3">
        {Icon ? (
          <div className="flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-[13px] border border-border bg-bg-2">
            <Icon size={22} strokeWidth={1.8} className="text-accent" aria-hidden />
          </div>
        ) : null}
        <h1 className="w-full text-center font-ui text-[36px] font-semibold leading-[normal] tracking-[-1.1px] text-text-0">
          {title}
        </h1>
        {sub ? (
          <p className="w-[620px] max-w-full text-center font-ui text-[14px] leading-[21px] text-text-2">
            {sub}
          </p>
        ) : null}
      </div>

      {children}

      {cta || note ? (
        <div className="flex h-fit w-full shrink-0 flex-col items-center gap-3 pt-[18px]">
          {cta ? <div className="flex flex-row items-center gap-2.5">{cta}</div> : null}
          {note ? (
            <p className="max-w-[620px] text-center font-ui text-[11.5px] text-text-3">{note}</p>
          ) : null}
        </div>
      ) : null}
    </Root>
  );
}
