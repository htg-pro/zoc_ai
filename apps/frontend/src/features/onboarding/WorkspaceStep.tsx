/**
 * §3.6 Workspace — "Point it at a repo".
 *
 * ## Three of the repo card's figures have no producer
 *
 * The export's card reads "1,284 files · 3 packages · pnpm workspace". {@link RepoDetection} holds
 * what a real detection pass produced — `git status`' branch and cleanliness, plus the top-level
 * marker scan `detectStack` does — and `store.ts` explains why it stops there: a recursive walk is
 * several seconds of I/O on the one step whose promise is that the folder is only *read*. So the card
 * draws the branch, the working-tree verdict and the stack chips, and no file count.
 *
 * ## `git init` is described, not offered
 *
 * §3.6 asks for "an info line offering `git init`" on a non-repo folder. `tauri-bridge` exposes
 * fifteen git commands and no init, so a button here would be a dead control. The line says what a
 * repo would buy instead, and the worktree toggle goes disabled — which is the honest version of the
 * same information.
 *
 * ## RECENT FOLDERS is one row at most
 *
 * The only producer is Desktop_Core's persisted `workspace_root`. Read here rather than through the
 * store's `recents`, because it is a reading of the config file and not one of the flow's decisions.
 * The export's "2 days ago" stamps are absent: nothing records when a folder was last opened.
 */

import { ArrowUpRight, Folder, FolderGit2 } from "lucide-react";
import { useEffect, useState } from "react";

import { Button, Chip, SettingRow, Skeleton, Toggle } from "@/components/ui";
import { desktopConfigGet, FIXED_BROWSER_WORKSPACE, pickDirectory } from "@/lib/tauri-bridge";
import { cn } from "@/lib/utils";

import { OnboardingBar, StepLayout } from "./OnboardingChrome";
import { useOnboarding } from "./store";

export interface WorkspaceStepProps {
  onContinue: () => void;
  onBack: () => void;
  onSkip: () => void;
  browser?: boolean;
}

