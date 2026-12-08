/**
 * The palette as data — the same values `theme.css` declares, in a form a test can measure.
 *
 * Two copies of a colour is normally a defect, and it would be one here too if nothing checked:
 * `__tests__/token-contrast.test.ts` parses `theme.css` and fails when the two disagree, so this is a
 * mirror rather than a second source. The mirror has to exist because contrast is arithmetic on the
 * channel values and `vitest.config.ts` sets `css: false` — jsdom holds no stylesheet, every
 * `getComputedStyle` is `""`, and a contrast check driven through a render would pass for every
 * violation for ever.
 *
 * Values are verbatim from `new_disgn/prompts/00-foundation.md` §"Design tokens".
 */

/** Opaque colour tokens. The `-soft` washes are alpha over an unknown base and are handled below. */
export const TOKEN_VALUES = {
  "--color-bg-0": "#0b0c0e",
  "--color-bg-1": "#101114",
  "--color-bg-2": "#16181c",
  "--color-bg-3": "#1e2126",
  "--color-border": "#24262b",
  "--color-border-2": "#34373e",
  "--color-text-0": "#f5f7f8",
  "--color-text-1": "#e9eaec",
  "--color-text-2": "#9aa0a8",
  "--color-text-3": "#868c96",
  "--color-accent": "#35d0a5",
  "--color-on-accent": "#07130f",
  "--color-add": "#3fb950",
  "--color-del": "#f0616d",
  "--color-warn": "#e3b341",
  "--color-info": "#58a6ff",
  "--color-violet": "#a277ff",
} as const;

export type TokenName = keyof typeof TOKEN_VALUES;

/**
 * WCAG 2.1 thresholds, split by what the colour is doing.
 *
 * `body-text` is AA for normal text. `large-text` is AA for ≥18.66px bold or ≥24px regular, which in
 * this design is the 22px/24px/26px display sizes and up. `non-text` is the 1.4.11 bound for a shape
 * that carries meaning without a label — a meter fill, a selected-state border, a focus ring.
 *
 * `decorative` is the one that is not a WCAG level, and it is worth being explicit about why it exists
 * rather than quietly relaxing `non-token` to make the suite pass. The design's hairlines sit at
 * 1.17:1 (`--color-border` on `bg-2`) and 1.49:1 (`--color-border-2`), far under 1.4.11's 3:1 — as they
 * do in GitHub dark, VS Code Dark+ and every other dark IDE theme. That is defensible because 1.4.11
 * covers visuals *required to identify* a component or its state, and these hairlines are not doing
 * that job: a control is identified by its `bg-3` fill against the card, its label, and a focus ring
 * that does meet 3:1. Remove every border from this UI and it remains operable.
 *
 * What the 1.15 floor buys is the failure that is still real — a hairline nobody can see. It is set
 * just under the darkest pairing the design actually uses, so a palette edit that flattens a border
 * into its background fails here. It caught one on the way in: `Kbd` drew `border-border` on its
 * `bg-3` cap at 1.07:1, an edge that does not render, against 00-foundation's own rule that bg-3
 * controls take `border-2`.
 */
export const CONTRAST_THRESHOLDS = {
  "body-text": 4.5,
  "large-text": 3,
  "non-text": 3,
  decorative: 1.15,
} as const;

export type ContrastRole = keyof typeof CONTRAST_THRESHOLDS;

