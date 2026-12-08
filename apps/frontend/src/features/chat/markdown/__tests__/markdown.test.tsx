/**
 * The assistant's markdown renderer.
 *
 * Feature: zoc-agent-chat-rebuild, task 15.2 (R8.1, R8.5).
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Options as MarkdownOptions } from "react-markdown";

import { Markdown } from "@/features/chat/markdown/Markdown";

/* The assistant's markdown — 02-main-screens.md §2.6 ("markdown has snapshot tests per block type").
 *
 * Written as structural assertions rather than `toMatchSnapshot()`, for the reason `states.test.tsx`
 * already gives: `css: false` in vitest.config.ts means a DOM snapshot can see no colour and no
 * size, so it fails on a harmless class reorder and passes on every regression that matters. What
 * is pinned per block type is what can actually break — the element a heading collapses to, the
 * marker mechanism a list uses, the tone a directive maps to, the payload the copy control carries.
 *
 * `react-markdown` is wrapped rather than replaced, so every case below renders the real parse. The
 * wrapper exists for one case: memoization has no visible form, and the only honest oracle for
 * "streaming only re-renders the tail block" is which sources were handed to the parser.
 */

/** Every source string `react-markdown` was handed, in order. */
const parses = vi.hoisted(() => [] as string[]);
const copyText = vi.hoisted(() => vi.fn(async () => true));

vi.mock("@/lib/clipboard", () => ({ copyText }));

vi.mock("react-markdown", async () => {
  const actual = await vi.importActual<typeof import("react-markdown")>("react-markdown");
  const react = await vi.importActual<typeof import("react")>("react");
  const Real = actual.default;
  return {
    ...actual,
    default: (props: Readonly<MarkdownOptions>) => {
      parses.push(String(props.children ?? ""));
      return react.createElement(Real, props);
    },
  };
});

/** Three backticks, as a constant: a fence inside a template literal needs escaping otherwise. */
const FENCE = "```";

/** A fenced block, given its info string and body rows. */
function fenced(info: string, ...rows: readonly string[]): string {
  return [`${FENCE}${info}`, ...rows, FENCE].join("\n");
}

beforeEach(() => {
  vi.clearAllMocks();
  parses.length = 0;
});

