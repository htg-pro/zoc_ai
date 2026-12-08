/**
 * The assistant's markdown — 02-main-screens.md §2.6.
 *
 * Feature: zoc-agent-chat-rebuild, task 15.2 (R8.1, R8.5).
 *
 * §2.6 names this file `src/chat/Markdown.tsx`. It lives here instead, next to the fence logic in
 * `repair.ts` and the splitter in `blocks.ts` that it consumes; `src/chat/` does not exist in this
 * codebase and creating it would put the renderer two directories away from the three modules it is
 * built out of.
 *
 * ## What parses what
 *
 * `blocks.ts` splits the answer into top-level blocks. **This file renders each block's inline
 * markdown with `react-markdown`** — already a dependency of this app (package.json:62) and, until
 * now, unused. Inline structure is where a hand-rolled parser is quietly wrong: emphasis is a
 * delimiter-run rule, not a token match, and a path like `stream_parser_v2.ts` turns italic under a
 * naive one. So the split is ours (the design draws marker columns, block heads and tinted cards
 * that no `components` map can express) and the inline parse is not.
 *
 * ## Why the split exists at all
 *
 * > Long answers must render incrementally: parse markdown per-block and memoize completed blocks
 * > so streaming only re-renders the tail block.
 *
 * A single `react-markdown` over the whole answer re-parses every settled block on every token.
 * Split first and each block's source is a string that never changes again once the block is
 * complete, which makes `memo` a real cache. The comparator is a shallow compare of the block's own
 * fields rather than identity, because `splitBlocks` returns fresh objects on every render — memo
 * on identity would never hit. `markdown.test.tsx` asserts the settled block's DOM node survives a
 * token landing in the tail, which is the only observable form of that claim.
 *
 * ## Trust boundary
 *
 * This renders text a model wrote, and a model reads repository files — so this is attacker-adjacent
 * output, not our own copy. Two things hold the line: **no `rehype-raw`**, so an `<img onerror=…>`
 * in the answer is inert text rather than markup, and `urlTransform` runs every href through
 * `isSafeUrl`, which is why a `javascript:` link cannot be clicked. Both are the default-deny
 * direction: a scheme the allowlist has not heard of renders as unlinked text.
 *
 * ## Not consumed here
 *
 * `./highlight.ts`. §2.6's code block asks for a diff tint and a copy control, never syntax colour,
 * and the highlighter pulls Monaco's tokenizer in to answer a question nobody asked.
 * ponytail: wire `highlightBlock` into `CodeBlock`'s body if syntax colour is ever specified; it is
 * already written, tested, and idle-scheduled.
 *
 * `remark-gfm` is not installed in this app, so a table or a `~~strike~~` renders as its literal
 * source. Nothing in §2.6 draws either.
 */

