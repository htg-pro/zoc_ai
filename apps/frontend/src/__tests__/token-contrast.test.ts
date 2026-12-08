/**
 * Contrast, measured on the palette rather than on a render.
 *
 * Replaces `surface-contrast.test.ts`, which measured the `--zoc-*` token set — a different, older
 * palette — against a hand-list of deleted files, and read one assertion out of a `color-mix()` share
 * in a component that no longer exists.
 *
 * Two things are checked and they fail for different reasons:
 *
 *   1. **The mirror is accurate.** `styles/tokens.ts` restates what `theme.css` declares, and a mirror
 *      that has drifted measures a palette the app does not use. This is the assertion that makes the
 *      duplication safe rather than merely convenient.
 *   2. **Every pairing the design draws is legible.** Arithmetic on the channel values, because
 *      `vitest.config.ts` sets `css: false` — jsdom holds no stylesheet at all, so a contrast check
 *      routed through `getComputedStyle` would read `""` for every colour and pass for every violation
 *      for ever. That is not a hypothetical: it is why the old guard read files off disk too.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  CONTRAST_THRESHOLDS,
  contrastRatio,
  overSoft,
  SOFT_WASHES,
  TOKEN_PAIRS,
  TOKEN_VALUES,
  type TokenName,
} from "@/styles/tokens";

import { codeLines, source, surfaceFiles } from "./surfaces";

const THEME = readFileSync("src/styles/theme.css", "utf8");
const LIGHT_THEME = readFileSync("src/styles/theme-light.css", "utf8");

/** `--color-x: #hex;` declarations from `theme.css`, which is the source of truth. */
function declaredTokens(css = THEME): Map<string, string> {
  const declared = new Map<string, string>();
  for (const match of css.matchAll(/(--color-[a-z0-9-]+):\s*(#[0-9a-fA-F]{3,8})\s*;/gu)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) declared.set(name, value.toLowerCase());
  }
  return declared;
}

describe("token mirror", () => {
  const declared = declaredTokens();

  it("finds the palette in theme.css", () => {
    // If the parse breaks, every per-token assertion below silently has nothing to compare against.
    expect(declared.size).toBeGreaterThanOrEqual(Object.keys(TOKEN_VALUES).length);
  });

  it.each(Object.entries(TOKEN_VALUES))("%s matches theme.css", (name, value) => {
    expect(declared.get(name), `${name} has drifted from theme.css`).toBe(value.toLowerCase());
  });
});

describe("contrast", () => {
  it("uses the normal-text threshold for every meta-text pairing", () => {
    const metaPairs = TOKEN_PAIRS.filter((pair) => pair.foreground === "--color-text-3");
    expect(metaPairs.length).toBeGreaterThanOrEqual(3);
    expect(metaPairs.every((pair) => pair.role === "body-text")).toBe(true);
  });

  it.each([0, 1, 2, 3])("light-mode small labels meet AA on bg-%i", (surface) => {
    const light = declaredTokens(LIGHT_THEME);
    expect(
      contrastRatio(light.get("--color-text-3")!, light.get(`--color-bg-${surface}`)!),
    ).toBeGreaterThanOrEqual(4.5);
  });
  it.each(TOKEN_PAIRS)("$foreground on $background — $usage", (pair) => {
    const ratio = contrastRatio(TOKEN_VALUES[pair.foreground], TOKEN_VALUES[pair.background]);
    const threshold = CONTRAST_THRESHOLDS[pair.role];
    expect(
      Number(ratio.toFixed(2)),
      `${pair.foreground} on ${pair.background} is ${ratio.toFixed(2)}:1, needs ${threshold}:1 for ${pair.role} (${pair.usage})`,
    ).toBeGreaterThanOrEqual(threshold);
  });

  it.each(SOFT_WASHES)("$tone on its own soft wash — $usage", (wash) => {
    const background = overSoft(TOKEN_VALUES[wash.tone], wash.alpha, TOKEN_VALUES[wash.base]);
    const ratio = contrastRatio(TOKEN_VALUES[wash.tone], background);
    expect(
      Number(ratio.toFixed(2)),
      `${wash.tone} on ${background} (${wash.alpha} over ${wash.base}) is ${ratio.toFixed(2)}:1 — ${wash.usage}`,
    ).toBeGreaterThanOrEqual(CONTRAST_THRESHOLDS["body-text"]);
  });

  /**
   * The rule that keeps the table from going stale: a surface may only draw a colour this file measures.
   *
   * Without it the table above is a list of pairings someone once considered, and a new screen using
   * `text-text-3` on `bg-0` — 2.9:1, below even the large-text bound — would pass the whole suite by
   * simply not being mentioned.
   */
  it("measures every colour token the surfaces actually draw", () => {
    const measured = new Set<TokenName>();
    for (const pair of TOKEN_PAIRS) {
      measured.add(pair.foreground);
      measured.add(pair.background);
    }
    for (const wash of SOFT_WASHES) {
      measured.add(wash.tone);
      measured.add(wash.base);
    }

    // Utility → token: `text-text-2` and `bg-bg-3` both resolve through the config's explicit mapping,
    // so the class suffix is the token name minus the `--color-` prefix.
    const suffixes = new Map<string, TokenName>();
    for (const name of Object.keys(TOKEN_VALUES) as TokenName[]) {
      suffixes.set(name.replace("--color-", ""), name);
    }

    const unmeasured: string[] = [];
    for (const file of surfaceFiles()) {
      codeLines(source(file)).forEach((line, index) => {
        for (const match of line.matchAll(
          /\b(?:text|bg|border|fill|stroke|ring|from|to|via)-([a-z0-9-]+)\b/gu,
        )) {
          const token = suffixes.get(match[1] ?? "");
          if (token !== undefined && !measured.has(token)) {
            unmeasured.push(`${file}:${index + 1} ${match[0]} → ${token}`);
          }
        }
      });
    }

    expect(
      [...new Set(unmeasured)],
      "add the pairing to TOKEN_PAIRS in src/styles/tokens.ts so its ratio is measured",
    ).toEqual([]);
  });

  /**
   * The one hairline pairing that does not render: `--color-border` on a `bg-3` fill, at 1.07:1.
   *
   * A ratio table cannot catch this on its own, because it only knows which pairings are *declared* —
   * and this one is declared nowhere precisely because it is wrong. So the misuse is checked directly:
   * a class list that fills with `bg-bg-3` takes `border-border-2`, which is 00-foundation's own rule
   * for every bg-3 control ("Chip — bg-3, border-2", "Select — bg-3 + border-2").
   *
   * Line-scoped rather than element-scoped, which is the honest limit here: a `bg-bg-3` and a
   * `border-border` split across two lines of one long `cn()` call would slip through. Every control in
   * the tree keeps its fill and its frame adjacent, so the cheap version is the one that runs.
   */
  it("frames every bg-3 fill with border-2", () => {
    const invisible: string[] = [];
    for (const file of surfaceFiles()) {
      codeLines(source(file)).forEach((line, index) => {
        if (!line.includes("bg-bg-3")) return;
        if (/\bborder-border(?!-2)\b/u.test(line)) {
          invisible.push(`${file}:${index + 1} ${line.trim()}`);
        }
      });
    }
    expect(invisible, "border-border on bg-bg-3 is 1.07:1 — use border-border-2").toEqual([]);
  });
});
