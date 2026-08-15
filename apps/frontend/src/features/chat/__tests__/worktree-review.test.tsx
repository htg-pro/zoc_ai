/**
 * The isolated Run's review — ui-rebuild UR9.3, UR9.4, UR9.7, task 11.3.
 *
 * Feature: zoc-agent-chat-rebuild, task 11.3 (R10.2, R10.7).
 *
 * Two halves. The split is pure and gets the assertions that are really about `git diff`'s output
 * shape — a creation, a deletion, a binary file, and the one line class that was being dropped
 * silently. The card gets the three answers UR9.7 requires: merge, keep, abandon, with a conflict
 * reported rather than resolved.
 *
 * The guard with the most teeth is `does not report a conflict as resolved`: a conflicted merge that
 * called `onResolved` would dismiss the card, and the card is the only place the conflicting paths are
 * named. The user would be left with an aborted merge nobody told them about.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { WorktreeReview } from "@/features/chat/worktree/WorktreeReview";
import { diffSummary, splitWorktreeDiff } from "@/features/chat/worktree/worktree-diff";
import type { MergeOutcome } from "@/lib/tauri-bridge";

const MODIFIED = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
 export { a };
`;

const CREATED = `diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const n = 1;
+export const m = 2;
`;

const DELETED = `diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/gone.ts
+++ /dev/null
@@ -1,1 +0,0 @@
-export const gone = true;
`;

const BINARY = `diff --git a/logo.png b/logo.png
index 5555555..6666666 100644
Binary files a/logo.png and b/logo.png differ
`;

function harness(
  overrides: {
    diff?: string;
    merge?: () => Promise<MergeOutcome>;
    remove?: () => Promise<void>;
    onResolved?: (outcome: "merged" | "abandoned") => void;
    onKeep?: () => void;
  } = {},
) {
  const props = {
    runId: "run_1",
    onKeep: overrides.onKeep ?? vi.fn(),
    onResolved: overrides.onResolved ?? vi.fn(),
    readDiff: vi.fn(async () => overrides.diff ?? MODIFIED),
    merge: vi.fn(overrides.merge ?? (async () => ({ outcome: "nothing" }) as MergeOutcome)),
    remove: vi.fn(overrides.remove ?? (async () => undefined)),
  };
  render(<WorktreeReview {...props} />);
  return props;
}

afterEach(cleanup);

describe("splitWorktreeDiff (UR9.3)", () => {
  it("reads one entry per file, with the path from the post-change marker", () => {
    const files = splitWorktreeDiff(`${MODIFIED}${CREATED}${DELETED}`);
    expect(files.map((file) => [file.path, file.status])).toEqual([
      ["src/a.ts", "modified"],
      ["src/new.ts", "added"],
      ["src/gone.ts", "removed"],
    ]);
    expect(diffSummary(files)).toEqual({ files: 3, adds: 3, dels: 2 });
  });

  it("keeps a removed line whose own text is a row of dashes", () => {
    // The silent drop this closes: `parseUnifiedDiff` skipped every line beginning `---`, and a
    // deleted markdown front-matter rule renders as `----`. The review showed the file, the count,
    // and not the line — which is the one failure mode a review surface cannot have.
    const frontMatter = `diff --git a/doc/x.md b/doc/x.md
--- a/doc/x.md
+++ b/doc/x.md
@@ -1,3 +1,1 @@
---
-title: old
 body
`;
    const [file] = splitWorktreeDiff(frontMatter);
    expect(file?.dels).toBe(2);
    expect(file?.hunks[0]?.lines.map((line) => line.kind)).toEqual(["del", "del", "ctx"]);
  });

  it("reports a binary file as binary rather than as an empty diff", () => {
    const [file] = splitWorktreeDiff(BINARY);
    expect(file?.path).toBe("logo.png");
    expect(file?.binary).toBe(true);
    expect(file?.hunks).toEqual([]);
  });

  it("reads an unchanged worktree as no files at all", () => {
    expect(splitWorktreeDiff("")).toEqual([]);
    expect(diffSummary([])).toEqual({ files: 0, adds: 0, dels: 0 });
  });
});

describe("WorktreeReview (UR9.3, UR9.4, UR9.7)", () => {
  it("shows the diff against the base before any merge control is pressed", async () => {
    const props = harness({ diff: `${MODIFIED}${CREATED}` });

    await waitFor(() => {
      expect(screen.getByText("src/a.ts")).toBeTruthy();
    });
    expect(props.readDiff).toHaveBeenCalledWith("run_1");
    expect(screen.getByText("2 files · +3 −1")).toBeTruthy();
    // Nothing has been merged by rendering: UR9.3's "before anything merges back" is a claim about
    // this moment, not about the button.
    expect(props.merge).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("src/a.ts"));
    const body = document.querySelector('[data-zoc-worktree-body="src/a.ts"]');
    expect(body?.textContent).toContain("const b = 3;");
  });

  it("reports a staged merge as staged and not committed", async () => {
    const props = harness({
      merge: async () => ({ outcome: "staged", paths: ["src/a.ts", "src/new.ts"] }),
    });
    await waitFor(() => {
      expect(screen.getByText("src/a.ts")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Merge back"));
    await waitFor(() => {
      expect(screen.getByText("Merged back: 2 staged, not committed.")).toBeTruthy();
    });
    expect(props.onResolved).toHaveBeenCalledWith("merged");
  });

  it("names the conflicting paths, says the merge was undone, and does not report it as resolved", async () => {
    const props = harness({
      merge: async () => ({ outcome: "conflicts", paths: ["src/a.ts"] }),
    });
    await waitFor(() => {
      expect(screen.getByText("src/a.ts")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Merge back"));
    await waitFor(() => {
      expect(document.querySelector('[data-zoc-worktree-outcome="conflicts"]')).not.toBeNull();
    });
    const outcome = document.querySelector('[data-zoc-worktree-outcome="conflicts"]');
    expect(outcome?.textContent).toContain("the merge was undone");
    expect(document.querySelector("[data-zoc-worktree-outcome-paths]")?.textContent).toContain(
      "src/a.ts",
    );
    // The card stays, because the three answers are still the answers (designs.md's failure row).
    expect(props.onResolved).not.toHaveBeenCalled();
    expect(screen.getByText("Keep for later")).toBeTruthy();
    expect(screen.getByText("Abandon")).toBeTruthy();
  });

  it("removes the worktree on abandon and reports it (UR9.4)", async () => {
    const props = harness();
    await waitFor(() => {
      expect(screen.getByText("src/a.ts")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Abandon"));
    await waitFor(() => {
      expect(props.onResolved).toHaveBeenCalledWith("abandoned");
    });
    expect(props.remove).toHaveBeenCalledWith("run_1");
    expect(props.merge).not.toHaveBeenCalled();
  });

  it("keeps the worktree without touching git", async () => {
    const props = harness();
    await waitFor(() => {
      expect(screen.getByText("src/a.ts")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Keep for later"));
    expect(props.onKeep).toHaveBeenCalled();
    expect(props.merge).not.toHaveBeenCalled();
    expect(props.remove).not.toHaveBeenCalled();
  });

  it("states a failed read and still offers the three answers", async () => {
    const props = harness();
    props.readDiff.mockRejectedValueOnce(new Error("not a git repository"));
    render(<WorktreeReview {...props} runId="run_2" />);

    await waitFor(() => {
      expect(screen.getAllByText("not a git repository").length).toBeGreaterThan(0);
    });
    // A diff nobody could read is not a reason to strand the worktree: abandon still has to work,
    // which is the whole of UR9.4 in the degraded case.
    expect(screen.getAllByText("Abandon").length).toBeGreaterThan(0);
  });

  it("reports a merge that had nothing to take", async () => {
    const props = harness({ diff: "", merge: async () => ({ outcome: "nothing" }) });
    await waitFor(() => {
      expect(screen.getByText("no changes")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Merge back"));
    await waitFor(() => {
      expect(
        screen.getByText("Nothing to merge — this run left the workspace as it was."),
      ).toBeTruthy();
    });
    // Not resolved: the worktree is still there, and the user still chooses what happens to it.
    expect(props.onResolved).not.toHaveBeenCalled();
  });
});
