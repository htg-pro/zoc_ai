/**
 * Diff_Part emission — ui-rebuild UR2.5.
 *
 * Feature: zoc-agent-chat-rebuild, R10.2, R10.8, task 18.2's producer.
 *
 * The half of the review path that was missing. `RunWriter.diff()` has existed since the writer was
 * written and had **zero callers**, so `Review_Tally` iterated an empty set, the footer read "0 of 0",
 * and `workspace_apply_hunks` — a shipped, tested tool — could not be reviewed before it ran. This
 * module is the producer: it turns the unified diffs a mutation call carries into one `DiffPart` per
 * file, with hunk ids the renderer can record a decision against.
 *
 * ## Why the emission site is the mutation call and not `propose_plan`
 *
 * `designs.md` §3.5 specifies emission from `tools/plan.ts`, "immediately after the plan part, before
 * the pause". That is not implementable, and the reason is in the schema rather than in the code:
 * `PlanFile` carries `path`, `action`, `rationale`, `addedLines`, `removedLines` and `hunkCount` — and
 * **no content**. A plan declares an intention to change six files; it does not say what the new bytes
 * are. There is nothing to diff at plan time, and inventing the diff there would mean a second
 * generation pass to produce content the model has not written yet.
 *
 * The content exists exactly once: in `workspace_apply_hunks`'s `files[].unifiedDiff`. That call is
 * gated (R11.3's write gate), so emitting the parts *before* the gate puts the real hunks in the
 * transcript at the moment the approval dock asks about them — which is what the reviewer is being
 * asked to decide, and what the canvas's `ag-02` frame shows. Emitting after the gate would be too
 * late by construction.
 *
 * ## Why an id is hashed over the body and the old start, and nothing else
 *
 * Decisions are keyed by `hunkId` inside `planId` and path (`hunk-selection.ts`), so an id has to be
 * unique within a file and stable across a re-emission of the same proposal. Two candidates fail:
 *
 * - **An ordinal** ("hunk 2") is the destructive one. Regenerate the proposal, and a decision recorded
 *   against hunk 2 silently applies to a different region — the user sees a correct-looking apply.
 * - **The whole `@@` header** carries `newStart`, which moves whenever an *earlier* hunk changes size.
 *   That invalidates decisions on hunks nobody touched, which is safe but wrong: the guard asks that
 *   changing one hunk change *exactly* that hunk's id.
 *
 * The body plus `oldStart` is what is left. `oldStart` is a position in the pre-change file rather than
 * an index in the hunk list, so it is stable under any change to a later hunk, and it is what
 * distinguishes two textually identical hunks in one file. A changed body gets a new id, which
 * correctly invalidates a stale decision instead of misapplying it.
 */

import { createHash } from "node:crypto";
import type { DiffPart, Hunk, HunkAction } from "@zoc-studio/shared-types";

import type { PartPayload } from "../agent/writer.ts";
import { ABSENT_DIGEST } from "./workspace-client.ts";

/** One file of a mutation call, as the tool's schema hands it over. */
export interface DiffFileInput {
  readonly path: string;
  readonly action: HunkAction;
  readonly sourcePath?: string | null;
  readonly unifiedDiff?: string;
  readonly baseDigest?: string | null;
}

