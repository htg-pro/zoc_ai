/**
 * Settings → Git & Worktrees — 05-settings-pages.md §5.11, frame `png/26-settings-git-worktrees.png`.
 *
 * ## What is a read, what is a write, and what is neither
 *
 * | Row | Producer |
 * |---|---|
 * | Default branch | `git_branches` — the repository's actual branch list, with the checked-out one marked |
 * | Worktree location | `worktree_create`'s own layout, reported rather than configured |
 * | Co-author trailer | `provenance_commit_trailer`, which is what a real commit gets |
 * | Auto-fetch on focus | **none** — Desktop_Core exposes pull and push, and no fetch |
 * | Commit signing | **none** — `git_commit` shells the repo's own config; signing is `commit.gpgsign` there |
 * | Worktree policy rows | **none here** — Agent_Runtime creates the worktree per Run and takes no policy |
 * | Pre-commit hooks, PR template | **none here** — `git_commit` shells out so the repo's own hooks run, and Settings → Hooks covers tool-call hooks; there is no PR path in this build |
 *
 * §5.11's guard rail — "refuse to enable 'Push branch after commit' while the default branch is checked
 * out, and say why in an inline warn line" — is implemented on the one row that *is* live enough to
 * carry it: the branch read tells us what is checked out, so the warn line is a fact about this
 * repository rather than a generic caution.
 */

import { useEffect, useState } from "react";

import { Pill, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { gitBranches, provenanceCommitTrailer, type GitBranchInfo } from "@/lib/tauri-bridge";
import { useWorkingPage } from "@/screens/working-page-store";
import { NEW_SESSION_WORKTREE_KEY, setSetting } from "@/lib/settings";
import { useBoolSetting } from "@/lib/use-setting";

import { SettingsPage } from "../SettingsPage";

/** The branches Git itself protects by convention, and §5.11's own example. */
const PROTECTED = new Set(["main", "master"]);

export function GitWorktreesPage() {
  const { workspaceRoot, isolationUnavailable } = useWorkingPage();
  const newSessionWorktree = useBoolSetting(NEW_SESSION_WORKTREE_KEY);
  const [branches, setBranches] = useState<GitBranchInfo[] | null>(null);
  const [trailer, setTrailer] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void gitBranches()
      .then((next) => {
        if (live) setBranches(next);
      })
      .catch(() => {
        if (live) setBranches([]);
      });
    /* The trailer is per-Run, and this page has no Run — so it is asked for a well-known id purely to
     * show the *shape* the commit gets. A failure means the provenance store has nothing for it, which
     * is the ordinary case here and not an error worth drawing. */
    void provenanceCommitTrailer("settings-preview")
      .then((result) => {
        if (live) setTrailer(result.trailer);
      })
      .catch(() => {
        if (live) setTrailer(null);
      });
    return () => {
      live = false;
    };
  }, [workspaceRoot]);

  const current = branches?.find((branch) => branch.current) ?? null;
  const onProtected = current !== null && PROTECTED.has(current.name);

  return (
    <SettingsPage title="Git & Worktrees">
      <Section title="Repository">
        <SettingsCard>
          <SettingRow
            title="Default branch"
            description={
              branches === null
                ? "Reading the branch list…"
                : branches.length === 0
                  ? "No Git repository is open, so there are no branches to choose from."
                  : "The branch new work is cut from. This is the repository's own list."
            }
            control={
              <>
                <span className="font-mono text-[11px] text-text-1">
                  {current?.name ?? MISSING}
                </span>
                {onProtected ? <Pill size="sm">checked out</Pill> : null}
              </>
            }
          />
          <SettingRow
            title="Auto-fetch on window focus"
            description="Desktop_Core exposes pull and push; there is no fetch command to run on focus."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="A fetch would need a git_fetch command in Desktop_Core."
                aria-label="Auto-fetch on window focus"
              />
            }
          />
          <SettingRow
            title="Commit signing"
            description="Handled by this repository's own commit.gpgsign; git_commit shells out and inherits it."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="Set commit.gpgsign in the repository or your global Git config — a copy here could disagree with it."
                aria-label="Commit signing"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Worktrees">
        <SettingsCard>
          <SettingRow
            title="New Agent sessions"
            description={isolationUnavailable ?? "Create a worktree for each new Agent session in this workspace."}
            disabled={!workspaceRoot || !!isolationUnavailable}
            control={(ids) => (
              <Toggle
                checked={!!workspaceRoot && !isolationUnavailable && newSessionWorktree}
                disabled={!workspaceRoot || !!isolationUnavailable}
                aria-labelledby={ids.titleId}
                aria-describedby={ids.descriptionId}
                onCheckedChange={(value) => setSetting("workspace", NEW_SESSION_WORKTREE_KEY, value)}
              />
            )}
          />
          <SettingRow
            title="Worktree location"
            description="Isolated checkouts are stored inside the selected repository."
            control={<span className="font-mono text-[11px] text-text-2">.zoc/worktrees</span>}
          />
          <SettingRow
            title="Coding task isolation"
            description="Each writing task starts in its own worktree. Continuing the task reopens that worktree."
            disabled
            control={
              <Toggle
                checked
                disabled
                title="Writing tasks require a separate worktree."
                aria-label="Coding task isolation"
              />
            }
          />
          <SettingRow
            title="Base ref for new worktrees"
            description="New worktrees start from the repository’s current commit."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">current HEAD</span>}
          />
          <SettingRow
            title="Worktree retention"
            description="The checkout and its edits stay on disk after a run ends so you can review or continue the task."
            control={<span className="font-mono text-[11px] text-text-3">retained</span>}
          />
        </SettingsCard>
      </Section>

      <Section title="Commits & pull requests">
        <SettingsCard>
          <SettingRow
            title="Co-author trailer"
            description={
              trailer === null
                ? "Added by provenance_commit_trailer when a Run's commit is written. No preview is available without a Run."
                : "Added to every commit a Run writes. This is the exact line:"
            }
            status={
              trailer === null ? null : (
                <p className="font-mono text-[10.5px] text-text-2">{trailer}</p>
              )
            }
            control={
              <Toggle
                checked
                disabled
                title="Provenance attribution is part of the apply record, not a preference — the trailer is how a commit says which Run made it."
                aria-label="Co-author trailer"
              />
            }
          />
          <SettingRow
            title="Push branch after commit"
            description={
              onProtected
                ? `Refused while ${current?.name ?? "the default branch"} is checked out.`
                : "Pushes the Run's branch once its commit lands."
            }
            disabled
            status={
              onProtected ? (
                <p role="alert" className="font-ui text-[10.5px] text-warn">
                  {`${current?.name ?? "This branch"} is the branch everyone shares — a Run that pushed
                  straight to it would skip the review this app is built around.`}
                </p>
              ) : null
            }
            control={
              <Toggle
                checked={false}
                disabled
                title={
                  onProtected
                    ? "Check out a working branch first."
                    : "Pushing after a commit needs the runtime to call git_push at the end of a Run; nothing does yet."
                }
                aria-label="Push branch after commit"
              />
            }
          />
          <SettingRow
            title="Run pre-commit hooks"
            description="git_commit shells out, so the repository's own hooks run. There is nothing here to switch."
            disabled
            control={
              <Toggle
                checked
                disabled
                title="Hooks are the repository's; --no-verify is not passed."
                aria-label="Run pre-commit hooks"
              />
            }
          />
          <SettingRow
            title="Pull request template"
            description="Enter and review the description in the Git panel before publishing to GitHub."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
