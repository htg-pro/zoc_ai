/**
 * The design-token guard: every surface takes its colour, type and motion from the token layer.
 *
 * Replaces `brand-literals.test.ts`, which checked the same idea against a hand-list of eleven files
 * that are all now deleted, and whose type rule was the exact inverse of the one this design needs —
 * it banned `text-[Npx]` outright, and this design expresses its entire type scale that way.
 *
 * ## Why the allowed type sizes are a big list rather than a scale
 *
 * `new_disgn/prompts/00-foundation.md:52` states "Type scale actually used: 10.5 / 11 / 11.5 / 12.5 /
 * 13 / 14 / 16 / 20 / 23 / 27 px". That line is wrong in both directions and was checked rather than
 * believed: the HTML export uses `text-[12px]` 432 times, `text-[10px]` 124 and `text-[9.5px]` 105 —
 * none of which the line lists, and one of which the same file contradicts itself on eleven lines
 * later ("Pill / Badge — mono 9.5px") — while `23px` and `27px` appear in the export zero times.
 *
 * So the allowed set below is extracted from the export, not from the prose. Re-derive it with:
 *
 *     grep -rhoE 'text-\[[0-9.]+px\]' new_disgn/html/ | sort | uniq -c | sort -rn
 *
 * That makes this rule weaker than a ten-value scale would be, and it is worth being honest about how
 * much weaker: the design has ~24 distinct sizes because it was drawn per-screen in a design tool, so
 * this cannot catch "13px where 12.5px was meant". What it does catch is every size the designer never
 * drew — `18px`, `21px`, `28px`, `15.5px` — and, more usefully, Tailwind's preset size classes, which
 * are the drift that actually happens when someone types `text-sm` out of habit.
 */
import { describe, expect, it } from "vitest";

import { codeLines, SURFACE_FLOOR, source, surfaceFiles } from "./surfaces";

const SURFACES = surfaceFiles();

/**
 * Every `text-[Npx]` value the design export uses, sorted.
 *
 * The long tail is real, which is why it is here: `7px` is the status dot glyph, `13.5px` the sidebar
 * workspace name, `14.5px` the onboarding "Get Started" label, `19px`/`22px` page titles, `24px` the
 * onboarding brand, `26px` a StatTile value, `36`/`42`/`58px` the onboarding hero. Each was looked at
 * before being allowed rather than admitted because it appeared.
 */
const EXPORT_TYPE_SIZES: ReadonlySet<string> = new Set([
  "7",
  "9",
  "9.5",
  "10",
  "10.5",
  "11",
  "11.5",
  "12",
  "12.5",
  "13",
  "13.5",
  "14",
  "14.5",
  "15",
  "16",
  "17",
  "19",
  "20",
  "22",
  "24",
  "26",
  "36",
  "42",
  "58",
]);

/** The three motion tokens, in ms. `--dur-instant` / `--dur-fast` / `--dur-base`. */
const DURATIONS: ReadonlySet<string> = new Set(["80", "120", "180"]);

/** Matches a hex colour or an `rgb(`/`rgba(` call — the two ways a raw colour reaches a className. */
const COLOUR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d/u;

/** Tailwind's preset type sizes. Present in the config but never correct here. */
const PRESET_TYPE_SIZE = /\btext-(xs|sm|base|lg|xl|[2-9]xl)\b/u;

