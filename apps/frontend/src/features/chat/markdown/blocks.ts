/**
 * Top-level block splitting for the assistant's markdown — 02-main-screens.md §2.6.
 *
 * Feature: zoc-agent-chat-rebuild, task 15.2 (R8.1, R8.5).
 *
 * §2.6 asks for one thing that a markdown component cannot give you on its own:
 *
 * > Long answers must render incrementally: parse markdown per-block and memoize completed
 * > blocks so streaming only re-renders the tail block.
 *
 * `react-markdown` re-parses and re-renders the whole document on every prop change, so a
 * 40-block answer arriving a token at a time is 40 re-parses of 39 settled blocks. Splitting
 * first is what makes memoization possible: every block but the last has a source string that
 * will never change again, so `React.memo` on that string is a real cache and not a hope.
 *
 * ## What a "block" is here
 *
 * The CommonMark leaf blocks §2.6 draws, and nothing finer. Inline structure — emphasis, links,
 * inline code — is left to `react-markdown` inside each block, because that is the part where a
 * hand-rolled parser is wrong in ways nobody notices until a filename with an underscore turns
 * italic.
 *
 * Four kinds get their own treatment rather than being handed on as markdown:
 *
 * | Kind | Source form | Why it is not plain markdown |
 * |---|---|---|
 * | `code` | a fence | the head carries a **path** and a copy control; the body tints diff rows |
 * | `callout` | `> [!info] Title` + body | tinted card with a lucide glyph, no blockquote rule |
 * | `result` | `> [!pass] 42 passed…` | a 34px outcome strip, one line, no title |
 * | `bullets` / `ordered` | a list | the marker column is drawn, not `list-style` |
 *
 * The callout and result directives are the Obsidian/GitHub `> [!x]` spelling because that is
 * what §2.6 names ("from `> [!info]` style directives"), and because it degrades correctly: a
 * renderer that does not know the directive shows a blockquote whose first line reads `[!info]
 * Why the test suite never caught it`, which is still the content in the right order.
 *
 * **No gateway emitter produces these two yet.** The bus carries `summary`/`intent` text written
 * by the model, so a callout appears exactly when a model writes one. That is a renderer
 * capability rather than a claim about data, which is why it is not gated behind a producer the
 * way an inert control would be.
 *
 * ## The fence's info string
 *
 * ```` ```typescript apps/agent-runtime/src/stream.ts ````  →  language `typescript`, path
 * `apps/agent-runtime/src/stream.ts`. The first word is the language (CommonMark's own rule, and
 * the same split `fencedBlocks` in `repair.ts` makes); the remainder is the path §2.6 draws in
 * the block head. `fencedBlocks` discards that remainder deliberately — it exists to collect
 * copy payloads for a whole document — so this module keeps it and is the one splitter the
 * renderer uses.
 */

import { closesFence, FENCE_RE, type OpenFence } from "@/features/chat/markdown/repair";

/** Tones a callout or a result strip can carry. Closed set: each maps to a token and a glyph. */
export type BlockTone = "info" | "add" | "warn" | "del";

export type MarkdownBlock =
  | { kind: "code"; key: string; language: string; path: string; code: string; closed: boolean }
  | { kind: "callout"; key: string; tone: BlockTone; title: string; body: string }
  | { kind: "result"; key: string; tone: BlockTone; text: string }
  | {
      kind: "heading" | "paragraph" | "quote" | "bullets" | "ordered";
      key: string;
      source: string;
    };

/**
 * The directive spellings, and what each draws.
 *
 * `note`/`tip`/`success`/`warning`/`caution`/`danger` are here because they are what the
 * GitHub and Obsidian dialects actually emit, and a model that has read either will write them.
 * Mapping them onto this app's four tones costs one table and means the renderer never has to
 * decide what colour an unknown directive is: an unrecognised one is not a directive at all and
 * stays a blockquote.
 */
const DIRECTIVE: Readonly<Record<string, { tone: BlockTone; strip: boolean }>> = {
  info: { tone: "info", strip: false },
  note: { tone: "info", strip: false },
  tip: { tone: "add", strip: false },
  success: { tone: "add", strip: false },
  warning: { tone: "warn", strip: false },
  caution: { tone: "warn", strip: false },
  danger: { tone: "del", strip: false },
  error: { tone: "del", strip: false },
  // The result strip: one line, a tone, no title. §2.6's "42 passed, 0 failed, 1.8s".
  pass: { tone: "add", strip: true },
  fail: { tone: "del", strip: true },
};

const DIRECTIVE_RE = /^\[!([a-zA-Z]+)\]\s*(.*)$/;
const HEADING_RE = /^ {0,3}#{1,6}\s/;
const BULLET_RE = /^ {0,3}[-*+](\s|$)/;
const ORDERED_RE = /^ {0,3}\d{1,9}[.)](\s|$)/;
const QUOTE_RE = /^ {0,3}>/;
/** A `---` / `***` rule, which must not be read as a bullet item. */
const RULE_RE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

