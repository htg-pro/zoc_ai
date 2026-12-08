/**
 * The eight-step machine behind `/onboarding/:step` — 03-onboarding.md §3.0.
 *
 * Pure, and separate from the store because §3.0's acceptance is a claim about *routes*: "every step
 * reachable by URL". A slug that only exists inside a component cannot be asserted; these functions
 * can, without a DOM.
 *
 * ## This is not `wizard-steps.ts`
 *
 * That module is the pre-rebuild six-step machine (`welcome → workspace → model → hardware →
 * telemetry → ready`) and nothing but its own tests imports it. Its order, its step set and its
 * telemetry step all disagree with the eight frames in `onboarding-screens.html`, so this is a new
 * machine rather than an edit to that one — and its tests keep passing untouched, which is the only
 * way to tell that nothing else was relying on the old order.
 */

/** One per frame in the export, in the order the flow walks them. */
export type OnboardingStep =
  | "welcome"
  | "hardware"
  | "model"
  | "download"
  | "runtime"
  | "workspace"
  | "approvals"
  | "ready";

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  "welcome",
  "hardware",
  "model",
  "download",
  "runtime",
  "workspace",
  "approvals",
  "ready",
];

export const ONBOARDING_ROUTE_PREFIX = "/onboarding";

export function routeFor(step: OnboardingStep): string {
  return `${ONBOARDING_ROUTE_PREFIX}/${step}`;
}

/**
 * The step a hash route names, or `null` when the route is not ours.
 *
 * A bare `/onboarding` resolves to the first step rather than to `null`, because that is the URL a
 * user types and a redirect is cheaper than an error state. An unknown slug is `null`, not the first
 * step: silently rewriting `/onboarding/hardwear` to Welcome would lose a bookmark without saying so.
 */
export function stepFromRoute(route: string): OnboardingStep | null {
  const trimmed = route.replace(/\/+$/, "");
  if (trimmed === ONBOARDING_ROUTE_PREFIX) return ONBOARDING_STEPS[0]!;
  if (!trimmed.startsWith(`${ONBOARDING_ROUTE_PREFIX}/`)) return null;
  const slug = trimmed.slice(ONBOARDING_ROUTE_PREFIX.length + 1);
  return ONBOARDING_STEPS.find((step) => step === slug) ?? null;
}

export function nextStep(step: OnboardingStep): OnboardingStep | null {
  return ONBOARDING_STEPS[ONBOARDING_STEPS.indexOf(step) + 1] ?? null;
}

export function previousStep(step: OnboardingStep): OnboardingStep | null {
  const index = ONBOARDING_STEPS.indexOf(step);
  return index > 0 ? ONBOARDING_STEPS[index - 1]! : null;
}

/**
 * One move in either direction, walking past `download` when there is nothing downloading.
 *
 * §3.3's "Skip for now" leaves no model, and the step after it is a progress card for a transfer
 * that was never started. Both directions need the same rule, not just the forward one: Back from
 * Runtime lands on the same dead screen otherwise.
 *
 * `hasDownload` rather than a store read, so the rule is assertable without one.
 */
export function walkFrom(
  step: OnboardingStep,
  delta: 1 | -1,
  hasDownload: boolean,
): OnboardingStep | null {
  const move = (from: OnboardingStep) => (delta === 1 ? nextStep(from) : previousStep(from));
  const first = move(step);
  return first === "download" && !hasDownload ? move("download") : first;
}

/**
 * The bar's pips — seven, not eight, and that is the export's arrangement rather than an off-by-one.
 *
 * `onboarding-screens.html` draws the Downloading frame with the *same* pip lit as First Model: the
 * download is what picking a model does, not a stage of its own, so the progress indicator does not
 * advance. Eight pips would claim the flow got longer when it did not.
 */
export const PIP_COUNT = 7;

const PIP_OF: Record<OnboardingStep, number> = {
  welcome: 0,
  hardware: 1,
  model: 2,
  download: 2,
  runtime: 3,
  workspace: 4,
  approvals: 5,
  ready: 6,
};

export type PipState = "done" | "current" | "upcoming";

export function pipStates(step: OnboardingStep): readonly PipState[] {
  const active = PIP_OF[step];
  return Array.from({ length: PIP_COUNT }, (_unused, index) =>
    index < active ? "done" : index === active ? "current" : "upcoming",
  );
}