/** `@@ -oldStart[,oldLines] +newStart[,newLines] @@ …` — counts default to 1 when omitted. */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/** Twelve hex characters of SHA-256 over the identifying text. 48 bits is ample inside one file. */
function idOf(path: string, oldStart: number, body: string): string {
  return createHash("sha256")
    .update(`${path}\n${String(oldStart)}\n${body}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * One file's unified diff, split into hunks.
 *
 * Everything before the first `@@` is dropped: `diff --git`, `---`/`+++` and `index` lines are file
 * headers rather than hunk content, and `hunkLines` would render them as context.
 *
 * A body with no `@@` at all yields no hunks rather than throwing. Two real inputs land there — a pure
 * rename, whose diff is empty by the tool's own schema, and a model that sent prose instead of a patch —
 * and neither is worth ending a Run over: the file still arrives as a reviewable Diff_Part, which is
 * what `FILE_LEVEL_DECISION` exists for.
 */
export function hunksOf(path: string, unifiedDiff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let header: { oldStart: number; oldLines: number; newStart: number; newLines: number } | null =
    null;
  let body: string[] = [];

  const flush = () => {
    if (header === null) return;
    const patch = body.join("\n");
    hunks.push({
      hunkId: idOf(path, header.oldStart, patch),
      oldStart: header.oldStart,
      oldLines: header.oldLines,
      newStart: header.newStart,
      newLines: header.newLines,
      // The `@@` line is kept at the head of the patch so a hunk is self-describing in a log or a
      // test failure. `hunkLines` skips it and numbers from the fields instead, which is why keeping
      // it cannot shift a line number.
      patch: `@@ -${String(header.oldStart)},${String(header.oldLines)} +${String(header.newStart)},${String(header.newLines)} @@${patch === "" ? "" : `\n${patch}`}`,
    });
    header = null;
    body = [];
  };

  for (const line of unifiedDiff.split("\n")) {
    const match = HUNK_HEADER.exec(line);
    if (match !== null) {
      flush();
      header = {
        oldStart: Number(match[1]),
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
      };
      continue;
    }
    if (header !== null) body.push(line);
  }
  flush();

  return hunks;
}

/**
 * The Diff_Parts for one mutation call.
 *
 * A file with no hunks is emitted rather than skipped — a pure rename is exactly that shape, and
 * skipping it would make the one file-level decision the user has to take unreachable (R10.13).
 *
 * `stale` is `false` at emission and is not a claim of freshness: the renderer decides staleness by
 * comparing the digests it reads off disk (`ReviewSurface.onDisk`), and the apply refuses on a digest
 * mismatch regardless. A producer that guessed here would be asserting something it did not measure.
 */
export function diffPartsOf(input: {
  readonly planId: string;
  readonly files: readonly DiffFileInput[];
}): ReadonlyArray<PartPayload<DiffPart>> {
  return input.files.map((file) => ({
    planId: input.planId,
    path: file.path,
    action: file.action,
    sourcePath: file.sourcePath ?? null,
    hunks: hunksOf(file.path, file.unifiedDiff ?? ""),
    // `ABSENT_DIGEST` rather than `""`: the field is required, and an empty string reads as a digest
    // that was measured and came back blank.
    baseDigest: file.baseDigest ?? ABSENT_DIGEST,
    stale: false,
  }));
}

/**
 * Narrow a mutation call to the hunks and files the user accepted (ui-rebuild UR2.5.8).
 *
 * The unified diff for a file is rebuilt from the accepted hunks' own patches, which is sound because
 * each patch carries its `@@` header: a subset of hunks is a valid patch for the same file, and the
 * apply side resolves them against `baseDigest` exactly as it would have resolved all of them.
 *
 * Three rules, and the first is the one that matters:
 *
 * 1. **Nothing accepted → `null`, which the gate turns into a refusal.** Returning the call unchanged
 *    would write everything the user had just unticked, and returning an empty file list would fail
 *    `workspace_apply_hunks`'s own `min(1)` schema at the far end, where the reason is unrecognisable.
 * 2. A file with hunks keeps only the accepted ones, and drops out entirely when none were accepted.
 * 3. A hunkless file — a pure rename — has no hunk id to tick, so it travels only when its path is in
 *    `acceptedFiles`. That is the same rule `hunk-selection.ts` applies on the review side.
 */
export function narrowToSelection(
  call: { readonly planId: string; readonly files: readonly DiffFileInput[] },
  selection: { readonly hunkIds: readonly string[]; readonly acceptedFiles: readonly string[] },
): { readonly planId: string; readonly files: readonly DiffFileInput[] } | null {
  const accepted = new Set(selection.hunkIds);
  const acceptedFiles = new Set(selection.acceptedFiles);
  const files: DiffFileInput[] = [];

  for (const file of call.files) {
    const hunks = hunksOf(file.path, file.unifiedDiff ?? "");
    if (hunks.length === 0) {
      if (acceptedFiles.has(file.path)) files.push(file);
      continue;
    }
    const kept = hunks.filter((hunk) => accepted.has(hunk.hunkId));
    if (kept.length === 0) continue;
    files.push({ ...file, unifiedDiff: kept.map((hunk) => hunk.patch).join("\n") });
  }

  return files.length === 0 ? null : { planId: call.planId, files };
}
