/**
 * The four approval postures as the two surfaces that offer them name them — 03-onboarding.md §3.7 and
 * 05-settings-pages.md §5.8.
 *
 * Both prompts say the same thing from opposite ends: §3.7 requires its selection to be "reflected on
 * Settings → Permissions (same source of truth, no duplicate state)", and §5.8 opens with "Same source
 * of truth as onboarding step 7". The *value* was never the risk — it has always been
 * {@link RunMode}, which `evaluatePermission` reads. The risk was the copy: four titles and four
 * sentences, written twice, drifting the first time one of them is reworded.
 *
 * Typed structurally rather than as `RadioCardOption<RunMode>` so a policy module stays free of a
 * component's props type. The two callers spread it into `RadioCardGroup`, whose option type this
 * satisfies by shape.
 */

import { detectDestructiveIntent } from "./destructive-intent";
import type { RunMode } from "./permissions-engine";

export interface ApprovalModeCard {
  value: RunMode;
  title: string;
  description: string;
  badge?: string;
  badgeTone?: "accent" | "warn";
  /** The risk cell: a property of the posture, not a measurement. */
  trailing: string;
  trailingTone: "add" | "warn" | "del" | "neutral";
}

/**
 * `allowlist` carries `neutral` rather than `add` because "medium" twice in two different colours
 * would read as two different verdicts.
 */
export const APPROVAL_MODES: readonly ApprovalModeCard[] = [
  {
    value: "ask",
    title: "Ask every time",
    description: "Every file write and shell command waits for you.",
    trailing: "low",
    trailingTone: "add",
  },
  {
    value: "allowlist",
    title: "Default approvals",
    description: "Reads and edits inside the worktree run freely; commands and pushes ask.",
    badge: "recommended",
    badgeTone: "accent",
    trailing: "medium",
    trailingTone: "neutral",
  },
  {
    value: "sandboxed",
    title: "Auto-approve in worktree",
    description: "Anything scoped to the worktree runs. Outside it still asks.",
    trailing: "medium",
    trailingTone: "warn",
  },
  {
    value: "all",
    title: "Full auto",
    description: "No prompts at all, including network and git push.",
    badge: "risky",
    badgeTone: "warn",
    trailing: "high",
    trailingTone: "del",
  },
];

/** The posture §5.8 puts a confirmation in front of, because it removes every prompt at once. */
export const CONFIRMED_MODE: RunMode = "all";

/**
 * Why a pattern is too dangerous to stand as a permanent permission — §5.8's "warns on dangerous
 * patterns (`rm *`, `sudo`, `curl | sh`) instead of accepting them silently".
 *
 * A second predicate beside `detectDestructiveIntent` rather than three more entries in its list,
 * because the two questions are different. That one asks "does this text ask for something
 * destructive", and it runs over prompts a user is typing — `sudo` there is a sentence, not a grant.
 * This one asks "is this a standing permission wide enough to cover something destructive later", and
 * breadth is the whole risk: `rm *` is not destructive as a string, it is destructive as a rule.
 */
export function riskyAllowlistPattern(pattern: string): string | null {
  const value = pattern.trim();
  if (value.length === 0) return "Enter a command pattern.";
  // A leading wildcard allowlists everything, which turns the approval mode off from inside the table.
  if (value === "*" || value.startsWith("*")) return "A pattern starting with * allows every command.";
  if (/^sudo\b/u.test(value)) return "sudo runs as root — approve those commands one at a time.";
  if (/\|\s*(?:sh|bash|zsh)\b/u.test(value)) return "Piping a download into a shell runs unreviewed code.";
  if (/^rm\b/u.test(value)) return "rm deletes without a prompt once it is allowlisted.";
  const destructive = detectDestructiveIntent(value);
  if (destructive.destructive) return `Matches ${destructive.matched ?? "a destructive command"}.`;
  return null;
}
