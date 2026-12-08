/**
 * The surfaces the design guards measure — discovered, not listed.
 *
 * The old version of this module hand-listed eleven `.tsx` paths, and every one of them is now a
 * deleted file. That is the failure mode a hand-list always has: it names the surfaces that existed
 * when someone wrote it, so a new screen is unguarded until somebody remembers, and a deleted screen
 * takes the whole suite red. A glob cannot go stale in either direction — a screen is guarded the
 * moment it is created, and stops being guarded the moment it stops existing.
 *
 * The list was defensible once, when the app was older than its token set and legacy surfaces had to
 * be exempted one at a time. It is not defensible now: `src` holds no `.tsx` predating the rebuild, so
 * there is nothing left to exempt.
 *
 * `SOURCE_FLOOR` is what replaces the per-file `length > 200` check the old guards used. A glob that
 * matches nothing passes every assertion over it, which is the one way a discovery-based guard fails
 * silently, so the count is asserted rather than trusted.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Repo-relative to `apps/frontend`, which is what Vitest's cwd is. */
export const SRC = "src";

/**
 * Directories no design guard applies to.
 *
 * `__tests__` because a test file quoting `#ff0000` to assert it is rejected would fail the very rule
 * it is testing; `dev` is in, deliberately — `/dev/primitives` is the page the tokens are checked
 * against by eye, so a hardcoded colour there is the worst place for one to hide.
 */
const SKIP_DIRS: ReadonlySet<string> = new Set(["__tests__", "node_modules", "__snapshots__"]);

function walk(dir: string, extension: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walk(path, extension, out);
      continue;
    }
    if (entry.endsWith(extension)) out.push(path);
  }
}

/** Every file under `src` with this extension, excluding tests. Sorted, so failures are stable. */
export function sourceFiles(extension: string): readonly string[] {
  const found: string[] = [];
  walk(SRC, extension, found);
  return found.map((path) => relative(".", path).split(sep).join("/")).sort();
}

/**
 * Every component file — the surfaces that draw.
 *
 * `.tsx` rather than "all sources" because the rules these lists feed are about rendered output: a
 * colour literal in a `.ts` module is a constant, and a colour literal in a `.tsx` is a painted pixel
 * bypassing the token layer.
 */
export function surfaceFiles(): readonly string[] {
  return sourceFiles(".tsx");
}

/**
 * The floor a discovery-based guard needs so it cannot cover nothing.
 *
 * Deliberately far below the real count (19 `.tsx` at the time of writing, climbing as the screens
 * land). A floor set at the current number is a chore that fails on every deletion; this one only
 * fires when the walker itself has broken — a wrong cwd, a rename of `src`, an exclusion that ate the
 * tree.
 */
export const SURFACE_FLOOR = 10;

/** The same, for the whole-source walks the structural guards do. */
export const SOURCE_FLOOR = 120;

/** Read a guarded file. Throws on a stale path, which is the intended behaviour — no silent skip. */
export function source(file: string): string {
  return readFileSync(file, "utf8");
}

/**
 * Source with block comments blanked and line comments dropped, preserving line numbers.
 *
 * Every rule here is about code, and a comment is where a rule gets *explained* — this module's own
 * header names `#ff0000`, and the contrast table quotes hex values as documentation. Blanking rather
 * than deleting keeps the reported line number the same as the editor's, which is the difference
 * between a failure you can jump to and one you have to hunt for.
 */
export function codeLines(text: string): readonly string[] {
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//gu, (match) =>
    "\n".repeat((match.match(/\n/gu) ?? []).length),
  );
  return withoutBlocks.split("\n").map((line) => line.replace(/\/\/.*$/u, ""));
}
