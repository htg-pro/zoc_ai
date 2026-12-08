import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { History } from "lucide-react";

import { AsyncBoundary } from "../AsyncBoundary";
import { EmptyState } from "../EmptyState";
import { ErrorState, ResultLine, WarnStrip } from "../ErrorState";
import { SkeletonRows, SkeletonTile } from "../Skeleton";

/* The four states — 06-polish.md §6.1 (task 6.1's "snapshot test per state").
 *
 * Written as property assertions rather than `toMatchSnapshot()`, for the reason
 * `primitives.test.tsx` already gives: with `css: false` a DOM snapshot cannot see
 * a colour or a size, so it fails on a harmless class reorder and passes on every
 * regression that matters. What is asserted here is what can actually break —
 * `AsyncBoundary`'s precedence, the aria wiring that lets a shimmering region
 * announce once instead of once per bar, and the row counts a skeleton claims to
 * match.
 *
 * The shimmer's reduce-motion opt-out is checked against `theme.css` on disk. That
 * is the same technique `token-contrast.test.ts` uses and for the same reason: the
 * rule lives in CSS, jsdom holds no stylesheet here, and a render-driven assertion
 * would pass whether the rule existed or not.
 */

const ERROR = { cause: "Couldn't load recent runs.", detail: "ECONNREFUSED 127.0.0.1:3011" };

function boundary(props: Partial<React.ComponentProps<typeof AsyncBoundary>> = {}) {
  return render(
    <AsyncBoundary
      skeleton={<SkeletonRows count={3} />}
      emptyState={<EmptyState icon={History} title="No runs yet" hint="Start a session." />}
      {...props}
    >
      <span>the loaded table</span>
    </AsyncBoundary>,
  );
}

