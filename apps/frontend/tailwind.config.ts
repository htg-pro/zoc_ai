import type { Config } from "tailwindcss";
import animate from "tailwindcss-animate";

/* Token → utility mapping for the ZOC AI design system.
 *
 * Values live in `src/styles/theme.css`; this file only names them. The brief
 * (new_disgn/prompts/00-foundation.md) specifies Tailwind v4 `@theme`, which
 * would derive these utilities from the same `--color-*` names automatically.
 * This workspace is on tailwindcss 3.4.x, so the mapping is explicit and the
 * resulting class names are the ones v4 would emit — `bg-bg-2`, `text-text-2`,
 * `border-border-2`, `text-on-accent`.
 *
 * Deliberately NOT registered: the type scale. The design's sizes are
 * fractional (10.5 / 11.5 / 12.5) and the HTML export writes them as arbitrary
 * values, so screens use `text-[12.5px]` and `src/__tests__/design-tokens.test.ts`
 * fails the build on any size outside the scale. One source, one check, no
 * invented t-shirt names.
 */
const config: Config = {
  darkMode: ["class"],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        "bg-0": "var(--color-bg-0)",
        "bg-1": "var(--color-bg-1)",
        "bg-2": "var(--color-bg-2)",
        "bg-3": "var(--color-bg-3)",
        border: "var(--color-border)",
        "border-2": "var(--color-border-2)",
        "text-0": "var(--color-text-0)",
        "text-1": "var(--color-text-1)",
        "text-2": "var(--color-text-2)",
        "text-3": "var(--color-text-3)",
        accent: "var(--color-accent)",
        "accent-soft": "var(--color-accent-soft)",
        "on-accent": "var(--color-on-accent)",
        add: "var(--color-add)",
        del: "var(--color-del)",
        warn: "var(--color-warn)",
        info: "var(--color-info)",
        violet: "var(--color-violet)",
        "add-soft": "var(--color-add-soft)",
        "del-soft": "var(--color-del-soft)",
        "warn-soft": "var(--color-warn-soft)",
        "info-soft": "var(--color-info-soft)",
        "violet-soft": "var(--color-violet-soft)",
        "diff-add": "var(--color-diff-add)",
        "diff-del": "var(--color-diff-del)",
        backdrop: "var(--color-backdrop)",
      },
      fontFamily: {
        ui: ["Inter", "system-ui", "sans-serif"],
        sans: ["Inter", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "monospace"],
      },
      borderRadius: {
        card: "var(--radius-card)",
        control: "var(--radius-control)",
        chip: "var(--radius-chip)",
        popover: "var(--radius-popover)",
      },
      /* The five chrome measurements the QA checklist verifies (06-polish
       * §6.5). Named so a reflow bug is a one-line fix rather than a grep for
       * every `h-[40px]` in the tree. */
      spacing: {
        titlebar: "var(--h-titlebar)",
        statusbar: "var(--h-statusbar)",
        dock: "var(--h-terminal-dock)",
        sidebar: "var(--w-sidebar)",
        rightpanel: "var(--w-right-panel)",
      },
      transitionTimingFunction: {
        out: "var(--ease-out)",
      },
      transitionDuration: {
        instant: "var(--dur-instant)",
        fast: "var(--dur-fast)",
        base: "var(--dur-base)",
      },
    },
  },
  plugins: [animate],
};

export default config;
