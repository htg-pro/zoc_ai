import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Review Diff's surface — 02-main-screens.md §2.4.
 *
 * The actions are mocked: what a decision *does* is real code checked in review-actions.test.ts,
 * and what is left for this file is whether the drawn control is wired to it at all. Nothing
 * asserts geometry or contrast — `css: false` in vitest.config.ts leaves every computed style
 * empty, so such an assertion would pass against any stylesheet.
 *
 * The cases that carry weight here:
 *   - the decision pair, which the export does not draw and the run cannot finish without;
 *   - the inert hunk actions, which must stay inert and say why — a "Keep hunk" that silently did
 *     nothing would look finished and be a lie;
 *   - the drift badge, which is the only thing on this screen that warns about losing work;
 *   - Radix's focus trap and Esc, which is the §2.4 acceptance criterion.
 */

import type { AgentEvents } from "@zoc-studio/shared-types";

const actions = {
  closeDiff: vi.fn(),
  keepAllFiles: vi.fn(),
  keepFile: vi.fn(),
  moveSelection: vi.fn(),
  nextFile: vi.fn(),
  openDiff: vi.fn(),
  revertFile: vi.fn(),
  selectRow: vi.fn(),
  setView: vi.fn(),
  submitReview: vi.fn<(intent: string) => Promise<boolean>>(),
  toggleMaximized: vi.fn(),
};

vi.mock("@/screens/review-actions", () => actions);

const { ReviewDiff } = await import("@/screens/ReviewDiff");
const { patchReview, resetReview } = await import("@/screens/review-store");
const { MISSING } = await import("@/screens/overview-loader");

const DIFF = ["@@ -12,3 +12,4 @@", " keep();", "-was();", "+is();", "+added();"].join("\n");

function file(over: Partial<AgentEvents.ReviewFile> = {}): AgentEvents.ReviewFile {
  return { path: "packages/core/src/stream.ts", diff: DIFF, adds: 2, dels: 1, ...over };
}

const FILES = [file(), file({ path: "packages/agent/src/router.ts", adds: 16, dels: 5 })];