function channels(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  const full =
    value.length === 3
      ? value
          .split("")
          .map((c) => c + c)
          .join("")
      : value.slice(0, 6);
  return [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

/** WCAG relative luminance. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/**
 * A `-soft` wash composited over an opaque base.
 *
 * The soft tokens are hex-with-alpha (`#3fb9501a` is the tone at 10%), and a tone label on its own
 * soft fill is the pairing the design uses most — Badge, the result strips, the diff rows. Compositing
 * in sRGB rather than linear light is the conservative reading: a light wash over a dark base lands
 * *lighter* here than a linear mix would, so the ratio this yields is the lower bound.
 */
export function overSoft(tone: string, alphaHex: string, base: string): string {
  const alpha = parseInt(alphaHex, 16) / 255;
  const t = channels(tone);
  const b = channels(base);
  const mixed = t.map((c, i) => Math.round((c * alpha + (b[i] as number) * (1 - alpha)) * 255));
  return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

export interface TokenPair {
  readonly foreground: TokenName;
  readonly background: TokenName;
  readonly role: ContrastRole;
  /** The surface that renders it, so a stale row is findable rather than merely wrong. */
  readonly usage: string;
}

/**
 * Every foreground/background combination the design actually draws.
 *
 * Ordered by surface depth, and every row is measured by `token-contrast.test.ts`. A pair missing
 * from this table is not "unmeasured but fine" — the same test reads the `.tsx` surfaces off disk and
 * fails on a colour token no row here mentions.
 */
export const TOKEN_PAIRS: readonly TokenPair[] = [
  // Body copy, on each of the four surface levels.
  {
    foreground: "--color-text-0",
    background: "--color-bg-0",
    role: "body-text",
    usage: "titlebar / window headings",
  },
  {
    foreground: "--color-text-0",
    background: "--color-bg-1",
    role: "body-text",
    usage: "page and popup headings",
  },
  {
    foreground: "--color-text-0",
    background: "--color-bg-2",
    role: "body-text",
    usage: "card headings on a bg-2 card",
  },
  {
    foreground: "--color-text-1",
    background: "--color-bg-0",
    role: "body-text",
    usage: "titlebar labels",
  },
  {
    foreground: "--color-text-1",
    background: "--color-bg-1",
    role: "body-text",
    usage: "transcript body, settings row titles, StatTile value",
  },
  {
    foreground: "--color-text-1",
    background: "--color-bg-2",
    role: "body-text",
    usage: "card body, RadioCard title",
  },
  {
    foreground: "--color-text-1",
    background: "--color-bg-3",
    role: "body-text",
    usage: "input text, active Segmented slot, Chip label",
  },
  {
    foreground: "--color-text-2",
    background: "--color-bg-1",
    role: "body-text",
    usage: "secondary copy, activity table cells",
  },
  {
    foreground: "--color-text-2",
    background: "--color-bg-2",
    role: "body-text",
    usage: "card secondary copy, mono values",
  },
  {
    foreground: "--color-text-2",
    background: "--color-bg-3",
    role: "body-text",
    usage: "Chip and Select values",
  },

  // Meta and placeholder text is still normal-size text, so it must meet 4.5:1.
  {
    foreground: "--color-text-3",
    background: "--color-bg-1",
    role: "body-text",
    usage: "meta / placeholder / uppercase labels, StatTile label and delta",
  },
  {
    foreground: "--color-text-3",
    background: "--color-bg-2",
    role: "body-text",
    usage: "RadioCard description, meta on a bg-2 card",
  },
  {
    foreground: "--color-text-3",
    background: "--color-bg-3",
    role: "body-text",
    usage: "Kbd caps, inactive Segmented slot",
  },

  // The accent fill. 00-foundation: "Text on accent fills is #07130F (never white)."
  {
    foreground: "--color-on-accent",
    background: "--color-accent",
    role: "body-text",
    usage: "primary Button, active Segmented ON slot",
  },

  /* Accent as *text*, which is a separate role from accent as a shape and needs the
   * stricter 4.5:1 — the inline "View all" / "Open Settings" links on a card head and
   * the mono `running` state label are 11px words a user has to read, not fills. It
   * clears 4.5 comfortably, so the design's link colour needs no second tone. */
  {
    foreground: "--color-accent",
    background: "--color-bg-1",
    role: "body-text",
    usage: "inline links, 'running' state label",
  },

  // Status tones on the surfaces they appear on. Their soft washes are measured separately, because
  // the wash is alpha over one of these backgrounds rather than a token of its own.
  {
    foreground: "--color-add",
    background: "--color-bg-1",
    role: "body-text",
    usage: "added counts, pass states",
  },
  {
    foreground: "--color-add",
    background: "--color-bg-2",
    role: "body-text",
    usage: "risk 'low', pass badges on a card",
  },
  {
    foreground: "--color-del",
    background: "--color-bg-1",
    role: "body-text",
    usage: "error copy, removed counts",
  },
  {
    foreground: "--color-del",
    background: "--color-bg-2",
    role: "body-text",
    usage: "danger Button label",
  },
  {
    foreground: "--color-warn",
    background: "--color-bg-1",
    role: "body-text",
    usage: "warning strip, degraded states",
  },
  {
    foreground: "--color-warn",
    background: "--color-bg-2",
    role: "body-text",
    usage: "risk 'medium', slow badges",
  },
  {
    foreground: "--color-info",
    background: "--color-bg-1",
    role: "body-text",
    usage: "informational badges, RAM meter label",
  },
  {
    foreground: "--color-info",
    background: "--color-bg-2",
    role: "body-text",
    usage: "'unstaged' badge on a card",
  },
  {
    foreground: "--color-violet",
    background: "--color-bg-1",
    role: "body-text",
    usage: "reasoning parts",
  },
  {
    foreground: "--color-violet",
    background: "--color-bg-2",
    role: "body-text",
    usage: "reasoning badge on a card",
  },

  // Non-text: the shapes that carry state, held to 1.4.11's 3:1.
  {
    foreground: "--color-accent",
    background: "--color-bg-1",
    role: "non-text",
    usage: "focus ring, active rail item",
  },
  {
    foreground: "--color-accent",
    background: "--color-bg-2",
    role: "non-text",
    usage: "meter fill, selected RadioCard border",
  },
  {
    foreground: "--color-accent",
    background: "--color-bg-3",
    role: "non-text",
    usage: "slider fill on its own track",
  },

  /* Decorative hairlines. The pairing rule is the point of these rows, not the ratios: `--color-border`
   * separates surfaces (bg-1 panels, bg-2 cards) and `--color-border-2` frames controls (bg-3 fills).
   * `--color-border` on bg-3 is deliberately absent — it measures 1.07:1, an edge that does not
   * render, and `token-contrast.test.ts` fails any surface that draws a token no row here mentions. */
  {
    foreground: "--color-border",
    background: "--color-bg-0",
    role: "decorative",
    usage: "titlebar underline",
  },
  {
    foreground: "--color-border",
    background: "--color-bg-1",
    role: "decorative",
    usage: "panel and pane dividers",
  },
  {
    foreground: "--color-border",
    background: "--color-bg-2",
    role: "decorative",
    usage: "card frame, settings row dividers",
  },
  {
    foreground: "--color-border-2",
    background: "--color-bg-1",
    role: "decorative",
    usage: "secondary Button, control frames on a panel",
  },
  {
    foreground: "--color-border-2",
    background: "--color-bg-2",
    role: "decorative",
    usage: "control frames on a card",
  },
  {
    foreground: "--color-border-2",
    background: "--color-bg-3",
    role: "decorative",
    usage: "Chip, Select, Kbd, IconButton edges",
  },
];

/**
 * The tone-on-its-own-soft-wash pairings, which no `TokenPair` can express.
 *
 * `Badge tone="warn"` puts `--color-warn` on `--color-warn-soft`, and the soft token is the same hue
 * at 10% over whatever the card is. This is where a tone badge stops being legible, so it is measured
 * rather than assumed: at 10% over `bg-2` a warn label holds; at 40% it would not.
 */
export const SOFT_WASHES = [
  { tone: "--color-add", alpha: "1a", base: "--color-bg-2", usage: 'Badge tone="add"' },
  { tone: "--color-del", alpha: "1a", base: "--color-bg-2", usage: 'Badge tone="del"' },
  { tone: "--color-warn", alpha: "1a", base: "--color-bg-2", usage: 'Badge tone="warn"' },
  { tone: "--color-info", alpha: "1a", base: "--color-bg-2", usage: 'Badge tone="info"' },
  { tone: "--color-violet", alpha: "1a", base: "--color-bg-2", usage: 'Badge tone="violet"' },
  {
    tone: "--color-accent",
    alpha: "22",
    base: "--color-bg-2",
    usage: "selected RadioCard, Chip selected",
  },
] as const satisfies readonly {
  tone: TokenName;
  alpha: string;
  base: TokenName;
  usage: string;
}[];