describe("AsyncBoundary precedence", () => {
  it("shows the children when nothing is loading, empty or failed", () => {
    boundary();
    expect(screen.getByText("the loaded table")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the skeleton instead of the children while loading", () => {
    const { container } = boundary({ loading: true });
    expect(screen.queryByText("the loaded table")).not.toBeInTheDocument();
    expect(container.querySelectorAll(".zoc-shimmer").length).toBeGreaterThan(0);
  });

  it("shows the empty state instead of the children when empty", () => {
    boundary({ empty: true });
    expect(screen.getByText("No runs yet")).toBeInTheDocument();
    expect(screen.queryByText("the loaded table")).not.toBeInTheDocument();
  });

  it("puts the error above the skeleton, so a failed refetch cannot shimmer for ever", () => {
    // The one defect that justifies the component existing at all: a query that is
    // both in flight and failed. Reverse this precedence and the region shows a
    // loading animation for a request that will never land.
    const { container } = boundary({ loading: true, error: ERROR });
    expect(screen.getByRole("alert")).toHaveTextContent(ERROR.cause);
    expect(container.querySelectorAll(".zoc-shimmer")).toHaveLength(0);
  });

  it("puts the error above the empty state, so a failure never reads as 'nothing here'", () => {
    // A failed list is length 0, so `empty` is true at the same time. Showing
    // "No runs yet" would tell the user their work is gone.
    boundary({ empty: true, error: ERROR });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("No runs yet")).not.toBeInTheDocument();
  });

  it("marks the region busy only while loading", () => {
    const { container, unmount } = boundary({ loading: true });
    expect(container.firstElementChild).toHaveAttribute("aria-busy", "true");
    unmount();

    // Absent rather than "false": a region that is permanently aria-busy="false"
    // is noise in the accessibility tree.
    expect(boundary().container.firstElementChild).not.toHaveAttribute("aria-busy");
  });

  it("renders the error card itself, so no surface hand-writes one", () => {
    const onRetry = vi.fn();
    boundary({ error: ERROR, onRetry });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("Skeleton", () => {
  it("hides every shimmer bar from the accessibility tree", () => {
    // The region carries aria-busy once. Without this a six-row skeleton is
    // eighteen unlabelled nodes for a screen reader to walk.
    const { container } = render(<SkeletonRows count={6} />);
    const bars = container.querySelectorAll(".zoc-shimmer");
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) expect(bar).toHaveAttribute("aria-hidden", "true");
  });

  it("renders the row count and height it was asked for", () => {
    // The claim a skeleton makes is "the layout will not move when data lands", so
    // the count and the height are the assertion, not decoration.
    const { container } = render(<SkeletonRows count={4} rowHeight={51} />);
    const rows = [...container.querySelectorAll("div")].filter((el) => el.style.height === "51px");
    expect(rows).toHaveLength(4);
  });

  it("drops the header row on request", () => {
    const withHeader = render(<SkeletonRows count={2} />).container.querySelectorAll(
      ".zoc-shimmer",
    );
    const without = render(<SkeletonRows count={2} header={false} />).container.querySelectorAll(
      ".zoc-shimmer",
    );
    expect(withHeader.length - without.length).toBe(1);
  });

  it("keeps the StatTile placeholder at the real 103px height", () => {
    const { container } = render(<SkeletonTile />);
    expect(container.firstElementChild?.className).toContain("h-[103px]");
  });
});

describe("EmptyState", () => {
  it("offers the action that resolves it", () => {
    const onClick = vi.fn();
    render(
      <EmptyState
        icon={History}
        title="No runs yet"
        hint="Start a session and the agent's work shows up here."
        action={{ label: "Start a session", onClick }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Start a session" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("always states what to do, not only what is missing", () => {
    // `hint` is a required prop, and this is why: "No files opened" on its own
    // tells a user nothing they did not already know from the blank panel.
    render(<EmptyState icon={History} title="No files opened" hint="Open a file from the tree." />);
    expect(screen.getByText("Open a file from the tree.")).toBeInTheDocument();
  });
});

describe("ErrorState", () => {
  it("announces itself and states a cause in the user's terms", () => {
    render(<ErrorState cause="Couldn't load recent runs." />);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load recent runs.");
  });

  it("keeps the underlying message collapsed but reachable", () => {
    // 6.1: mono block "collapsed by default". A <details> gives that plus keyboard
    // operation without an aria-expanded of ours to keep in sync.
    render(<ErrorState cause="Couldn't load recent runs." detail={ERROR.detail} />);
    const details = screen.getByText("Details").closest("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(screen.getByText(ERROR.detail)).toBeInTheDocument();
  });

  it("omits Retry when there is nothing to re-run", () => {
    render(<ErrorState cause="The runtime stopped responding." />);
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });
});

describe("ResultLine and WarnStrip", () => {
  it("announces a failure as an alert and a confirmation as a status", () => {
    const { unmount } = render(<ResultLine tone="del">Error surveying hardware</ResultLine>);
    expect(screen.getByRole("alert")).toHaveTextContent("Error surveying hardware");
    unmount();

    render(<ResultLine tone="add">Saved</ResultLine>);
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("holds the warn strip to the 34px the brief measures", () => {
    render(<WarnStrip message="No model is loaded." />);
    expect(screen.getByRole("status").className).toContain("h-[34px]");
  });

  it("offers the action that clears the degraded state", () => {
    const onClick = vi.fn();
    render(
      <WarnStrip
        message="No model is loaded."
        action={{ label: "Load qwen3-coder-30b", onClick }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Load qwen3-coder-30b" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("the shimmer honours reduce motion", () => {
  const THEME = readFileSync("src/styles/theme.css", "utf8");

  it("declares the sweep at the 1.2s the brief specifies", () => {
    expect(THEME).toMatch(/\.zoc-shimmer\b[\s\S]*?animation:\s*zoc-shimmer 1\.2s/u);
  });

  it("disables the gradient under both reduce-motion switches, not just its duration", () => {
    // Flattening animation-duration to 1ms is not enough: the sweep would still run
    // once and park the gradient mid-bar. Both opt-outs must remove the image so the
    // skeleton is a flat bg-3 block, which is what "disabled" means in 6.1.
    const optOuts = THEME.match(/\.zoc-shimmer\s*\{\s*background-image:\s*none/gu) ?? [];
    expect(optOuts).toHaveLength(2);
    expect(THEME).toMatch(/prefers-reduced-motion/u);
    expect(THEME).toMatch(/html\[data-reduce-motion="true"\] \.zoc-shimmer/u);
  });

  it("reads a theme file it can actually see", () => {
    // The floor: a wrong path makes all three assertions above claims about "".
    expect(THEME.length).toBeGreaterThan(2000);
  });
});