/** Seed the store the way `loadReview` would, then render. */
function show(over: Parameters<typeof patchReview>[0] = {}): void {
  act(() => {
    patchReview({ files: FILES, runId: "4e7c1a02-9f3b-4c1e", model: "qwen3-coder-30b", ...over });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  actions.submitReview.mockResolvedValue(true);
});

afterEach(() => {
  act(resetReview);
});

describe("queue header", () => {
  it("names the run from the gateway's uuid and totals the frame", () => {
    show();
    render(<ReviewDiff />);
    expect(screen.getByText("Review queue")).toBeTruthy();
    expect(screen.getByText("2 files · 18 additions · 6 deletions")).toBeTruthy();
    expect(screen.getByText("run 4e7c1a02 · qwen3-coder-30b")).toBeTruthy();
  });

  it("says MISSING rather than inventing a run number before a frame arrives", () => {
    render(<ReviewDiff />);
    expect(screen.getByText(`${MISSING} · ${MISSING}`)).toBeTruthy();
    expect(screen.getByText(/No run is waiting for a review/)).toBeTruthy();
  });

  it("shows the run's own gate results, with skipped as MISSING and not as a pass", () => {
    show({
      validation: {
        typecheck: { status: "pass" },
        build: { status: "skipped" },
        tests: { status: "fail", output: "1 failing" },
      },
    });
    render(<ReviewDiff />);
    const strip = screen.getByText("typecheck").parentElement?.parentElement;
    expect(within(strip as HTMLElement).getByText("pass")).toBeTruthy();
    expect(within(strip as HTMLElement).getByText("fail")).toBeTruthy();
    expect(within(strip as HTMLElement).getByText(MISSING)).toBeTruthy();
  });
});

describe("the decision", () => {
  it("keeps Apply out of reach until something is kept, and says why", () => {
    show();
    render(<ReviewDiff />);
    const apply = screen.getByRole("button", { name: "Apply 0" });
    expect(apply.hasAttribute("disabled")).toBe(true);
    expect(apply.getAttribute("title")).toContain("Keep at least one file");
  });

  it("counts the kept files and posts them", () => {
    show({ verdicts: { "packages/core/src/stream.ts": "kept" } });
    render(<ReviewDiff />);
    fireEvent.click(screen.getByRole("button", { name: "Apply 1" }));
    expect(actions.submitReview).toHaveBeenCalledWith("apply");
  });

  it("wires Discard all, which is the only way to finish a run keeping nothing", () => {
    show();
    render(<ReviewDiff />);
    fireEvent.click(screen.getByRole("button", { name: "Discard all" }));
    expect(actions.submitReview).toHaveBeenCalledWith("discard");
  });

  it("routes on a settled decision, because the run reports the result in the transcript", async () => {
    show({ verdicts: { "packages/core/src/stream.ts": "kept" } });
    const onSettled = vi.fn();
    render(<ReviewDiff onSettled={onSettled} />);
    fireEvent.click(screen.getByRole("button", { name: "Apply 1" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("does not route when the post failed — the review is still answerable", async () => {
    actions.submitReview.mockResolvedValue(false);
    show();
    const onSettled = vi.fn();
    render(<ReviewDiff onSettled={onSettled} />);
    fireEvent.click(screen.getByRole("button", { name: "Discard all" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("retires both buttons once answered and says what happened", () => {
    show({ settled: "discard" });
    render(<ReviewDiff />);
    expect(screen.getByRole("button", { name: "Discard all" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Apply 0" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Discarded\. Your workspace was left unchanged\./)).toBeTruthy();
  });

  it("reports a failure as an alert", () => {
    show({ error: "Can't reach the agent service, so nothing was sent." });
    render(<ReviewDiff />);
    expect(screen.getByRole("alert").textContent).toContain("Can't reach the agent service");
  });
});

describe("the queue list", () => {
  it("is a listbox whose rows carry their path and delta", () => {
    show();
    render(<ReviewDiff />);
    const rows = screen.getAllByRole("option");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[1]?.getAttribute("aria-selected")).toBe("false");
    expect(within(rows[0] as HTMLElement).getByText("stream.ts")).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText("packages/core/src")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("+16")).toBeTruthy();
  });

  it("labels a reverted row as decided, not as pending", () => {
    show({ verdicts: { "packages/core/src/stream.ts": "reverted" } });
    render(<ReviewDiff />);
    expect(
      within(screen.getAllByRole("option")[0] as HTMLElement).getByText("reverted"),
    ).toBeTruthy();
  });

  it("moves with j/k and arrows, opens with Enter, decides with a/x", () => {
    show();
    render(<ReviewDiff />);
    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "j" });
    expect(actions.moveSelection).toHaveBeenCalledWith(1);
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(actions.moveSelection).toHaveBeenCalledWith(-1);
    fireEvent.keyDown(list, { key: "Enter" });
    expect(actions.openDiff).toHaveBeenCalled();
    fireEvent.keyDown(list, { key: "a" });
    expect(actions.keepFile).toHaveBeenCalledWith("packages/core/src/stream.ts");
    fireEvent.keyDown(list, { key: "x" });
    expect(actions.revertFile).toHaveBeenCalledWith("packages/core/src/stream.ts");
  });

  it("leaves keys it does not own to the dock below", () => {
    show();
    render(<ReviewDiff />);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "q" });
    expect(actions.moveSelection).not.toHaveBeenCalled();
    expect(actions.keepFile).not.toHaveBeenCalled();
  });

  it("selects on click and opens on double click", () => {
    show();
    render(<ReviewDiff />);
    const row = screen.getAllByRole("option")[1] as HTMLElement;
    // A real double click fires `click` first; `fireEvent` does not, so both are sent.
    fireEvent.click(row);
    expect(actions.selectRow).toHaveBeenCalledWith(1);
    fireEvent.doubleClick(row);
    expect(actions.openDiff).toHaveBeenCalledWith(1);
  });
});

/**
 * Render the screen with the popup open, and wait for the chunk it now lives in.
 *
 * §6.4 asks for the Code/Diff popup to be code-split, and `ReviewDiff` imports it with `lazy()` — so the
 * dialog arrives one microtask after the render instead of inside it. `findByRole` is that microtask, and
 * it is the only difference the split makes to any assertion below.
 */
async function openPopup(over: Parameters<typeof show>[0] = {}): Promise<HTMLElement> {
  show({ open: true, ...over });
  render(<ReviewDiff />);
  return screen.findByRole("dialog");
}

describe("the diff popup", () => {
  it("renders the file, its hunk count and the diff body", async () => {
    const dialog = await openPopup();
    expect(within(dialog).getByText("stream.ts")).toBeTruthy();
    expect(within(dialog).getByText("packages/core/src · 1 hunk")).toBeTruthy();
    expect(within(dialog).getByText("@@ -12,3 +12,4 @@")).toBeTruthy();
    expect(within(dialog).getByText("was();")).toBeTruthy();
    expect(within(dialog).getByText("added();")).toBeTruthy();
  });

  it("badges the delta, not a claim about the user's index", async () => {
    const dialog = await openPopup();
    expect(within(dialog).getByText("+2 −1")).toBeTruthy();
    expect(screen.queryByText("unstaged")).toBeNull();
  });

  it("gives drift the badge slot and says what keeping the file costs", async () => {
    const dialog = await openPopup({ drifted: ["packages/core/src/stream.ts"] });
    const badge = within(dialog).getByText("changed on disk");
    expect(badge.getAttribute("title")).toContain("changed in your workspace");
  });

  it("wires Keep file and Revert to the per-file verdict", async () => {
    await openPopup();
    fireEvent.click(screen.getByRole("button", { name: "Keep file" }));
    expect(actions.keepFile).toHaveBeenCalledWith("packages/core/src/stream.ts");
    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    expect(actions.revertFile).toHaveBeenCalledWith("packages/core/src/stream.ts");
  });

  it("offers no per-hunk action, because the protocol has no field for half a file", async () => {
    await openPopup();

    /* These were drawn disabled with the reason in a `title`. A control that can never work reads as a
       broken feature rather than an absent one, so the band carries the range and nothing else; the
       reason lives in `review-store.ts`'s header, where the decision shape is documented. Making them
       real is a protocol change — a decision field for partial acceptance, and a filtered apply inside
       the transaction that currently guarantees all-or-nothing. */
    expect(screen.queryByRole("button", { name: "Keep hunk" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revert hunk" })).toBeNull();
    // The file-level pair is what the protocol does carry, and it still works.
    expect(screen.getByRole("button", { name: "Keep file" })).toBeInTheDocument();
  });

  it("switches the layout without a second scroller to desync", async () => {
    show({ open: true });
    const { rerender } = render(<ReviewDiff />);
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("radio", { name: "Split" }));
    expect(actions.setView).toHaveBeenCalledWith("split");
    act(() => {
      patchReview({ view: "split" });
    });
    rerender(<ReviewDiff />);
    expect(within(screen.getByRole("dialog")).getByText("added();")).toBeTruthy();
  });

  it("navigates the queue from the footer and keeps all files in one action", async () => {
    await openPopup({ selected: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Previous file" }));
    expect(actions.moveSelection).toHaveBeenCalledWith(-1);
    fireEvent.click(screen.getByRole("button", { name: "Keep all 2 files" }));
    expect(actions.keepAllFiles).toHaveBeenCalled();
    expect(actions.submitReview).toHaveBeenCalledWith("apply");
  });

  it("reports position, language and the line ending it observed in the payload", async () => {
    const dialog = await openPopup();
    expect(within(dialog).getByText("File 1 of 2")).toBeTruthy();
    expect(within(dialog).getByText("Next: router.ts")).toBeTruthy();
    expect(within(dialog).getByText("TypeScript")).toBeTruthy();
    expect(within(dialog).getByText("LF")).toBeTruthy();
    // Drawn in the export and not drawn here: a read-only diff has no caret to report.
    expect(within(dialog).queryByText(/Ln \d+, Col \d+/)).toBeNull();
  });

  it("closes on Esc, which is the acceptance criterion Radix satisfies", async () => {
    const dialog = await openPopup();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(actions.closeDiff).toHaveBeenCalled();
  });

  it("closes on the X", async () => {
    await openPopup();
    fireEvent.click(screen.getByRole("button", { name: "Close the diff" }));
    expect(actions.closeDiff).toHaveBeenCalled();
  });

  it("toggles maximize, and the label follows the state", async () => {
    show({ open: true });
    const { rerender } = render(<ReviewDiff />);
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Maximize the popup" }));
    expect(actions.toggleMaximized).toHaveBeenCalled();
    act(() => {
      patchReview({ maximized: true });
    });
    rerender(<ReviewDiff />);
    expect(screen.getByRole("button", { name: "Restore the popup size" })).toBeTruthy();
  });

  it("renders every row of a diff below the virtualization threshold", async () => {
    const lines = Array.from({ length: 120 }, (_, i) => `+line ${String(i)}`).join("\n");
    const dialog = await openPopup({ files: [file({ diff: `@@ -1,0 +1,120 @@\n${lines}` })] });
    expect(within(dialog).getByText("line 119")).toBeTruthy();
  });

  it("virtualizes above it, so a 5k-line file mounts a window and not 5k rows", async () => {
    // The §2.4 acceptance criterion is a 100ms budget, which jsdom cannot measure — every element
    // reports 0×0, so the virtualizer's window is small here whatever the viewport would be. What
    // this pins is the branch: above the threshold the body must not put every row in the DOM.
    const lines = Array.from({ length: 5000 }, (_, i) => `+line ${String(i)}`).join("\n");
    show({ open: true, files: [file({ diff: `@@ -1,0 +1,5000 @@\n${lines}` })] });
    const started = performance.now();
    render(<ReviewDiff />);
    const dialog = await screen.findByRole("dialog");
    const rendered = within(dialog).queryAllByText(/^line \d+$/);
    expect(rendered.length).toBeLessThan(5000);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
