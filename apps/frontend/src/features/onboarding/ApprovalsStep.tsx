/**
 * §3.7 Approvals — "How much should it ask?".
 *
 * The one step whose answer outlives the flow: §3.7 requires the selection to be "reflected on
 * Settings → Permissions (same source of truth, no duplicate state)". It is — the four card values
 * *are* `lib/permissions-engine`'s {@link RunMode}, the draft holds one of them, and `finish()` hands
 * it to `setRunMode`. The four cards themselves are `lib/permission-modes.ts`, which is the copy half
 * of that same claim: Settings → Permissions renders this exact list, so a reworded sentence cannot
 * appear on one surface and not the other.
 */

import { Shield } from "lucide-react";

import { Button, RadioCardGroup } from "@/components/ui";
import { APPROVAL_MODES } from "@/lib/permission-modes";

import { OnboardingBar, StepLayout } from "./OnboardingChrome";
import { useOnboarding } from "./store";

export interface ApprovalsStepProps {
  onContinue: () => void;
  onBack: () => void;
  onSkip: () => void;
}

export function ApprovalsStep({ onContinue, onBack, onSkip }: ApprovalsStepProps) {
  const { runMode, chooseRunMode } = useOnboarding();

  return (
    <>
      <OnboardingBar step="approvals" onBack={onBack} onSkip={onSkip} />
      <StepLayout
        icon={Shield}
        title="How much should it ask?"
        sub="This is the one setting worth reading twice. You can change it per session later."
        onSubmit={onContinue}
        cta={<Button type="submit">Continue</Button>}
      >
        <RadioCardGroup
          className="w-[900px] max-w-full"
          label="Approval mode"
          value={runMode}
          onValueChange={chooseRunMode}
          options={[...APPROVAL_MODES]}
        />

        <div className="flex h-fit w-[900px] max-w-full shrink-0 flex-row items-center gap-3 rounded-card border border-border bg-bg-2 px-4 py-3">
          <Shield size={16} strokeWidth={1.8} className="shrink-0 text-text-3" aria-hidden />
          <p className="font-ui text-[11.5px] leading-[1.5] text-text-3">
            Whatever you pick, writes stay inside the worktree and the network stays off until you
            allow a specific host.
          </p>
        </div>
      </StepLayout>
    </>
  );
}
