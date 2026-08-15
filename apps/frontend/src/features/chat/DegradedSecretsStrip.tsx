/**
 * The degraded-secrets strip — zoc-agent-chat-rebuild R14.8, task 22.8; ui-rebuild UR4.11, UR4.12
 * (task 6.8).
 *
 * Feature: zoc-agent-chat-rebuild, task 22.8 (R14.8). Feature: zoc-ui-rebuild, task 6.8.
 *
 * Degraded_Secret_Mode means keys are held in the runtime's memory for this launch and nothing was
 * written to disk (4.1's third tier). R14.8 asks for a persistent indication, and *persistent* is the
 * requirement rather than the styling: a toast would be the wrong shape twice over, because the condition
 * lasts for the whole launch and its consequence — every key has to be entered again next time — is
 * something the user needs while deciding whether to enter one now.
 *
 * ## Why this is not dismissible
 *
 * A dismissed strip is a user who entered three keys after dismissing it and lost all three on quit. The
 * strip is one line and does not scroll away, which is the cheapest honest presentation of a fact that
 * does not change until the app restarts.
 *
 * The reason comes from `secret_backend_status`, which is specified to return a string with no path and no
 * secret in it, so it is rendered as given.
 *
 * ## Three parts, because UR4.11 asks for three (6.8)
 *
 * The tier, the cause, and the action, in that order and separately addressable. Before 6.8 the strip
 * carried the cause and left the reader to work out both what was in use and what to do about it — and
 * the answer to the second is one sentence, so its absence was the whole gap.
 *
 * The action is the same on every platform because every platform's answer is the same: tier 2 cannot be
 * reached either, since its master secret lives in the very keychain that just failed (`resolve_master`),
 * so a working keychain is the *only* thing that improves this. That is also why the strip has no retry
 * control — nothing the app can do from here changes the answer, and a button that re-probes the same
 * unavailable service is a control that does nothing (UR4.9's defect wearing a different hat).
 *
 * Nothing renders on tier 1 *or* tier 2: UR4.12's "durable" is the test, and the encrypted app-local
 * vault keeps keys across a restart. `degraded` is Desktop_Core's own word for "this tier does not",
 * which is why it is the gate rather than a list of backends maintained here.
 */
import { ShieldAlert } from "lucide-react";

import { cn } from "@/lib/utils";
import type { SecretStatus } from "@/lib/secure-store";

/** The active tier, as the consequence the user actually needs rather than its number. */
const TIER = "Keys are held in memory only.";
/** The one action that would improve it (UR4.11). */
const ACTION = "Unlock or install your system keychain, then restart Zoc AI.";
/** Only when Desktop_Core reported no cause — its own text already carries the consequence. */
const UNEXPLAINED = "They will need re-entering next launch.";

export interface DegradedSecretsStripProps {
  /** Desktop_Core's backend report. Rendered only when `degraded` is true. */
  status: SecretStatus | null;
  className?: string;
}

export function DegradedSecretsStrip({ status, className }: DegradedSecretsStripProps) {
  if (status === null || !status.degraded) return null;

  const cause = status.reason === null || status.reason.length === 0 ? UNEXPLAINED : status.reason;

  return (
    <div
      role="status"
      data-zoc-degraded-secrets=""
      data-zoc-secret-backend={status.backend}
      className={cn("flex shrink-0 items-center gap-2 border-b px-3 py-1", className)}
      style={{
        backgroundColor: "var(--zoc-elev-1)",
        borderColor: "var(--zoc-border)",
        color: "var(--zoc-text-secondary)",
        fontSize: "var(--zoc-text-label)",
      }}
    >
      <ShieldAlert
        aria-hidden
        className="size-3.5 shrink-0"
        style={{ color: "var(--zoc-ember)" }}
      />
      <span className="min-w-0 break-words">
        <span data-zoc-secret-tier="" style={{ color: "var(--zoc-text)" }}>
          {TIER}
        </span>{" "}
        {cause} <span data-zoc-secret-action="">{ACTION}</span>
      </span>
    </div>
  );
}