/** Strip one level of `>` marker from a blockquote line. */
function unquote(line: string): string {
  return line.replace(QUOTE_RE, "").replace(/^ /, "");
}

/** `Omit` over a union collapses to its shared keys; distributing it keeps each variant intact. */
type Unkeyed<T> = T extends unknown ? Omit<T, "key"> : never;

/**
 * Split `text` into the blocks §2.6 draws, in document order.
 *
 * `key` is `${kind}:${index}`, which is stable for as long as a block keeps its position — and a
 * block's position never changes once it is complete, because markdown arrives append-only. That
 * is what lets React keep the memoized element for every settled block while the tail one grows.
 *
 * Only the last block can be incomplete, so it is the only one a caller repairs.
 */
export function splitBlocks(text: string): MarkdownBlock[] {
  const rows = text.split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  const push = (block: Unkeyed<MarkdownBlock>): void => {
    blocks.push({ ...block, key: `${block.kind}:${String(blocks.length)}` });
  };

  while (index < rows.length) {
    const row = rows[index] ?? "";

    if (row.trim().length === 0) {
      index += 1;
      continue;
    }

    // ── Fenced code ──────────────────────────────────────────────────────────
    const fence = FENCE_RE.exec(row);
    if (fence !== null) {
      const open: OpenFence = { marker: fence[2] ?? "```", indent: fence[1] ?? "" };
      const info = (fence[3] ?? "").trim();
      const space = info.search(/\s/);
      const body: string[] = [];
      let closed = false;
      index += 1;
      while (index < rows.length) {
        const line = rows[index] ?? "";
        index += 1;
        if (closesFence(line, open)) {
          closed = true;
          break;
        }
        body.push(line);
      }
      push({
        kind: "code",
        language: space < 0 ? info : info.slice(0, space),
        path: space < 0 ? "" : info.slice(space + 1).trim(),
        code: body.join("\n"),
        closed,
      });
      continue;
    }

    // ── Blockquote, callout, result strip ─────────────────────────────────────
    if (QUOTE_RE.test(row)) {
      const quoted: string[] = [];
      while (index < rows.length) {
        const line = rows[index] ?? "";
        // A lazy continuation line (no `>`) still belongs to the quote; a blank line ends it.
        if (!QUOTE_RE.test(line) && (line.trim().length === 0 || quoted.length === 0)) break;
        if (!QUOTE_RE.test(line) && HEADING_RE.test(line)) break;
        quoted.push(unquote(line));
        index += 1;
      }
      const head = quoted[0] ?? "";
      const directive = DIRECTIVE_RE.exec(head.trim());
      const spec = directive === null ? undefined : DIRECTIVE[(directive[1] ?? "").toLowerCase()];
      if (spec === undefined) {
        push({ kind: "quote", source: quoted.map((line) => `> ${line}`).join("\n") });
        continue;
      }
      const first = (directive?.[2] ?? "").trim();
      const rest = quoted.slice(1).join("\n").trim();
      if (spec.strip) {
        // A result strip is one line. Anything after it would have nowhere to go in a 34px
        // row, so it is joined rather than dropped — content is never discarded here.
        push({ kind: "result", tone: spec.tone, text: [first, rest].filter(Boolean).join(" ") });
      } else {
        push({ kind: "callout", tone: spec.tone, title: first, body: rest });
      }
      continue;
    }

    // ── Lists ────────────────────────────────────────────────────────────────
    const bullet = !RULE_RE.test(row) && BULLET_RE.test(row);
    const ordered = ORDERED_RE.test(row);
    if (bullet || ordered) {
      const marker = bullet ? BULLET_RE : ORDERED_RE;
      const items: string[] = [];
      while (index < rows.length) {
        const line = rows[index] ?? "";
        // A list ends at a blank line followed by something that is not indented and not
        // another item — which is what keeps a loose list (blank lines between items, the form
        // that gives each item a description paragraph) in one block.
        if (line.trim().length === 0) {
          const next = rows[index + 1] ?? "";
          const continues = marker.test(next) || /^\s+\S/.test(next);
          if (!continues) break;
          items.push("");
          index += 1;
          continue;
        }
        if (!marker.test(line) && !/^\s+\S/.test(line) && items.length > 0) break;
        items.push(line);
        index += 1;
      }
      push({ kind: bullet ? "bullets" : "ordered", source: items.join("\n").trimEnd() });
      continue;
    }

    // ── Heading ──────────────────────────────────────────────────────────────
    if (HEADING_RE.test(row)) {
      push({ kind: "heading", source: row });
      index += 1;
      continue;
    }

    // ── Paragraph: everything up to a blank line or the start of another block ─
    const para: string[] = [];
    while (index < rows.length) {
      const line = rows[index] ?? "";
      if (line.trim().length === 0) break;
      if (para.length > 0 && (FENCE_RE.test(line) || HEADING_RE.test(line) || QUOTE_RE.test(line)))
        break;
      para.push(line);
      index += 1;
    }
    push({ kind: "paragraph", source: para.join("\n") });
  }

  return blocks;
}