describe("one case per block type", () => {
  it("renders a paragraph's inline structure, and points its links off this app", () => {
    render(
      <Markdown text="A **clipped** tail is *slightly* wrong: see `MAX_TAIL` in [the notes](https://zoc.dev/tail)." />,
    );

    expect(screen.getByText("clipped").tagName).toBe("STRONG");
    expect(screen.getByText("slightly").tagName).toBe("EM");
    expect(screen.getByText("MAX_TAIL").tagName).toBe("CODE");

    const link = screen.getByRole("link", { name: "the notes" });
    expect(link).toHaveAttribute("href", "https://zoc.dev/tail");
    // A webview that navigated away from the transcript would take the run's UI with it.
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer noopener");
  });

  it("collapses a heading to h2 while keeping the level below it", () => {
    render(<Markdown text={"# The tail clipped\n\n### Why it clipped"} />);

    // §2.6 draws h1 and h2 identically, and an answer's h1 is not the page's title.
    expect(screen.getByText("The tail clipped").tagName).toBe("H2");
    expect(screen.getByText("Why it clipped").tagName).toBe("H3");
  });

  it("draws a bullet list's marker itself rather than leaving it to list-style", () => {
    const { container } = render(<Markdown text={"- Read the tail\n- Fix the clip"} />);

    const list = container.querySelector("ul");
    expect(list?.className).toContain("list-none");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("splits a loose item into its title and its description", () => {
    render(<Markdown text={"- Read the tail\n\n  It stops at 4000 bytes.\n"} />);

    const item = screen.getByRole("listitem");
    expect(item.firstElementChild).toHaveTextContent("Read the tail");
    expect(item.lastElementChild).toHaveTextContent("It stops at 4000 bytes.");
  });

  it("keeps an ordered list's own numbering", () => {
    const { container } = render(<Markdown text={"4. Ship it\n5. Then the checks"} />);

    const list = container.querySelector("ol");
    // `::marker` is the one mechanism that numbers a list starting at 4 correctly.
    expect(list?.className).toContain("list-decimal");
    expect(list).toHaveAttribute("start", "4");
  });

  it("leaves a directive nobody recognises as an ordinary blockquote", () => {
    const { container } = render(<Markdown text={"> [!mystery] Nobody knows\n> what this is"} />);

    const quote = container.querySelector("blockquote");
    // The documented degradation: the content stays, in order, with the spelling visible.
    expect(quote).toHaveTextContent("[!mystery] Nobody knows what this is");
  });

  it("draws a callout as a tinted card, with its body parsed as markdown", () => {
    const { container } = render(
      <Markdown text={"> [!warning] The tail is clipped\n> Raise `MAX_TAIL` first."} />,
    );

    expect(screen.getByText("The tail is clipped")).toBeInTheDocument();
    expect(screen.getByText("MAX_TAIL").tagName).toBe("CODE");
    // A callout is a card, not a quote: no blockquote rule down its left edge.
    expect(container.querySelector("blockquote")).toBeNull();
    expect(container.querySelector(".border-warn")).not.toBeNull();
  });

  it("maps every directive spelling onto its own tone", () => {
    for (const [directive, token] of [
      ["info", "border-info"],
      ["note", "border-info"],
      ["tip", "border-add"],
      ["caution", "border-warn"],
      ["danger", "border-del"],
    ]) {
      const { container } = render(<Markdown text={`> [!${directive}] Titled`} />);
      expect(container.querySelector(`.${token}`), directive).not.toBeNull();
    }
  });

  it("draws a result strip as one row with no title", () => {
    const { container } = render(<Markdown text="> [!pass] 42 passed, 0 failed, 1.8s" />);

    expect(screen.getByText("42 passed, 0 failed, 1.8s")).toBeInTheDocument();
    const strip = container.querySelector(".border-add");
    expect(strip?.className).toContain("h-[34px]");
  });

  it("heads a fenced block with its path and copies the source, not the rendering", async () => {
    const source = "const clip = 8000;";
    render(<Markdown text={fenced("typescript apps/agent-runtime/src/stream.ts", source)} />);

    expect(screen.getByText("apps/agent-runtime/src/stream.ts")).toBeInTheDocument();
    expect(screen.getByText("typescript")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy this block" }));
    expect(copyText).toHaveBeenCalledWith(source);
    // And the control that did it says so, which is the only feedback the copy has.
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("still draws a block whose fence named neither a language nor a file", () => {
    render(<Markdown text={fenced("", "plain text")} />);

    expect(screen.getByText("plain text")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy this block" })).toBeInTheDocument();
  });

  it("tints a diff row's sign, and leaves a file header alone", () => {
    const { container } = render(
      <Markdown
        text={fenced(
          "diff",
          "+++ b/src/tail.ts",
          "+const clip = 8000;",
          "-const clip = 4000;",
          " untouched",
        )}
      />,
    );

    // One add and one del: a `+++` header counted as an addition would make these two.
    expect(container.querySelectorAll(".bg-diff-add")).toHaveLength(1);
    expect(container.querySelectorAll(".bg-diff-del")).toHaveLength(1);
    expect(screen.getByText("+++ b/src/tail.ts").closest("div")?.className).toContain(
      "border-transparent",
    );

    // §2.6 puts the tone on the sign rather than the line — the difference from §2.3's tool card.
    const added = container.querySelector(".bg-diff-add");
    expect(added).toHaveTextContent("+const clip = 8000;");
    expect(added?.querySelector(".text-add")).toHaveTextContent("+");
  });
});

describe("a tail that is still arriving", () => {
  it("renders a fence that has not closed yet as a block", () => {
    const { container } = render(<Markdown streaming text={`${FENCE}bash apps/x\npnpm test`} />);

    expect(screen.getByText("pnpm test")).toBeInTheDocument();
    expect(screen.getByText("apps/x")).toBeInTheDocument();
    expect(container.textContent).not.toContain(FENCE);
  });

  it("closes a delimiter the tail block has not finished", () => {
    render(<Markdown streaming text="The clip is **eight thou" />);

    // Not two literal asterisks that reflow into bold a delta later.
    expect(screen.getByText("eight thou").tagName).toBe("STRONG");
  });

  it("re-parses only the tail block when a token lands", () => {
    const settled = "The tail clipped at 4000 bytes.";
    const { rerender } = render(<Markdown streaming text={`${settled}\n\nRaising it to eight`} />);
    expect(parses).toContain(settled);

    parses.length = 0;
    rerender(<Markdown streaming text={`${settled}\n\nRaising it to eight thousand`} />);

    // The whole of §2.6's memoization claim, in its only observable form.
    expect(parses).toHaveLength(1);
    expect(parses[0]).toContain("Raising it to eight thousand");
  });
});

describe("the trust boundary", () => {
  it("keeps raw HTML in an answer out of the DOM", () => {
    const { container } = render(
      <Markdown text={'An <img src=x onerror="alert(1)"> the model wrote.'} />,
    );

    // No `rehype-raw`, so the tag never becomes markup and there is nothing to sanitise after
    // the fact: it is escaped text, handler and all, which is why the whole line reads back.
    expect(container.querySelector("img")).toBeNull();
    expect(
      screen.getByText('An <img src=x onerror="alert(1)"> the model wrote.'),
    ).toBeInTheDocument();
  });

  it("refuses a scheme the allowlist has not heard of, and links one it has", () => {
    const { container } = render(
      <Markdown text={"[run it](javascript:alert(1)) or read [the docs](https://zoc.dev)."} />,
    );

    // The positive half is what makes the negative half a refusal rather than a broken renderer.
    expect(screen.getByRole("link", { name: "the docs" })).toHaveAttribute(
      "href",
      "https://zoc.dev",
    );
    expect(screen.getByText("run it")).toBeInTheDocument();
    expect(container.innerHTML).not.toContain("javascript:");
  });
});
