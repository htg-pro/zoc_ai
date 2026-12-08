import { describe, expect, it } from "vitest";

/* Review Diff's derivations — 02-main-screens.md §2.4.
 *
 * Every number this screen shows is computed here, so this is where the honesty rule is checked:
 * an absent producer must reach the surface as MISSING and never as "0", and a label must never
 * claim a state the payload cannot support. The awkward inputs are the point — a file at the
 * workspace root (whose `dirname` is "/" in this repo), a diff with no `@@` at all, an extension
 * with no entry in the language table.
 */

import type { AgentEvents } from "@zoc-studio/shared-types";
import { MISSING } from "@/screens/overview-loader";
import {
  acceptedPaths,
  deltaText,
  diffRows,
  fileBadge,
  fileDirectory,
  filePosition,
  fileSubtitle,
  keepAllLabel,
  languageOf,
  lineEnding,
  nextFileLabel,
  queueSummary,
  rowState,
  runLabel,
  type ReviewData,
} from "@/screens/review-store";

const DIFF = [
  "@@ -12,3 +12,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  "@@ -40,2 +41,2 @@",
  " tail();",
].join("\n");

function file(over: Partial<AgentEvents.ReviewFile> = {}): AgentEvents.ReviewFile {
  return { path: "packages/core/src/stream.ts", diff: DIFF, adds: 2, dels: 1, ...over };
}

/** The slice of state `rowState` reads, so a case can set only what it is about. */
function view(
  over: Partial<ReviewData> = {},
): Pick<ReviewData, "files" | "selected" | "verdicts" | "open"> {
  return { files: [file()], selected: 0, verdicts: {}, open: false, ...over };
}

describe("queueSummary", () => {
  it("totals adds and dels across the frame's files", () => {
    expect(queueSummary([file(), file({ path: "b.ts", adds: 40, dels: 10 })])).toBe(
      "2 files · 42 additions · 11 deletions",
    );
  });

  it("singularises one file", () => {
    expect(queueSummary([file()])).toBe("1 file · 2 additions · 1 deletions");
  });

  it("is MISSING with no frame, not a row of zeroes", () => {
    expect(queueSummary([])).toBe(MISSING);
  });
});

describe("runLabel", () => {
  it("shortens the gateway's uuid to eight characters", () => {
    expect(runLabel("4e7c1a02-9f3b-4c1e-9a77-8d5f2b1c0e44", "qwen3-coder-30b")).toBe(
      "run 4e7c1a02 · qwen3-coder-30b",
    );
  });

  it("says MISSING for each half independently", () => {
    expect(runLabel(null, null)).toBe(`${MISSING} · ${MISSING}`);
    expect(runLabel("abcdefgh1234", null)).toBe(`run abcdefgh · ${MISSING}`);
  });
});

describe("deltaText", () => {
  it("uses U+2212 for the minus, matching the export", () => {
    expect(deltaText(18, 6)).toBe("+18 −6");
  });
});

describe("rowState", () => {
  it("calls the row the popup is showing open, whatever its verdict", () => {
    const state = view({ open: true, verdicts: { "packages/core/src/stream.ts": "kept" } });
    expect(rowState(0, state)).toBe("open");
  });

  it("distinguishes reverted from pending — a decided file is not undecided", () => {
    const files = [file(), file({ path: "b.ts" })];
    expect(
      rowState(0, view({ files, verdicts: { "packages/core/src/stream.ts": "reverted" } })),
    ).toBe("reverted");
    expect(rowState(1, view({ files }))).toBe("pending");
  });

  it("maps kept to the drawn label reviewed", () => {
    expect(rowState(0, view({ verdicts: { "packages/core/src/stream.ts": "kept" } }))).toBe(
      "reviewed",
    );
  });

  it("is pending for an index past the end rather than throwing", () => {
    expect(rowState(9, view())).toBe("pending");
  });
});

describe("acceptedPaths", () => {
  it("takes kept files only, in the frame's order", () => {
    const files = [file({ path: "a.ts" }), file({ path: "b.ts" }), file({ path: "c.ts" })];
    expect(acceptedPaths(files, { "c.ts": "kept", "a.ts": "kept", "b.ts": "reverted" })).toEqual([
      "a.ts",
      "c.ts",
    ]);
  });

  it("excludes an undecided file — the gateway would reject a path it never saw decided", () => {
    expect(acceptedPaths([file()], {})).toEqual([]);
  });
});

