/**
 * The brand pass, as a guard rather than a review — ui-rebuild UR6.3, UR6.4, UR6.5, UR6.7.
 *
 * Phase 8's own note says it is "the phase most likely to be declared done without being done,
 * because 'applied consistently' has no compiler". This is the compiler: it reads the surfaces this
 * rebuild owns off disk and refuses a raw colour or a hard-coded type size in any of them.
 *
 * Read from disk rather than asserted through a render, for the reason `markdown-typography.test.ts`
 * gives: `vitest.config.ts` sets `css: false`, so jsdom holds no stylesheet and every computed value
 * is `""`. A `getComputedStyle` check here would pass for every violation forever.
 *
 * Scope is a named list, not a glob. The app is older than this token set and there are surfaces —
 * the legacy `features/agent` tree, `components/ui`'s shadcn primitives, the terminal — whose
 * literals are outside this rebuild and would make the guard fail on work nobody is doing. A file
 * joins the list when its surface is rebuilt. The list moved to `rebuilt-surfaces.ts` with 7.6, so
 * the contrast guard added there covers exactly the same surfaces.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { REBUILT_SURFACES } from "./rebuilt-surfaces";

/** The surfaces this rebuild owns. Relative to the frontend package root. */
const GUARDED = REBUILT_SURFACES;

/**
 * Type sizes that are deliberately outside the scale, with the reason.
 *
 * An allowlist rather than a blanket exemption, so adding one is a decision someone has to write
 * down here. Each entry names every file it covers — the same sub-scale size can be legitimate in
 * one place and lazy in another.
 */
const SIZE_EXCEPTIONS: Readonly<Record<string, readonly string[]>> = {
  // Numerals inside a disc smaller than the smallest scale step: the first-run aside's 16px step
  // number, and the Activity bar's 14px count badge. `--zoc-text-label` (11px) does not fit either.
  "text-[9px]": [
    "src/features/onboarding/OnboardingWizard.tsx",
    "src/components/layout/ActivityBar.tsx",
  ],
  // The keyboard shortcut in a tooltip, in the mono face. It is a glyph cluster (⌘⇧F) rather than
  // prose, and at the label size it crowds the label it annotates.
  "text-[10px]": ["src/components/layout/ActivityBar.tsx"],
};

function source(file: string): string {
  return readFileSync(resolve(process.cwd(), file), "utf8");
}

/** Lines with the `//` and `/* … *\/` comment bodies removed, so prose cannot fail the guard. */
function codeLines(text: string): { line: string; number: number }[] {
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//gu, "");
  return withoutBlocks
    .split("\n")
    .map((line, index) => ({ line: line.replace(/\/\/.*$/u, ""), number: index + 1 }))
    .filter((entry) => entry.line.trim().length > 0);
}

describe("the brand pass holds on every surface this rebuild owns (UR6.3, UR6.5)", () => {
  it("uses no raw colour literal", () => {
    // `hsl(var(--token))` and `color-mix(in oklab, var(--zoc-…))` are the two legitimate forms: both
    // resolve a token. A bare hex or `rgb(` is a value nobody can re-theme and nobody has audited
    // for contrast.
    const offenders: string[] = [];
    for (const file of GUARDED) {
      for (const { line, number } of codeLines(source(file))) {
        if (/#[0-9a-fA-F]{3,8}\b/u.test(line) || /\brgba?\(\s*\d/u.test(line)) {
          offenders.push(`${file}:${String(number)} ${line.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("takes every type size from the scale", () => {
    const offenders: string[] = [];
    for (const file of GUARDED) {
      for (const { line, number } of codeLines(source(file))) {
        // `text-[length:var(--zoc-text-…)]` is the scale; `text-[13px]` is not.
        for (const match of line.matchAll(/text-\[[0-9.]+px\]/gu)) {
          const literal = match[0];
          if ((SIZE_EXCEPTIONS[literal] ?? []).includes(file)) continue;
          offenders.push(`${file}:${String(number)} ${literal}`);
        }
        for (const match of line.matchAll(/(fontSize|lineHeight): "[0-9]/gu)) {
          offenders.push(`${file}:${String(number)} ${match[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("declares no local transition or radius literal", () => {
    // Motion belongs to the duration/easing tokens and the motion variants; radii derive from
    // `--zoc-radius-*`. A local `transition: 300ms` is how a surface comes to animate differently
    // from the one beside it, and it ignores the reduced-motion preference entirely.
    const offenders: string[] = [];
    for (const file of GUARDED) {
      for (const { line, number } of codeLines(source(file))) {
        if (/transition:\s*[^v]/u.test(line) || /borderRadius: "[0-9]/u.test(line)) {
          offenders.push(`${file}:${String(number)} ${line.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps every guarded file on the list readable, so the guard cannot silently cover nothing", () => {
    // The failure this catches is a rename: a file moved, the entry goes stale, and the guard passes
    // over an empty set for ever.
    for (const file of GUARDED) {
      expect(source(file).length, file).toBeGreaterThan(200);
    }
  });
});
