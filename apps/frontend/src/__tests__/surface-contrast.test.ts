/**
 * Every colour a rebuilt surface draws has been measured — ui-rebuild UR5.7 (task 7.6).
 *
 * UR5.7 asks that the pairs introduced by UR3, UR4 and UR5 satisfy the thresholds the token property
 * already asserts. Most of that is satisfied by the pairs themselves: they are rows in
 * `features/chat/tokens.ts` now, and `features/chat/__tests__/tokens.property.test.ts` loops the
 * table, so a row below 4.5:1 fails there without an edit here. What that leaves is the gap this file
 * closes — **a table can be complete and still not be about the surfaces**. Nothing stopped 7.6 from
 * declaring the pairs it felt like declaring.
 *
 * So: the surfaces are read off disk and every `--zoc-*` colour token they draw has to appear in some
 * declared pair. It is a token-level check, not a pairing-level one, and the reason is worth stating
 * rather than hiding — a background arrives from an ancestor element, often from a component in
 * another file, and static analysis cannot say which one. The pairing stays a declared fact whose
 * `usage` string names the surface that renders it, which is what makes a stale row findable. What
 * this catches is the drift that actually happens: a surface starts using a colour nobody audited.
 *
 * Read from disk rather than through a render, for the reason `brand-literals.test.ts` gives:
 * `vitest.config.ts` sets `css: false`, so jsdom holds no stylesheet and every computed colour is
 * `""` — a `getComputedStyle` contrast check would pass for every violation for ever.
 *
 * **Out of scope, deliberately.** The shadcn palette (`--background`, `--card`, `--muted-foreground`)
 * is a second token set these surfaces also use, and it is not the set UR5.7's property measures.
 * It predates the rebuild and every older surface draws it too, so it is not a pair this rebuild
 * *introduced*; unifying the two sets is UR6's subject, not this task's.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CONTRAST_THRESHOLDS,
  TOKEN_PAIRS,
  TOKEN_VALUES,
  relativeLuminance,
  type TokenName,
} from "@/features/chat/tokens";
import { FIRST_RUN_SURFACES, REBUILT_SURFACES } from "./rebuilt-surfaces";

/** Source with `//` and `/* … *\/` bodies removed, so prose about a token is not a use of it. */
function codeOf(file: string): string {
  return readFileSync(resolve(process.cwd(), file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\/\/.*$/gmu, "");
}

/** The colour tokens a surface draws — every `--zoc-*` the pair table holds a value for. */
function tokensDrawnBy(file: string): TokenName[] {
  const known = new Set<string>(Object.keys(TOKEN_VALUES));
  const drawn = new Set<TokenName>();
  for (const match of codeOf(file).matchAll(/--zoc-[a-z0-9-]+/gu)) {
    if (known.has(match[0])) drawn.add(match[0] as TokenName);
  }
  return [...drawn];
}

describe("Feature: zoc-ui-rebuild, task 7.6: every colour a rebuilt surface draws is a measured pair (UR5.7)", () => {
  it("declares a pair for every colour token the rebuilt surfaces use", () => {
    // Before 7.6 the table was the Chat_Surface's: it had no pair on `--zoc-elev-1`, none of the
    // three text tiers the first-run aside puts on `--zoc-panel`, and no `--zoc-ember` on `--zoc-bg`
    // — all of them colours a shipped surface was already drawing.
    const paired = new Set<TokenName>(
      TOKEN_PAIRS.flatMap((pair) => [pair.foreground, pair.background]),
    );
    const unmeasured: string[] = [];
    for (const file of REBUILT_SURFACES) {
      for (const token of tokensDrawnBy(file)) {
        if (!paired.has(token)) unmeasured.push(`${file} draws ${token}, which no pair measures`);
      }
    }
    expect(unmeasured).toEqual([]);
  });

  it("colours no first-run text with --zoc-text-faint", () => {
    // The one pair UR5.7 found failing. Faint measures 4.00:1 on `--zoc-bg` and 3.83:1 on
    // `--zoc-panel`, and the first-run aside used it for the step list, the settled-choice rows, the
    // machine summary and the footer — text, not the glyphs `tokens.ts` restricts it to. It appears
    // in these two files in a `color:` position or not at all, so its absence is the rule.
    const offenders = FIRST_RUN_SURFACES.filter((file) =>
      /--zoc-text-faint/u.test(codeOf(file)),
    ).map((file) => `${file}: faint is a glyph colour — text carrying meaning is --zoc-text-muted`);
    expect(offenders).toEqual([]);
  });

  it("keeps the warning strip legible over its own tint, at the percentage the strip declares", () => {
    // The one background here that is not a token: a 10% wash of `--zoc-ember` over `--zoc-bg`,
    // carrying ember text. The percentage is read from the surface rather than assumed, because the
    // tint is what decides the pair — at 40% the same strip measures 2.13:1. Anchored on
    // `backgroundColor`, because the strip's border is a second `color-mix` of the same token at a
    // stronger share, and the border is not what the text sits on.
    const source = codeOf("src/features/onboarding/OnboardingWizard.tsx");
    const declared =
      /backgroundColor:\s*"color-mix\(in oklab, var\(--zoc-ember\) (\d+)%, transparent\)"/u.exec(
        source,
      );
    expect(declared, "the browser-preview strip no longer declares an ember tint").not.toBeNull();
    const share = Number(declared?.[1] ?? Number.NaN) / 100;
    expect(Number.isFinite(share)).toBe(true);

    // Mixed in linear light, which is the conservative reading of `color-mix(in oklab, …)`: oklab
    // interpolates near perceptual lightness, so a light wash over a dark base lands *darker* there
    // than here — 7.5:1 rather than the 4.87:1 this computes. A bound that fails first is the one
    // worth asserting.
    const ember = relativeLuminance(TOKEN_VALUES["--zoc-ember"]);
    const base = relativeLuminance(TOKEN_VALUES["--zoc-bg"]);
    const strip = share * ember + (1 - share) * base;
    const ratio = (Math.max(ember, strip) + 0.05) / (Math.min(ember, strip) + 0.05);
    expect(ratio, `ember on a ${String(share * 100)}% ember tint`).toBeGreaterThanOrEqual(
      CONTRAST_THRESHOLDS["body-text"],
    );
  });
});