export function WorkspaceStep({ onContinue, onBack, onSkip, browser = false }: WorkspaceStepProps) {
  const {
    workspacePath,
    repo,
    repoState,
    workspaceError,
    worktreePerSession,
    setWorktreePerSession,
    chooseWorkspace,
  } = useOnboarding();

  const [recents, setRecents] = useState<readonly string[]>([]);
  useEffect(() => {
    let live = true;
    void desktopConfigGet().then((config) => {
      if (!live) return;
      const root = config?.workspace_root ?? null;
      setRecents(root === null ? [] : [root]);
      const state = useOnboarding.getState();
      const initial = browser ? root : state.workspacePath || null;
      if (initial && (state.repoState === "idle" || initial !== state.workspacePath))
        void chooseWorkspace(initial);
    });
    return () => {
      live = false;
    };
  }, [browser, chooseWorkspace]);

  const browse = async () => {
    const picked = await pickDirectory(workspacePath || undefined);
    if (picked !== null) await chooseWorkspace(picked);
  };

  const notARepo = repoState === "ready" && repo !== null && !repo.isRepo;

  return (
    <>
      <OnboardingBar step="workspace" onBack={onBack} onSkip={onSkip} />
      <StepLayout
        icon={FolderGit2}
        title="Point it at a repo"
        sub="ZOC reads the folder locally. Nothing is indexed off-device."
        onSubmit={onContinue}
        cta={
          <Button
            type="submit"
            disabled={!workspacePath || repoState === "detecting" || repoState === "error"}
          >
            Continue
          </Button>
        }
      >
        <div className="flex h-[47px] w-[900px] max-w-full shrink-0 flex-row items-center gap-3 rounded-card border border-border bg-bg-1 px-4">
          <Folder size={16} strokeWidth={1.8} className="shrink-0 text-text-3" aria-hidden />
          <PathText
            path={workspacePath}
            className="min-w-0 flex-1 font-mono text-[12px] text-text-1"
            placeholder="No folder chosen yet"
          />
          {!browser ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={repoState === "detecting"}
              onClick={() => void browse()}
            >
              Browse…
            </Button>
          ) : null}
        </div>
        {browser ? <p className="text-[12px] text-text-2">{FIXED_BROWSER_WORKSPACE}</p> : null}
        {workspaceError ? (
          <div role="alert" className="flex items-center gap-2 text-[12px] text-del">
            {workspaceError}
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void chooseWorkspace(workspacePath)}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {repoState === "detecting" ? (
          <Skeleton className="h-[180px] w-[900px] max-w-full shrink-0" />
        ) : repo === null ? null : (
          <div className="flex h-fit w-[900px] max-w-full shrink-0 flex-col gap-1 rounded-card border border-border bg-bg-1 px-5 py-4">
            <div className="flex flex-row items-center gap-2.5">
              <span className="min-w-0 truncate font-ui text-[13px] font-medium text-text-0">
                {folderName(workspacePath)}
              </span>
              {repo.branch === null ? null : (
                <Chip size="sm" tone="accent">
                  {repo.branch}
                </Chip>
              )}
              {repo.clean === null ? null : (
                <span className="shrink-0 font-mono text-[11px] text-text-3">
                  {repo.clean ? "working tree clean" : "uncommitted changes"}
                </span>
              )}
            </div>

            <div className="flex flex-row flex-wrap items-center gap-1.5 pt-1.5">
              <span className="shrink-0 pr-1 font-ui text-[11px] text-text-3">detected</span>
              {repo.stack.length === 0 ? (
                <span className="font-ui text-[11px] text-text-3">
                  nothing recognisable at the top level
                </span>
              ) : (
                repo.stack.map((label) => (
                  <Chip key={label} size="sm">
                    {label}
                  </Chip>
                ))
              )}
            </div>

            {notARepo && !browser ? (
              <p className="pt-2 font-ui text-[11px] leading-[1.5] text-warn">
                This folder is not a git repository. ZOC still reads and edits it, but per-session
                worktrees need one — run <span className="font-mono">git init</span> in a terminal
                and come back.
              </p>
            ) : null}

            <div className="my-2 h-px w-full shrink-0 bg-border" />

            <SettingRow
              title="Create a git worktree per session"
              description={
                browser
                  ? "Git worktrees require the desktop app."
                  : notARepo
                    ? "Unavailable — this folder has no git repository to branch from."
                    : "Runs stay isolated; your checkout is never touched."
              }
              control={(ids) => (
                <Toggle
                  checked={worktreePerSession && !notARepo && !browser}
                  disabled={notARepo || browser}
                  onCheckedChange={setWorktreePerSession}
                  aria-labelledby={ids.titleId}
                  aria-describedby={ids.descriptionId}
                />
              )}
            />
            <p className="px-2 py-2 text-[11.5px] text-text-2">
              Sessions build their search index when needed. The index follows the workspace’s
              ignore rules.
            </p>
          </div>
        )}

        {browser || recents.length === 0 ? null : (
          <div className="flex h-fit w-[900px] max-w-full shrink-0 flex-col gap-1">
            <span className="font-ui text-[12px] font-medium uppercase tracking-[0.06em] text-text-3">
              Recent folders
            </span>
            {recents.map((path) => (
              <button
                key={path}
                type="button"
                disabled={repoState === "detecting"}
                onClick={() => void chooseWorkspace(path)}
                className="group flex h-[29px] flex-row items-center gap-2 rounded-control px-2 text-left transition-colors duration-fast ease-out hover:bg-bg-2"
              >
                <PathText
                  path={path}
                  className="min-w-0 flex-1 font-mono text-[11px] text-text-2"
                  placeholder=""
                />
                <ArrowUpRight
                  size={13}
                  strokeWidth={1.9}
                  aria-hidden
                  className="shrink-0 text-text-3 opacity-0 transition-opacity duration-fast ease-out group-hover:opacity-100"
                />
              </button>
            ))}
          </div>
        )}
      </StepLayout>
    </>
  );
}

/**
 * A path that ellipsises on the *left*, so the folder you chose stays readable.
 *
 * `dir="rtl"` is what does it — the platform's own overflow logic then clips the start of the line.
 * The U+200E prefix stops bidi reordering from walking the leading `/` to the far end, which is the
 * one thing this trick gets wrong without it.
 */
function PathText({
  path,
  className,
  placeholder,
}: {
  path: string;
  className?: string;
  placeholder: string;
}) {
  if (path === "") {
    return <span className={cn(className, "text-text-3")}>{placeholder}</span>;
  }
  return (
    <span dir="rtl" className={cn("truncate text-left", className)} title={path}>
      {"‎"}
      {path}
    </span>
  );
}

function folderName(path: string): string {
  const parts = path.split(/[/\\]/u).filter(Boolean);
  return parts.at(-1) ?? path;
}