describe("filePosition and nextFileLabel", () => {
  it("counts from one and clamps a selection past the end", () => {
    expect(filePosition(0, 3)).toBe("File 1 of 3");
    expect(filePosition(9, 3)).toBe("File 3 of 3");
  });

  it("is MISSING with no files rather than 'File 0 of 0'", () => {
    expect(filePosition(0, 0)).toBe(MISSING);
  });

  it("names the next file by basename, and nothing on the last one", () => {
    const files = [file(), file({ path: "packages/agent/src/router.ts" })];
    expect(nextFileLabel(files, 0)).toBe("Next: router.ts");
    expect(nextFileLabel(files, 1)).toBeNull();
  });
});

describe("keepAllLabel", () => {
  it("agrees in number", () => {
    expect(keepAllLabel(3)).toBe("Keep all 3 files");
    expect(keepAllLabel(1)).toBe("Keep all 1 file");
  });
});

describe("fileSubtitle and fileDirectory", () => {
  it("pairs the directory with the hunk count", () => {
    expect(fileSubtitle(file())).toBe("packages/core/src · 2 hunks");
  });

  it("omits the directory for a file at the workspace root, rather than printing '/'", () => {
    // `lib/paths.ts` answers "/" for a bare filename, which would read as an absolute path.
    expect(fileSubtitle(file({ path: "README.md" }))).toBe("2 hunks");
    expect(fileDirectory("README.md")).toBe("");
    expect(fileDirectory("packages/core/src/stream.ts")).toBe("packages/core/src");
  });

  it("counts a headerless diff as one hunk and is MISSING with no file", () => {
    expect(fileSubtitle(file({ path: "a.ts", diff: "+one line\n" }))).toBe("1 hunk");
    expect(fileSubtitle(undefined)).toBe(MISSING);
  });
});

describe("fileBadge", () => {
  it("says the delta when the target still matches the proposal", () => {
    expect(fileBadge(file({ adds: 18, dels: 6 }), [])).toBe("+18 −6");
  });

  it("gives drift the slot, because it is the one thing here that can cost work", () => {
    expect(fileBadge(file(), ["packages/core/src/stream.ts"])).toBe("changed on disk");
  });
});

describe("languageOf", () => {
  it("reads the extension through the table", () => {
    expect(languageOf("src/a.tsx")).toBe("TypeScript");
    expect(languageOf("main.py")).toBe("Python");
  });

  it("is MISSING for an unknown extension, a dotfile and a bare name", () => {
    expect(languageOf("thing.xyz")).toBe(MISSING);
    expect(languageOf(".gitignore")).toBe(MISSING);
    expect(languageOf("Makefile")).toBe(MISSING);
  });
});

describe("lineEnding", () => {
  it("observes the payload rather than assuming", () => {
    expect(lineEnding("@@ -1 +1 @@\r\n+a\r\n")).toBe("CRLF");
    expect(lineEnding(DIFF)).toBe("LF");
  });
});

describe("diffRows", () => {
  it("interleaves hunk headers with their lines, in file order", () => {
    const rows = diffRows(DIFF);
    expect(rows[0]).toEqual({ kind: "hunk", header: "@@ -12,3 +12,4 @@", hunk: 0 });
    expect(rows.filter((r) => r.kind === "hunk")).toHaveLength(2);
    // Every line carries the ordinal of the hunk it came from.
    const second = rows.findIndex((r) => r.kind === "hunk" && r.hunk === 1);
    expect(rows[second + 1]).toMatchObject({ kind: "line", hunk: 1 });
  });

  it("emits no header band for a diff that has no @@ at all", () => {
    const rows = diffRows("+just an added line");
    expect(rows.every((r) => r.kind === "line")).toBe(true);
    expect(rows).toHaveLength(1);
  });

  it("carries line numbers through for the gutters", () => {
    const first = diffRows(DIFF).find((r) => r.kind === "line");
    expect(first).toMatchObject({ line: { kind: "ctx", oldNum: 12, newNum: 12 } });
  });
});
