/**
 * Settings → General — 05-settings-pages.md §5.1, frame `png/05-settings-general.png`.
 *
 * ## What each row actually reads
 *
 * | Row | Producer |
 * |---|---|
 * | Default workspace | `desktop_config.workspace_root` — the folder Desktop_Core reopens |
 * | Current build | `__APP_VERSION__` and the native updater status |
 * | Model downloads | `model_catalog_disk_usage` |
 * | Launch at login | **none** — the desktop bundles no autostart integration |
 * | Restore last session | **none** — `resolveSessionIntent` exists but nothing calls it at boot |
 * | Update channel / auto-download | Stable releases and manual checking in General Settings |
 * | Interface language | **none** — the app ships no translations |
 * | Session history | Agent_Runtime's run store, which does not report its directory |
 *
 * "Default workspace" needed no new state: `set_workspace_root` already persists the choice to
 * `~/.zoc-studio/desktop.json` and `loadWorkingPage` reads it back at boot, which is precisely the
 * export's "opened when no folder is passed on the command line". A settings key beside it would have
 * been a second answer to a question the desktop already answers.
 *
 * The build line drops the export's "· Tauri 2.4.1 · llama.cpp v2.27.1 · built 2026-08-11". Three of
 * those four figures have no producer in this build, and a hardcoded version string is the kind of
 * fact that is wrong the moment a dependency moves.
 */

import { useEffect, useState } from "react";

import { Button, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { diskUsage, formatBytes } from "@/lib/model-catalog";
import { chooseWorkspace } from "@/screens/working-page-actions";
import { useWorkingPage } from "@/screens/working-page-store";
import { FIXED_BROWSER_WORKSPACE, isTauri } from "@/lib/tauri-bridge";
import { isLive, useAgentChat } from "@/screens/agent-chat-store";
import { routeFor } from "@/features/onboarding/steps";
import { useOnboarding } from "@/features/onboarding/store";

import { SettingsPage } from "../SettingsPage";
import { openSettings } from "../settingsNav";
import { UpdateBuildRow } from "./UpdateBuildRow";

export function GeneralPage() {
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const submitting = useWorkingPage().submitting;
  const runLive = isLive(useAgentChat());
  const desktop = isTauri();
  const [downloadBytes, setDownloadBytes] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    void diskUsage().then((bytes) => {
      if (live) setDownloadBytes(bytes);
    });
    return () => {
      live = false;
    };
  }, []);

  return (
    <SettingsPage title="General">
      <Section title="Startup">
        <SettingsCard>
          <SettingRow
            title="Launch ZOC at login"
            description="Start the agent host in the background when you sign in."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="Needs an OS autostart integration, which this build does not bundle."
                aria-label="Launch ZOC at login"
              />
            }
          />
          <SettingRow
            title="Restore last session"
            description="Reopen the workspace, chat and diff you had open."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="The workspace is already restored. Reopening the chat and diff needs a boot path that reads the last active session, which does not exist yet."
                aria-label="Restore last session"
              />
            }
          />
          <SettingRow
            title="Default workspace"
            description={
              desktop
                ? "Opened when no folder is passed on the command line."
                : FIXED_BROWSER_WORKSPACE
            }
            control={
              <>
                {/* `dir="rtl"` keeps the folder name visible when the path is long — the same trick
                    §3.6's path row uses. The U+200E stops the leading slash jumping to the end. */}
                <span
                  dir="rtl"
                  className="max-w-[280px] truncate text-left font-mono text-[11px] text-text-2"
                  title={workspaceRoot ?? undefined}
                >
                  {workspaceRoot === null ? MISSING : `‎${workspaceRoot}`}
                </span>
                {desktop ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      void chooseWorkspace();
                    }}
                  >
                    Browse…
                  </Button>
                ) : null}
              </>
            }
          />
          <SettingRow
            title="Setup"
            description={
              runLive || submitting
                ? "Finish or stop the current run before restarting setup."
                : "Review your workspace, model, and approval settings."
            }
            control={
              <Button
                size="sm"
                variant="secondary"
                disabled={runLive || submitting}
                onClick={() => {
                  useOnboarding.getState().goTo("welcome");
                  window.location.hash = routeFor("welcome");
                }}
              >
                Run setup again
              </Button>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Updates">
        <SettingsCard>
          <SettingRow
            title="Update channel"
            description="Signed stable releases."
            disabled
            control={
              <span
                className="font-mono text-[11px] text-text-3"
                title="This build uses the stable channel."
              >
                Stable
              </span>
            }
          />
          <SettingRow
            title="Download updates automatically"
            description="Check for updates and choose when to install them."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="Installation starts from the Current build row."
                aria-label="Download updates automatically"
              />
            }
          />
          <UpdateBuildRow />
        </SettingsCard>
      </Section>

      <Section title="Language & region">
        <SettingsCard>
          <SettingRow
            title="Interface language"
            description="Restart required for a full relabel."
            disabled
            control={
              <span
                className="font-mono text-[11px] text-text-3"
                title="The app ships one language; a picker here would offer translations that do not exist."
              >
                English (US)
              </span>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Data">
        <SettingsCard>
          <SettingRow
            title="Session history"
            description="Transcripts, diffs and tool logs are kept on this machine only."
            control={
              <span
                className="font-mono text-[11px] text-text-3"
                title="Agent_Runtime's run store owns the location and does not report it."
              >
                {MISSING}
              </span>
            }
          />
          <SettingRow
            title="Model downloads"
            description="Storage used by complete and partial downloads."
            control={
              <>
                <span className="font-mono text-[11px] text-text-3">
                  {downloadBytes === null ? MISSING : formatBytes(downloadBytes)}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => openSettings("model-defaults")}
                >
                  Manage models
                </Button>
              </>
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
