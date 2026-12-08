/**
 * Diagnostics for this workspace, from the checks Desktop_Core can actually run.
 *
 * ## What was wrong
 *
 * `shell/runtime.ts` seeded `EditorStatus` from `fixtures/runtime.ts`, so the status bar drew
 * **"2 problems · 0 errors"** on every machine for ever — two problems that did not exist, in no file,
 * from no tool. `lib/problem-matchers.ts` (four real parsers) and `lib/problems-badge.ts` (the count and
 * its tone) were both written, tested, and wired to nothing.
 *
 * ## The producer
 *
 * `run_check` (`checks.rs`) runs one of the project's own checkers in the workspace and returns its
 * stdout, stderr and exit code; `parseByKind` turns that into `Diagnostic[]`. So the counts are the
 * result of a check the user (or the agent) ran — nothing before that, which is why the bar starts at
 * zero rather than at a guess.
 *
 * A check is not run on a timer. `tsc --noEmit` over this repo is seconds of CPU, and a status bar that
 * spawned it every minute would be a laptop fan. The Problems view has the button, and a run's own
 * validation stage publishes its output through the same fold.
 */

import { create } from "zustand";

import type { CheckKind, Diagnostic } from "@/lib/problem-matchers";
import { runCheck } from "@/lib/tauri-bridge";

/** The checks offered, in the order the panel lists them. */
export const CHECK_KINDS: readonly CheckKind[] = ["tsc", "eslint", "ruff", "cargo"];

export const CHECK_LABEL: Readonly<Record<CheckKind, string>> = {
  tsc: "TypeScript",
  eslint: "ESLint",
  ruff: "Ruff",
  cargo: "Cargo",
};

interface ProblemsState {
  workspaceRoot: string | null;
  /** By file path, which is the shape `problemsBadge` and the panel both read. */
  byFile: Readonly<Record<string, Diagnostic[]>>;
  /** Which check is running, so its button can say so. `null` when none is. */
  running: CheckKind | null;
  /** The last check that finished, and how it went — a clean check is a result, not an absence. */
  last: { kind: CheckKind; code: number; count: number } | null;
  error: string | null;
}

const EMPTY: ProblemsState = {
  workspaceRoot: null,
  byFile: {},
  running: null,
  last: null,
  error: null,
};

const useProblemsStore = create<ProblemsState>(() => EMPTY);
let checkGeneration = 0;

export function useProblems(): ProblemsState {
  return useProblemsStore((state) => state);
}

export function readProblems(): ProblemsState {
  return useProblemsStore.getState();
}

export function resetProblems(): void {
  checkGeneration += 1;
  useProblemsStore.setState(EMPTY, true);
}

/**
 * Publish a diagnostic list directly.
 *
 * The seam a run's validation stage folds through — a `command` frame from a checker is the same output
 * `run_check` produces — and what the shell tests and `#/dev/shell` seed with. Replaces everything,
 * because a publisher that knows the whole set is stating the whole set.
 */
export function publishProblems(
  items: readonly Diagnostic[],
  workspaceRoot: string | null = null,
): void {
  useProblemsStore.setState({ byFile: groupByFile(items), workspaceRoot });
}

/** Group a flat diagnostic list by file, preserving each file's order. */
export function groupByFile(items: readonly Diagnostic[]): Record<string, Diagnostic[]> {
  const out = Object.create(null) as Record<string, Diagnostic[]>;
  for (const item of items) (out[item.file] ??= []).push(item);
  return out;
}

/**
 * Run one check and publish what it found.
 *
 * The previous run's diagnostics for that *tool* are replaced rather than merged: a file the user has
 * just fixed must lose its row, and a merge would keep stale errors on screen for ever. Other tools'
 * findings survive, because this check says nothing about them.
 */
export async function runProblemCheck(kind: CheckKind, cwd: string | null): Promise<void> {
  const generation = ++checkGeneration;
  useProblemsStore.setState({ running: kind, error: null });
  try {
    const result = await runCheck(kind, cwd ?? undefined);
    if (generation !== checkGeneration) return;
    if (result === null) {
      useProblemsStore.setState({
        running: null,
        error: `Desktop_Core could not run ${CHECK_LABEL[kind]}.`,
      });
      return;
    }
    // Both streams: tsc writes to stdout, cargo and eslint mostly to stderr, and a matcher that read one
    // of them would silently find nothing for half the tools.
    const { checkFailure, parseByKind } = await import("@/lib/problem-matchers");
    if (generation !== checkGeneration) return;
    const found = parseByKind(kind, `${result.stdout}\n${result.stderr}`);
    const failure = checkFailure(kind, result, found);
    if (failure) {
      useProblemsStore.setState({ running: null, error: failure });
      return;
    }
    const previous = readProblems();
    const kept = Object.values(previous.workspaceRoot === cwd ? previous.byFile : {})
      .flat()
      .filter((item) => !sameTool(item, kind));
    useProblemsStore.setState({
      byFile: groupByFile([...kept, ...found]),
      workspaceRoot: cwd,
      running: null,
      last: { kind, code: result.code, count: found.length },
    });
  } catch (cause) {
    if (generation !== checkGeneration) return;
    useProblemsStore.setState({
      running: null,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

/**
 * Whether a diagnostic came from `kind`'s tool.
 *
 * By `source`, which the parsers stamp — so a clean re-run of a tool that now finds nothing still clears
 * its old rows, which comparing against the *new* findings could not do.
 */
function sameTool(item: Diagnostic, kind: CheckKind): boolean {
  const source = { tsc: "typescript", eslint: "eslint", ruff: "ruff", cargo: "cargo" }[kind];
  return item.source === source;
}

/** The bar's two numbers, from the diagnostics rather than from a constant. */
export function problemCounts(state: ProblemsState = readProblems()): {
  problems: number;
  errors: number;
} {
  const counts = { problems: 0, errors: 0 };
  for (const findings of Object.values(state.byFile)) {
    for (const finding of findings) {
      if (finding.severity === "error" || finding.severity === "warning") counts.problems += 1;
      if (finding.severity === "error") counts.errors += 1;
    }
  }
  return counts;
}
