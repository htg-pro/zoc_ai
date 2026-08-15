/**
 * Markdown block typography is declared — zoc-agent-chat-rebuild R8.5, R17.5.
 *
 * Feature: zoc-agent-chat-rebuild, task 27.1 (R8.5, R17.5).
 *
 * `MarkdownBody` renders bare `h1`/`ul`/`table`/`blockquote`, and `@tailwind base`
 * (Preflight) resets every one of them to look like body text: headings to
 * `font-size: inherit; margin: 0`, lists to `list-style: none` with no indent, tables to
 * unstyled cells. The parse was always correct; the answer still read as flat prose,
 * which is what "the chat renders plain demo text" actually was.
 *
 * **Why this reads the stylesheet instead of rendering.** `vitest.config.ts` sets
 * `css: false`, so jsdom loads no stylesheet at all: a `getComputedStyle(h1).fontSize`
 * assertion would compare `""` against `""` and pass whether or not the rules exist —
 * the exact vacuous oracle `tokens.property.test.ts` documents for custom properties.
 * Parsing the file is the lesser evil, and it is what fails when the block is deleted.
 *
 * These assertions are deliberately about *presence and relation*, not exact values.
 * Pinning `1.4em` here would make every future typographic tweak a two-file edit for no
 * added safety; what must not silently regress is that a heading is bigger than body
 * text, a list has markers, and the caret rule still outranks the block.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const GLOBALS_CSS = readFileSync(resolve(process.cwd(), "src/styles/globals.css"), "utf8");

/** The `.zoc-markdown` typography block, which is everything from its first rule to EOF. */
const TYPOGRAPHY_BLOCK = GLOBALS_CSS.slice(GLOBALS_CSS.indexOf(".zoc-markdown > :first-child"));

/**
 * Every declaration that applies to `selector`, concatenated.
 *
 * A selector appears in more than one rule (`h1` has its own `font-size` and shares margins
 * with the other headings), and it appears as one entry in a comma-separated list. Matching
 * the *first* rule that merely contains the text finds the grouped rule and misses the
 * specific one — which is how an earlier version of this test reported that `h1` declared no
 * font-size while the stylesheet plainly did.
 */
function ruleFor(selector: string): string {
  let declarations = "";
  for (const [, selectorList, body] of GLOBALS_CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const applies = selectorList.split(",").some((entry) => entry.trim() === selector);
    if (applies) declarations += body;
  }
  return declarations;
}

describe("markdown block typography", () => {
  it("gives headings their own size ramp, descending to the body size", () => {
    const sizes = ["h1", "h2", "h3"].map((tag) => {
      const declarations = ruleFor(`.zoc-markdown ${tag}`);
      const size = /font-size:\s*([\d.]+)em/.exec(declarations)?.[1];
      expect(size, `.zoc-markdown ${tag} declares no em font-size`).toBeDefined();
      return Number(size);
    });

    // Strictly descending, and every heading larger than the surrounding 1em body.
    expect(sizes[0]).toBeGreaterThan(sizes[1]);
    expect(sizes[1]).toBeGreaterThan(sizes[2]);
    expect(sizes[2]).toBeGreaterThan(1);
  });

  it("restores the list markers and indentation Preflight strips", () => {
    expect(ruleFor(".zoc-markdown ul")).toMatch(/list-style:\s*disc/);
    expect(ruleFor(".zoc-markdown ol")).toMatch(/list-style:\s*decimal/);
    // Without the inline-start padding the markers render outside the column and clip.
    expect(ruleFor(".zoc-markdown ul")).toMatch(/padding-inline-start/);
  });

  it("draws table cell borders, so a table reads as a grid rather than as lines of text", () => {
    expect(ruleFor(".zoc-markdown table")).toMatch(/border-collapse:\s*collapse/);
    expect(ruleFor(".zoc-markdown th")).toMatch(/border:/);
  });

  it("marks a blockquote with the agent rule", () => {
    expect(ruleFor(".zoc-markdown blockquote")).toMatch(/border-inline-start:.*--zoc-agent/);
  });

  it("styles block structure only in terms of declared tokens", () => {
    const declared = new Set(
      [...GLOBALS_CSS.matchAll(/(--zoc-[a-z0-9-]+)\s*:\s*[^;]+;/gi)].map((match) => match[1]),
    );

    for (const [, token] of TYPOGRAPHY_BLOCK.matchAll(/var\((--zoc-[a-z0-9-]+)\)/gi)) {
      expect(declared.has(token), `${token} is used here but never declared`).toBe(true);
    }
  });

  it("never sets `display` on a .zoc-markdown descendant, so the caret keeps riding the last line", () => {
    // The caret rule inlines a trailing paragraph at higher specificity, but an equal-or-higher
    // `display` added below would win on source order and drop the caret to its own line.
    for (const [, selectorList, body] of TYPOGRAPHY_BLOCK.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (!selectorList.includes(".zoc-markdown")) continue;
      expect(body, `${selectorList.trim()} sets display`).not.toMatch(/display:/);
    }
  });
});
