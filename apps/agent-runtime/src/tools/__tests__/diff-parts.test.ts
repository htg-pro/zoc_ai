/**
 * Diff_Part emission — ui-rebuild UR2.5.1, UR2.5.2, UR2.5.3, UR2.5.5.
 *
 * Feature: zoc-agent-chat-rebuild, R10.2, task 18.2's producer.
 *
 * The guard for the producer the review path was missing. Two of these assertions are the ones that
 * make the id scheme safe rather than merely present: the same proposal emitted twice yields the same
 * id set, and changing one hunk changes **exactly** that hunk's id. An ordinal id passes the first and
 * fails the second, which is how a decision recorded against "hunk 2" comes to apply to a different
 * region.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { diffPartsOf, hunksOf, narrowToSelection, proposalIdOf } from "../diff-parts.ts";
import { ABSENT_DIGEST } from "../workspace-client.ts";

const TWO_HUNKS_A = [
  "--- a/src/agent/tool-bus.ts",
  "+++ b/src/agent/tool-bus.ts",
  "@@ -12,6 +12,7 @@ export class ToolWriter {",
  "   constructor(callId: string) {",
  "-    this.chunks = [];",
  "+    this.out = new PassThrough();",
  "+    this.closed = false;",
  "   }",
  "@@ -40,3 +41,4 @@",
  " }",
  "+// ordering is owned by the transcript",
].join("\n");

describe("Feature: zoc-agent-chat-rebuild, R10.2: hunks from a unified diff", () => {
  it("reads both hunks, their ranges, and drops the file header", () => {
    const hunks = hunksOf("src/agent/tool-bus.ts", TWO_HUNKS_A);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({ oldStart: 12, oldLines: 6, newStart: 12, newLines: 7 });
    expect(hunks[1]).toMatchObject({ oldStart: 40, oldLines: 3, newStart: 41, newLines: 4 });
    // `---`/`+++` are file headers. Rendered as context lines they would appear as two lines of the
    // file that are not in the file.
    expect(hunks[0]?.patch).not.toContain("--- a/");
    expect(hunks[0]?.patch.startsWith("@@ -12,6 +12,7 @@")).toBe(true);
    expect(hunks[0]?.patch).toContain("+    this.out = new PassThrough();");
  });

  it("defaults an omitted count to one line", () => {
    const [hunk] = hunksOf("x.ts", "@@ -3 +3 @@\n-a\n+b");
    expect(hunk).toMatchObject({ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 });
  });

  it("yields no hunks for a body with no @@ at all, rather than throwing", () => {
    // Two real inputs land here: a pure rename, whose diff is empty by the tool's own schema, and a
    // model that sent prose instead of a patch. Neither is worth ending a Run over.
    expect(hunksOf("x.ts", "")).toEqual([]);
    expect(hunksOf("x.ts", "I will now edit the file.")).toEqual([]);
  });

  it("gives the same proposal the same ids, twice (UR2.5.3)", () => {
    const first = hunksOf("src/agent/tool-bus.ts", TWO_HUNKS_A).map((hunk) => hunk.hunkId);
    const second = hunksOf("src/agent/tool-bus.ts", TWO_HUNKS_A).map((hunk) => hunk.hunkId);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(2);
  });

  it("changes exactly the changed hunk's id", () => {
    const before = hunksOf("src/agent/tool-bus.ts", TWO_HUNKS_A);
    // One line added inside the *first* hunk. Its own id must move; the second hunk's must not, even
    // though every `newStart` below it has shifted — which is why `newStart` is not in the hash.
    const edited = TWO_HUNKS_A.replace(
      "+    this.closed = false;",
      "+    this.closed = false;\n+    this.seq = 0;",
    );
    const after = hunksOf("src/agent/tool-bus.ts", edited);

    expect(after[0]?.hunkId).not.toBe(before[0]?.hunkId);
    expect(after[1]?.hunkId).toBe(before[1]?.hunkId);
  });

  it("keeps ids distinct for identical text in two files", () => {
    const patch = "@@ -1,1 +1,1 @@\n-a\n+b";
    expect(hunksOf("one.ts", patch)[0]?.hunkId).not.toBe(hunksOf("two.ts", patch)[0]?.hunkId);
  });

  it("Property: an id is a function of the path, the old start, and the body — nothing else", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 12 }).filter((path) => !path.includes("\n")),
        fc.integer({ min: 1, max: 5_000 }),
        fc.integer({ min: 1, max: 5_000 }),
        fc.array(fc.constantFrom(" a", "+b", "-c", " d"), { minLength: 1, maxLength: 6 }),
        (path, oldStart, newStart, body) => {
          const of = (start: number) =>
            hunksOf(path, `@@ -${String(oldStart)},2 +${String(start)},2 @@\n${body.join("\n")}`);
          // Moving the *new* side alone cannot change the id: that is the false-invalidation case.
          expect(of(newStart)[0]?.hunkId).toBe(of(newStart + 7)[0]?.hunkId);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("Feature: zoc-agent-chat-rebuild, task 18.2: one Diff_Part per file", () => {
  it("emits a part per file, carrying the basis the staleness check reads", () => {
    const parts = diffPartsOf({
      planId: "plan_1",
      files: [
        {
          path: "a.ts",
          action: "modify",
          unifiedDiff: "@@ -1,1 +1,1 @@\n-a\n+b",
          baseDigest: "sha256:abc",
        },
        { path: "b.ts", action: "create", unifiedDiff: "@@ -0,0 +1,1 @@\n+new" },
      ],
    });

    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ planId: "plan_1", path: "a.ts", baseDigest: "sha256:abc" });
    expect(parts[0]?.hunks).toHaveLength(1);
    // An unmeasured basis is named as absent rather than left empty: `""` reads as a digest that was
    // measured and came back blank.
    expect(parts[1]?.baseDigest).toBe(ABSENT_DIGEST);
    // Not a freshness claim. The renderer compares live digests, and the apply refuses on a mismatch.
    expect(parts.every((part) => part.stale === false)).toBe(true);
  });

  it("emits a hunkless file rather than skipping it (UR2.5.5)", () => {
    // A pure rename. Skipped, the one file-level decision the user has to take is unreachable.
    const [part] = diffPartsOf({
      planId: "plan_1",
      files: [{ path: "new.ts", action: "rename", sourcePath: "old.ts", unifiedDiff: "" }],
    });
    expect(part).toMatchObject({ path: "new.ts", action: "rename", sourcePath: "old.ts" });
    expect(part?.hunks).toEqual([]);
  });
});

describe("ui-rebuild UR2.5.8: a narrowed approval writes only what was accepted", () => {
  const CALL = {
    planId: "plan_1",
    files: [
      { path: "a.ts", action: "modify" as const, unifiedDiff: TWO_HUNKS_A, baseDigest: "sha:1" },
      { path: "to.ts", action: "rename" as const, sourcePath: "from.ts", unifiedDiff: "" },
    ],
  };

  const idsOf = (path: string, diff: string) => hunksOf(path, diff).map((hunk) => hunk.hunkId);

  it("keeps the accepted hunk and drops the rest of the file", () => {
    const [first] = idsOf("a.ts", TWO_HUNKS_A);
    const narrowed = narrowToSelection(CALL, {
      hunkIds: [first as string],
      acceptedFiles: [],
    });

    expect(narrowed?.files).toHaveLength(1);
    expect(narrowed?.files[0]?.path).toBe("a.ts");
    // Exactly one hunk travels, and it is a valid patch on its own because it kept its `@@` header.
    expect(hunksOf("a.ts", narrowed?.files[0]?.unifiedDiff ?? "")).toHaveLength(1);
    expect(narrowed?.files[0]?.baseDigest).toBe("sha:1");
  });

  it("travels a hunkless rename only when its path was accepted", () => {
    // A rename has no hunk id to tick, so the file-level decision is the only thing that can carry
    // it — the same rule `hunk-selection.ts` applies on the review side.
    expect(
      narrowToSelection(CALL, { hunkIds: [], acceptedFiles: ["to.ts"] })?.files.map((f) => f.path),
    ).toEqual(["to.ts"]);
    expect(narrowToSelection(CALL, { hunkIds: [], acceptedFiles: [] })).toBeNull();
  });

  it("refuses rather than widening when the selection matches nothing", () => {
    // The dangerous direction. Returning the call unchanged here would write every hunk the user had
    // just unticked, and it would look like a correct apply.
    expect(narrowToSelection(CALL, { hunkIds: ["deadbeef"], acceptedFiles: [] })).toBeNull();
    expect(narrowToSelection(CALL, { hunkIds: [], acceptedFiles: ["nope.ts"] })).toBeNull();
  });

  it("is the identity when every hunk and file is accepted", () => {
    const all = narrowToSelection(CALL, {
      hunkIds: idsOf("a.ts", TWO_HUNKS_A),
      acceptedFiles: ["to.ts"],
    });
    expect(all?.files.map((file) => file.path)).toEqual(["a.ts", "to.ts"]);
    expect(hunksOf("a.ts", all?.files[0]?.unifiedDiff ?? "")).toHaveLength(2);
  });
});

it("binds proposal identity to every proposed file, base hash, action and byte", () => {
  const call = { planId: "p", files: [{ path: "a.ts", action: "modify" as const, baseDigest: "base", unifiedDiff: "@@ -1 +1 @@\n-a\n+b" }] };
  const id = proposalIdOf(call);
  expect(id).toMatch(/^[a-f0-9]{64}$/u);
  expect(proposalIdOf(structuredClone(call))).toBe(id);
  for (const change of [{ path: "b.ts" }, { baseDigest: "new base" }, { unifiedDiff: "@@ -1 +1 @@\n-a\n+c" }, { action: "delete" as const }]) {
    expect(proposalIdOf({ ...call, files: [{ ...call.files[0]!, ...change }] })).not.toBe(id);
  }
});

it("refuses a selection containing unknown ids even when another selected hunk is valid", () => {
  const call = { planId: "p", files: [{ path: "a.ts", action: "modify" as const, baseDigest: "base", unifiedDiff: "@@ -1 +1 @@\n-a\n+b" }] };
  const id = diffPartsOf(call)[0]!.hunks[0]!.hunkId;
  expect(narrowToSelection(call, { hunkIds: [id, "unknown"], acceptedFiles: [] })).toBeNull();
  expect(narrowToSelection(call, { hunkIds: [id], acceptedFiles: ["a.ts"] })).toBeNull();
});
