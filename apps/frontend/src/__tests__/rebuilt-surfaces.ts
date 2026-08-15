/**
 * The surfaces the ui-rebuild owns, as one list — ui-rebuild UR6.3–UR6.7 and UR5.7.
 *
 * Two guards read the same surfaces off disk and would otherwise each keep their own copy of the
 * list: `brand-literals.test.ts` refuses a raw colour or an off-scale type size in them, and
 * `surface-contrast.test.ts` refuses a colour token they draw that the pair table has never
 * measured. Two lists is one list plus a way for the second guard to silently stop covering a
 * surface someone added to the first.
 *
 * A named list rather than a glob, for the reason brand-literals gives: the app is older than this
 * token set, and the surfaces outside the rebuild — the shadcn primitives, the terminal — would make
 * both guards fail on work nobody is doing. A file joins the list when its surface is rebuilt.
 *
 * Paths are relative to the frontend package root, which is `process.cwd()` under vitest.
 */
export const REBUILT_SURFACES = [
  "src/features/chat/AssistantView.tsx",
  "src/features/chat/EmptyState.tsx",
  "src/features/onboarding/OnboardingWizard.tsx",
  // Joined the list with 5.4, which is when its surface was written.
  "src/features/onboarding/CatalogDownload.tsx",
  "src/features/settings/sections/Appearance.tsx",
  "src/components/layout/Shell.tsx",
  "src/components/layout/ActivityBar.tsx",
  // Joined with 7.1: the peek is a new surface, and it draws its own chrome.
  "src/features/editor/OverlayEditor.tsx",
  // Joined with 7.4, which is when its five sub-scale sizes went to the scale.
  "src/features/settings/sections/Extensions.tsx",
  // Joined with 11.3: the isolated Run's review is a new surface, and it tints its own diff rows.
  "src/features/chat/worktree/WorktreeReview.tsx",
] as const;

/** The first-run surfaces, which task 7.6 holds to a stricter rule than the rest (UR5.7). */
export const FIRST_RUN_SURFACES = [
  "src/features/onboarding/OnboardingWizard.tsx",
  "src/features/onboarding/CatalogDownload.tsx",
] as const;