/** A font utility that is not one of the two the theme declares. */
const OFF_TOKEN_FONT = /\bfont-(sans|serif|\[)/u;

/**
 * The one native element the token layer cannot reach.
 *
 * Lowercase only, because JSX's own case rule is the distinction being drawn: `<Select>` is the design's
 * Radix primitive and `<select>` is the platform's widget, whose popup the browser paints with the OS
 * colours — a white menu with black text over a dark app — at a height the OS decides rather than the
 * 28px settings row. It is not a styling near-miss that a class could fix, which is why this is a ban
 * and not a lint on its `className`.
 *
 * `<input>` and `<textarea>` are deliberately absent: the design ships no primitive for either, they take
 * the token classes correctly, and Settings → Advanced's typed reset confirmation is a plain `<input>`.
 */
const NATIVE_SELECT = /<\s*(?:select|option)\b/u;

function violations(
  file: string,
  test: (line: string) => boolean,
): readonly { line: number; text: string }[] {
  return codeLines(source(file))
    .map((text, index) => ({ line: index + 1, text: text.trim() }))
    .filter((entry) => test(entry.text));
}

describe("design tokens", () => {
  it("guards every surface in the tree", () => {
    // The one way a glob-driven guard fails silently: match nothing, pass everything.
    expect(SURFACES.length).toBeGreaterThanOrEqual(SURFACE_FLOOR);
  });

  it.each(SURFACES)("%s uses no raw colour literal", (file) => {
    const found = violations(file, (line) => COLOUR_LITERAL.test(line));
    expect(
      found.map((entry) => `${file}:${entry.line} ${entry.text}`),
      "colours come from the token layer — use bg-bg-2 / text-text-1 / border-border-2",
    ).toEqual([]);
  });

  it.each(SURFACES)("%s never paints white or black directly", (file) => {
    // 00-foundation: "Text on accent fills is #07130F (never white)." White on the accent green sits
    // near 1.9:1, so this is the rule that keeps the primary Button's label readable.
    const found = violations(file, (line) =>
      /\b(?:text|bg|border|fill|stroke)-(?:white|black)\b/u.test(line),
    );
    expect(
      found.map((entry) => `${file}:${entry.line} ${entry.text}`),
      "use text-text-0 on dark surfaces and text-on-accent on accent fills",
    ).toEqual([]);
  });

  it.each(SURFACES)("%s takes every type size from the design export", (file) => {
    const offScale: string[] = [];
    codeLines(source(file)).forEach((line, index) => {
      for (const match of line.matchAll(/\btext-\[([0-9.]+)px\]/gu)) {
        const size = match[1];
        if (size !== undefined && !EXPORT_TYPE_SIZES.has(size)) {
          offScale.push(`${file}:${index + 1} text-[${size}px]`);
        }
      }
      if (PRESET_TYPE_SIZE.test(line)) offScale.push(`${file}:${index + 1} ${line.trim()}`);
    });
    expect(
      offScale,
      "sizes are explicit px from new_disgn/html — never Tailwind's presets",
    ).toEqual([]);
  });

  it.each(SURFACES)("%s uses only the two declared font families", (file) => {
    const found = violations(file, (line) => OFF_TOKEN_FONT.test(line));
    expect(
      found.map((entry) => `${file}:${entry.line} ${entry.text}`),
      "font-ui (Inter) or font-mono (JetBrains Mono) — nothing else is loaded",
    ).toEqual([]);
  });

  it.each(SURFACES)("%s declares no local transition, radius or duration literal", (file) => {
    const found: string[] = [];
    codeLines(source(file)).forEach((line, index) => {
      // Inline style objects reaching past the token layer.
      if (/(?:transition|transitionDuration|borderRadius|fontFamily)\s*:/u.test(line)) {
        found.push(`${file}:${index + 1} ${line.trim()}`);
      }
      // An arbitrary duration that is not one of the three motion tokens. Vacuous today — nothing in
      // the tree writes one — and deliberately kept: the first hand-tuned 250ms is what it is for.
      for (const match of line.matchAll(/\bduration-\[([0-9]+)ms\]/gu)) {
        const ms = match[1];
        if (ms !== undefined && !DURATIONS.has(ms)) {
          found.push(`${file}:${index + 1} duration-[${ms}ms]`);
        }
      }
    });
    expect(found, "use duration-instant / duration-fast / duration-base").toEqual([]);
  });

  it.each(SURFACES)("%s picks with the Select primitive, not the native element", (file) => {
    const found = violations(file, (line) => NATIVE_SELECT.test(line));
    expect(
      found.map((entry) => `${file}:${entry.line} ${entry.text}`),
      "the browser paints <select> and its popup with the platform's colours — use @/components/ui Select",
    ).toEqual([]);
  });

  it("bans the element it means and leaves the primitive alone", () => {
    // A pattern that matches nothing passes every file above, which is the same silent failure the count
    // floor exists for. Asserted against the line this rule was written for — the first version of
    // Settings → Advanced drew all four of its pick-lists this way.
    expect(NATIVE_SELECT.test('<select className="h-[24px] rounded-control" value={v}>')).toBe(true);
    expect(NATIVE_SELECT.test("<option value={step}>{format(step)}</option>")).toBe(true);
    expect(NATIVE_SELECT.test("<Select label={title} value={String(value)} size=\"sm\" />")).toBe(
      false,
    );
  });

  it.each(SURFACES)("%s is a real surface", (file) => {
    // A guard over an empty or stub file passes every rule above. This is the per-file version of the
    // count floor: a placeholder cannot sit in the tree looking guarded.
    expect(source(file).length, `${file} is too short to be a real surface`).toBeGreaterThan(200);
  });
});
