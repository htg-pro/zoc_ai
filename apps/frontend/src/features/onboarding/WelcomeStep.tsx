/**
 * §3.1 Welcome — the one step with no bar, no icon badge and its own type scale.
 *
 * Not built on {@link StepLayout} for that last reason: the export's headline here is 58px/63px
 * against the shared column's 36px, and the logo row sits *above* where the badge would be. Passing
 * an empty title into the shared layout to suppress its heading would leave an empty `<h1>` in the
 * document outline, which is worse than the twenty lines below.
 */

import mascotUrl from "@/assets/mascot.svg";
import { Button } from "@/components/ui";

import { APP_VERSION, platformLabel } from "./platform";

export interface WelcomeStepProps {
  onContinue: () => void;
}

export function WelcomeStep({ onContinue }: WelcomeStepProps) {
  return (
    /* A `<form>` for the same reason `StepLayout` is one: implicit submission is the platform's own
     * Enter binding, and §3.0 asks for "Enter activates the primary CTA" on every step. */
    <form
      data-tauri-drag-region
      onSubmit={(event) => {
        event.preventDefault();
        onContinue();
      }}
      className="flex w-full flex-1 flex-col items-center justify-center gap-[18px] overflow-y-auto px-20 py-10"
    >
      <div className="flex h-fit w-fit shrink-0 flex-row items-center gap-3">
        {/* The gradient is the export's own `-145deg` mark. The glyph takes `on-accent`, which is what
            every other thing sitting on this colour uses and is darker than the export's own mark. */}
        <div className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[9px] bg-[linear-gradient(-145deg,#35D0A5_14%,#1E9E9A_86%)]">
          <span className="font-ui text-[20px] font-bold leading-none text-on-accent">Z</span>
        </div>
        <span className="font-ui text-[24px] font-semibold tracking-[-0.3px] text-text-0">
          ZOC AI
        </span>
      </div>

      {/* `alt=""` and `aria-hidden`: the file already carries `role="img"` and an `aria-label`, so
          announcing it here would read the mascot out twice. */}
      <img
        src={mascotUrl}
        alt=""
        aria-hidden
        className="h-[248px] w-[248px] shrink-0 select-none"
        draggable={false}
      />

      <div className="flex h-fit w-[1040px] max-w-full shrink-0 flex-col items-center gap-[14px] pt-2.5">
        <h1 className="w-full text-center font-ui text-[58px] font-semibold leading-[63px] tracking-[-2px] text-text-0">
          Your coding agent runs on <span className="text-accent">your computer.</span>
        </h1>
        <p className="w-[640px] max-w-full text-center font-ui text-[15px] leading-[23px] text-text-2">
          Load a local model, point ZOC at a repo, and let it read, edit and run code — offline, on
          your own GPU.
        </p>
      </div>

      <div
        data-tauri-drag-region="false"
        className="flex h-fit w-fit shrink-0 flex-col items-center gap-[14px] pt-[34px]"
      >
        <Button type="submit" size="lg" className="px-6">
          Get Started
        </Button>
        <span className="font-ui text-[11.5px] text-text-3">
          Version {APP_VERSION} · {platformLabel()}
        </span>
        <p className="max-w-[720px] text-center font-ui text-[11.5px] leading-[1.5] text-text-3">
          Nothing leaves this machine unless you connect a remote model. By continuing you agree to
          the{" "}
          {/* No route behind either link yet — 04-settings-shell.md has not run and there is no
              hosted policy page. A `<button>` that does nothing is a dead control; text that is
              plainly text is at least honest about it. */}
          <span className="text-text-2">Terms of Use</span>.
        </p>
      </div>
    </form>
  );
}
