/**
 * The right panel's Problems view — the surface for `problem-matchers.ts`, `problems-badge.ts` and
 * `fix-errors-prompt.ts`, three modules that were written, tested and rendered nowhere.
 *
 * ## Where the numbers come from
 *
 * `shell/problems-store.ts`, which runs one of the project's own checkers through `run_check` and parses
 * its output. Before a check has run there are no diagnostics, and the view says so rather than implying
 * a clean tree — an unrun check and a passing one are different facts, and only one of them is good news.
 *
 * ## "Fix with agent" is a draft, not a run
 *
 * `buildFixErrorsPrompt` names the file and lists each error's line, column and message; that text lands
 * in the composer for the user to read and send. Starting a run from a panel button would be an agent
 * writing to the workspace on one click, which is exactly what the approvals policy exists to mediate.
 */

import { CircleX, Play, TriangleAlert, Wand2 } from "lucide-react";

import { EmptyState, IconButton } from "@/components/ui";
import { buildFixErrorsPrompt, errorCount } from "@/features/problems/fix-errors-prompt";
import { basename, workspaceRelative } from "@/lib/paths";
import { problemsBadge } from "@/lib/problems-badge";
import { cn } from "@/lib/utils";
import { patchWorkingPage, readWorkingPage, useWorkingPage } from "@/screens/working-page-store";
import { requestOpenFile } from "@/shell/open-file";
import {
  CHECK_KINDS,
  CHECK_LABEL,
  problemCounts,
  runProblemCheck,
  useProblems,
} from "@/shell/problems-store";

export function ProblemsPanel() {
  const state = useProblems();
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const badge = problemsBadge(state.byFile);
  const counts = problemCounts(state);
  const files = Object.entries(state.byFile).filter(([, items]) => items.length > 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex w-full shrink-0 flex-row items-center gap-[4px] border-b border-border p-[7px_10px]">
        {CHECK_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            disabled={state.running !== null}
            title={`Run ${CHECK_LABEL[kind]} in this workspace`}
            onClick={() => {
              void runProblemCheck(kind, workspaceRoot);
            }}
            className={cn(
              "inline-flex shrink-0 items-center gap-[4px] rounded-chip border border-border bg-bg-1 p-[3px_7px] font-ui text-[10.5px] transition-colors duration-fast",
              state.running === kind
                ? "border-accent text-accent"
                : "text-text-2 hover:border-border-2 hover:text-text-1 disabled:text-text-3",
            )}
          >
            {state.running === kind ? null : <Play size={9} strokeWidth={2.2} aria-hidden />}
            {state.running === kind ? "running…" : CHECK_LABEL[kind]}
          </button>
        ))}
        <span
          className={cn(
            "ml-auto shrink-0 font-mono text-[10.5px]",
            badge.color === "error"
              ? "text-del"
              : badge.color === "warning"
                ? "text-warn"
                : "text-text-3",
          )}
          // `problemsBadge` decides the tone from the whole store; repeating that rule here is how the
          // two drift. Its own count is the total, which is the second number.
          title={`${String(counts.errors)} error${counts.errors === 1 ? "" : "s"}, ${String(badge.count)} problem${badge.count === 1 ? "" : "s"}`}
        >
          {`${String(counts.errors)} / ${String(counts.problems)}`}
        </span>
      </div>

      {state.error !== null ? (
        <p role="alert" className="p-[10px] font-ui text-[11.5px] leading-[1.5] text-del">
          {state.error}
        </p>
      ) : null}
      {files.length === 0 ? (
        state.error ? null : (
          <EmptyState
            icon={TriangleAlert}
            title={
              state.last === null
                ? "No check has run"
                : `${CHECK_LABEL[state.last.kind]} found nothing`
            }
            hint={
              state.last === null
                ? "Run one of the checks above and its findings land here, grouped by file."
                : `Exit code ${String(state.last.code)}. Nothing to fix from that tool.`
            }
          />
        )
      ) : (
        <div className="zoc-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-[6px]">
          {files.map(([file, items]) => (
            <div key={file} className="flex w-full flex-col">
              <div className="flex w-full flex-row items-center gap-[6px] p-[4px_6px]">
                <button
                  type="button"
                  onClick={() => {
                    requestOpenFile(file);
                  }}
                  title={file}
                  className="flex min-w-0 flex-1 flex-row items-baseline gap-[6px] text-left"
                >
                  <span className="truncate font-ui text-[11.5px] text-text-1">
                    {basename(file)}
                  </span>
                  <span className="min-w-0 truncate font-mono text-[10px] text-text-3">
                    {workspaceRelative(file, workspaceRoot)}
                  </span>
                </button>
                {errorCount(items) === 0 ? null : (
                  <IconButton
                    icon={Wand2}
                    iconSize={12}
                    size={22}
                    tone="muted"
                    label={`Fix the errors in ${basename(file)} with the agent`}
                    title="Put a fix-these-errors prompt in the composer"
                    onClick={() => {
                      const draft = buildFixErrorsPrompt(file, items);
                      const current = readWorkingPage().prompt;
                      patchWorkingPage({
                        // Appended, not replaced: a draft the user is part-way through is theirs.
                        prompt: current.trim().length === 0 ? draft : `${current}\n\n${draft}`,
                        error: null,
                      });
                    }}
                  />
                )}
              </div>
              {items.map((item, index) => (
                <button
                  key={`${file}:${String(item.line)}:${String(item.column)}:${String(index)}`}
                  type="button"
                  onClick={() => {
                    requestOpenFile(file, { line: item.line, column: item.column });
                  }}
                  className="flex w-full flex-row items-baseline gap-[7px] rounded-[5px] p-[2px_6px_2px_20px] text-left transition-colors duration-fast hover:bg-bg-2"
                >
                  {item.severity === "error" ? (
                    <CircleX
                      size={10}
                      strokeWidth={2.2}
                      className="shrink-0 text-del"
                      aria-hidden
                    />
                  ) : (
                    <TriangleAlert
                      size={10}
                      strokeWidth={2.2}
                      className="shrink-0 text-warn"
                      aria-hidden
                    />
                  )}
                  {/* §6.3: colour is never the only signal — the severity is a word for a screen reader. */}
                  <span className="sr-only">{`${item.severity}: `}</span>
                  <span className="shrink-0 font-mono text-[10px] text-text-3">
                    {`${String(item.line)}:${String(item.column)}`}
                  </span>
                  <span className="min-w-0 truncate font-ui text-[10.5px] text-text-2">
                    {item.message}
                  </span>
                  {item.code === undefined ? null : (
                    <span className="shrink-0 font-mono text-[9.5px] text-text-3">{item.code}</span>
                  )}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