import { Check, CircleCheck, CircleX, Copy, FileCode, Info, TriangleAlert } from "lucide-react";
import { Children, isValidElement, memo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";

import { IconButton } from "@/components/ui/IconButton";
import { splitBlocks, type BlockTone, type MarkdownBlock } from "@/features/chat/markdown/blocks";
import { repairStreamingMarkdown } from "@/features/chat/markdown/repair";
import { isSafeUrl } from "@/features/chat/markdown/sanitize";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

/** A tone's border, fill and glyph — the four §2.6 names, mapped to tokens rather than hexes. */
const TONE: Record<BlockTone, { border: string; fill: string; text: string; icon: typeof Info }> = {
  info: { border: "border-info", fill: "bg-info-soft", text: "text-info", icon: Info },
  add: { border: "border-add", fill: "bg-add-soft", text: "text-add", icon: CircleCheck },
  warn: { border: "border-warn", fill: "bg-warn-soft", text: "text-warn", icon: TriangleAlert },
  del: { border: "border-del", fill: "bg-del-soft", text: "text-del", icon: CircleX },
};

/**
 * The identity component `p` maps to.
 *
 * Two jobs. It keeps a paragraph's type styling on the block wrapper, where one declaration covers
 * the whole block instead of one per parsed paragraph. And it is the marker a list item looks for to
 * find its title: a loose item is `<p>title</p><p>description</p>`, and `type === Line` is how the
 * item tells those two apart without a second parser.
 */
function Line({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

/** A heading the model wrote. §2.6 draws h2 and h3 identically, and keeps the level for the AT. */
const HEADING = "font-ui text-[13.5px] font-semibold leading-[1.4] text-text-0";

/**
 * The shared inline map.
 *
 * The list rules are on the *list* rather than on the item, because a marker is a property of the
 * list it belongs to: `ul` draws §2.6's 4px accent dot with a `::before` in a 13px column, `ol`
 * hands the job to `::marker`, which is the one mechanism that numbers items correctly — including
 * a list that starts at 4. That leaves `li` free to be purely structural, so one component serves
 * both kinds.
 */
const COMPONENTS: Components = {
  p: Line,
  h1: ({ children }) => <h2 className={HEADING}>{children}</h2>,
  h2: ({ children }) => <h2 className={HEADING}>{children}</h2>,
  h3: ({ children }) => <h3 className={HEADING}>{children}</h3>,
  h4: ({ children }) => <h4 className={HEADING}>{children}</h4>,
  h5: ({ children }) => <h5 className={HEADING}>{children}</h5>,
  h6: ({ children }) => <h6 className={HEADING}>{children}</h6>,
  strong: ({ children }) => <strong className="font-semibold text-text-0">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  a: ({ children, href }) => (
    // `target`/`rel` because a link in an answer points off this app, and a webview that navigated
    // away from the transcript would take the run's UI with it.
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
    >
      {children}
    </a>
  ),
  code: ({ children, className }) => (
    // A fenced block at top level never reaches here — `splitBlocks` took it. What is left is an
    // inline span, or a fence nested in a list item or a quote, which keeps the mono face and the
    // chip fill so it still reads as code.
    <code
      className={cn(
        "rounded-[4px] bg-bg-3 p-[2px_4px] font-mono text-[11.5px] text-text-1",
        className?.includes("language-") === true && "block whitespace-pre-wrap",
      )}
    >
      {children}
    </code>
  ),
  pre: ({ children }) => (
    <pre className="my-[6px] overflow-hidden rounded-[8px] border border-border bg-bg-0 p-[6px_10px]">
      {children}
    </pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-border-2 pl-[11px] font-ui text-[12.5px] leading-[1.55] text-text-2">
      {children}
    </blockquote>
  ),
  ul: ({ children }) => (
    <ul className="w-full list-none pl-0 [&>li+li]:mt-[6px] [&>li]:relative [&>li]:pl-[22px] [&>li]:before:absolute [&>li]:before:left-[4.5px] [&>li]:before:top-[7.5px] [&>li]:before:size-[4px] [&>li]:before:rounded-full [&>li]:before:bg-accent [&>li]:before:content-['']">
      {children}
    </ul>
  ),
  ol: ({ children, start }) => (
    <ol
      start={start}
      className="w-full list-decimal pl-[22px] [&>li+li]:mt-[6px] [&>li::marker]:font-mono [&>li::marker]:text-[11.5px] [&>li::marker]:text-text-3"
    >
      {children}
    </ol>
  ),
  li: ({ children }) => {
    const paragraphs = Children.toArray(children).filter(
      (child) => isValidElement(child) && child.type === Line,
    );
    // A tight item (`- text`) has no paragraph wrapper at all, so its children *are* the title.
    if (paragraphs.length < 2) {
      return (
        <li className="font-ui text-[12.5px] font-medium leading-[1.5] text-text-1">{children}</li>
      );
    }
    return (
      <li>
        <span className="block font-ui text-[12.5px] font-medium leading-[1.5] text-text-1">
          {paragraphs[0]}
        </span>
        <span className="mt-[2px] block font-ui text-[11.5px] leading-[1.5] text-text-3">
          {paragraphs.slice(1)}
        </span>
      </li>
    );
  },
};

/** Every href the answer contains, filtered through the allowlist. `""` renders as unlinked text. */
function safeUrl(url: string): string {
  return isSafeUrl(url) ? url : "";
}

/** One block's inline markdown. */
function Inline({ source }: { source: string }) {
  return (
    <ReactMarkdown components={COMPONENTS} urlTransform={safeUrl}>
      {source}
    </ReactMarkdown>
  );
}

/**
 * A fenced block: a head naming the file, and a body that tints diff rows.
 *
 * The tint is decided per row from its first character, which is the unified-diff format itself and
 * needs no parser. A `+++`/`---` file header is left untinted because it is not a change. §2.6 puts
 * the tone on the *sign* rather than on the whole row — the difference from §2.3's tool-card diff,
 * where the whole line is tinted, is deliberate in both designs: a tool card is read as a change,
 * and an answer's code block is read as code that happens to contain one.
 */
function CodeBlock({ block }: { block: Extract<MarkdownBlock, { kind: "code" }> }) {
  const [copied, setCopied] = useState(false);
  const rows = block.code.replace(/\n$/, "").split("\n");
  return (
    <div className="w-full overflow-hidden rounded-[8px] border border-border bg-bg-0">
      <div className="flex h-[26px] w-full items-center gap-[7px] bg-bg-2 p-[0_8px_0_10px]">
        {block.path === "" ? null : (
          <>
            <FileCode size={12} strokeWidth={1.9} className="shrink-0 text-text-3" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-text-2">
              {block.path}
            </span>
          </>
        )}
        <span
          className={cn(
            "shrink-0 font-mono text-[10px] text-text-3",
            block.path === "" && "flex-1",
          )}
        >
          {block.language}
        </span>
        <IconButton
          icon={copied ? Check : Copy}
          label={copied ? "Copied" : "Copy this block"}
          size={20}
          iconSize={11}
          tone={copied ? "accent" : "default"}
          onClick={() => {
            void copyText(block.code).then(setCopied);
          }}
        />
      </div>
      <div className="w-full p-[6px_0]">
        {rows.map((row, i) => {
          const add = row.startsWith("+") && !row.startsWith("+++");
          const del = row.startsWith("-") && !row.startsWith("---");
          return (
            <div
              // Index: a diff repeats lines and carries no id, and the list is replaced whole.
              key={i}
              className={cn(
                "flex w-full items-start p-[1px_12px]",
                add && "border-l-2 border-add bg-diff-add",
                del && "border-l-2 border-del bg-diff-del",
                !add && !del && "border-l-2 border-transparent",
              )}
            >
              <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-[11px] leading-[17px] text-text-2">
                {add || del ? (
                  <span className={add ? "text-add" : "text-del"}>{row.slice(0, 1)}</span>
                ) : null}
                {add || del ? row.slice(1) : row === "" ? " " : row}
              </code>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A `> [!info] Title` directive. Full content width, no blockquote rule. */
function Callout({ block }: { block: Extract<MarkdownBlock, { kind: "callout" }> }) {
  const tone = TONE[block.tone];
  const Icon = tone.icon;
  return (
    <div
      className={cn(
        "flex w-full gap-[9px] rounded-[8px] border p-[9px_11px]",
        tone.border,
        tone.fill,
      )}
    >
      <span className="flex h-[19px] w-[14px] shrink-0 items-center justify-center">
        <Icon size={14} strokeWidth={1.9} className={tone.text} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        {block.title === "" ? null : (
          <div className="font-ui text-[12px] font-semibold leading-[19px] text-text-0">
            {block.title}
          </div>
        )}
        {block.body === "" ? null : (
          <div className="font-ui text-[11.5px] leading-[1.5] text-text-2">
            <Inline source={block.body} />
          </div>
        )}
      </div>
    </div>
  );
}

/** A `> [!pass] 42 passed, 0 failed, 1.8s` outcome strip. */
function ResultStrip({ block }: { block: Extract<MarkdownBlock, { kind: "result" }> }) {
  const tone = TONE[block.tone];
  const Icon = tone.icon;
  return (
    <div
      className={cn(
        "flex h-[34px] w-full items-center gap-[9px] rounded-[6px] border-l-2 p-[0_12px]",
        tone.border,
        tone.fill,
      )}
    >
      <Icon size={13} strokeWidth={1.9} className={cn("shrink-0", tone.text)} aria-hidden />
      <span className="min-w-0 flex-1 truncate font-ui text-[11.5px] text-text-1">
        {block.text}
      </span>
    </div>
  );
}

/** One block, dispatched on its kind. */
function BlockBody({ block }: { block: MarkdownBlock }) {
  switch (block.kind) {
    case "code":
      return <CodeBlock block={block} />;
    case "callout":
      return <Callout block={block} />;
    case "result":
      return <ResultStrip block={block} />;
    case "heading":
      return <Inline source={block.source} />;
    case "paragraph":
      return (
        <div className="w-full font-ui text-[12.5px] leading-[1.55] text-text-1">
          <Inline source={block.source} />
        </div>
      );
    case "quote":
    case "bullets":
    case "ordered":
      return (
        <div className="w-full">
          <Inline source={block.source} />
        </div>
      );
  }
}

/** Every field of every block variant is a primitive, so one shallow pass is a full compare. */
function sameBlock(a: { block: MarkdownBlock }, b: { block: MarkdownBlock }): boolean {
  const left = a.block as Record<string, unknown>;
  const right = b.block as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((k) => left[k] === right[k]);
}

const MemoBlock = memo(BlockBody, sameBlock);

export interface MarkdownProps {
  text: string;
  /** While true the tail block's open delimiters are closed, so a half-arrived `**` is not literal. */
  streaming?: boolean;
  className?: string;
}

/**
 * Render an answer.
 *
 * Only the tail block is repaired, and only while streaming: `repairStreamingMarkdown` is
 * append-only and idempotent, so running it on the one block that can be truncated is both
 * sufficient and the only place it can change anything. An unclosed *fence* needs no repair at all
 * — `splitBlocks` already returns it as a code block with `closed: false`.
 */
export function Markdown({ text, streaming = false, className }: MarkdownProps) {
  const blocks = splitBlocks(text);
  return (
    <div className={cn("flex w-full flex-col gap-[10px]", className)}>
      {blocks.map((block, i) => {
        const tail = streaming && i === blocks.length - 1;
        const repaired =
          tail && "source" in block
            ? { ...block, source: repairStreamingMarkdown(block.source) }
            : block;
        return <MemoBlock key={block.key} block={repaired} />;
      })}
    </div>
  );
}
