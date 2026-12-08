import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { SettingRow } from "@/components/ui/SettingsCard";
import {
  checkForUpdateDetailed,
  installUpdate,
  relaunchUpdate,
  updateError,
  type UpdateCheck,
} from "@/lib/auto-update";
import {
  updaterAcknowledgeRecovery,
  updaterStatus,
  type DesktopUpdaterStatus,
} from "@/lib/tauri-bridge";

export function UpdateBuildRow() {
  const [state, setState] = useState<DesktopUpdaterStatus | null>(null);
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [operation, setOperation] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    void updaterStatus().then((status) => {
      if (mounted) setState(status);
    });
    return () => {
      mounted = false;
    };
  }, []);

  async function act(label: string, action?: () => Promise<void>) {
    setOperation(label);
    setError(null);
    setCheck(null);
    try {
      await action?.();
    } catch (error) {
      setError(updateError(error, "The update action failed. Refresh the update status and try again."));
    } finally {
      setState(await updaterStatus());
      setOperation(null);
    }
  }

  const recovery = state?.recovery;
  const pending = check?.kind === "available" && state?.available ? check.update : null;
  const busy = operation !== null;
  const notice = updateNotice(state, check);

  return (
    <SettingRow
      title="Current build"
      description={`ZOC ${__APP_VERSION__}${state?.qualification ? " · Signed update qualification" : ""}`}
      status={
        <>
          <p role="status" className={`font-mono text-[10.5px] ${notice.warning ? "text-warn" : "text-add"}`}>
            {operation ?? notice.message}
          </p>
          {error && <p role="alert" className="font-mono text-[10.5px] text-warn">{error}</p>}
        </>
      }
      control={
        <>
          {pending && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void act("Installing update…", () => installUpdate(pending.checkId))}
            >
              Install and relaunch
            </Button>
          )}
          {recovery?.kind === "reviewRequired" && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void act("Saving recovery…", () => updaterAcknowledgeRecovery(recovery.id))}
            >
              I checked the package manager
            </Button>
          )}
          {recovery?.kind === "restartRequired" && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void act("Restarting Zoc AI…", relaunchUpdate)}
            >
              Restart Zoc AI
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            icon={RefreshCw}
            disabled={busy || state === null || (!state.available && recovery?.kind !== "busy")}
            onClick={() => {
              if (recovery?.kind === "busy") {
                void act("Refreshing update status…");
              } else {
                void act("Checking for updates…", async () => setCheck(await checkForUpdateDetailed()));
              }
            }}
          >
            {recovery?.kind === "busy" ? "Refresh update status" : "Check for updates"}
          </Button>
        </>
      }
    />
  );
}

function updateNotice(state: DesktopUpdaterStatus | null, check: UpdateCheck | null) {
  const recovery = state?.recovery;
  switch (recovery?.kind) {
    case "reviewRequired":
      return {
        warning: true,
        message: `The update to ${recovery.version} could not be confirmed. Wait for any installer to finish and check or repair the installation in your system package manager before acknowledging.`,
      };
    case "restartRequired":
      return { warning: false, message: `Version ${recovery.version} was installed. Restart Zoc AI to open it.` };
    default:
      break;
  }
  if (state === null) return { warning: false, message: "Reading update status…" };
  if (!state.available) return { warning: true, message: state.reason };
  if (check?.kind === "available") return { warning: false, message: `${check.update.version} is available.` };
  if (check?.kind === "current") return { warning: false, message: "Up to date." };
  if (check) return { warning: true, message: check.reason };
  if (recovery?.kind === "downloadInterrupted") {
    return {
      warning: true,
      message: `The download for ${recovery.version} was verified before the installation was interrupted. Check for updates to start again.`,
    };
  }
  if (recovery?.kind === "installed") return { warning: false, message: `Running the installed update ${recovery.version}.` };
  return { warning: false, message: null };
}
