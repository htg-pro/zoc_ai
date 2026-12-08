/**
 * The sidecar's own health, and the banner §11.1 asks for when it dies.
 *
 * `agent://status` is a real event channel — `onAgentStatus` in the bridge — and nothing in the rebuilt
 * shell listened to it. `lib/crash-recovery.ts` (the banner rule, the report summary, the clipboard
 * payload) was written, tested, and wired to nothing, so a crashed agent showed up as requests that
 * silently stopped working.
 *
 * ## The rule lives in the pure module
 *
 * `crashBannerFor(status, hadActiveRun)` decides what to show, including the auto-dismiss: a `running`
 * status clears the banner as a function of state rather than on a timer, so it cannot get stuck.
 * This store is the subscription and the two facts the rule needs — the latest status, and whether a run
 * was in flight when it changed.
 *
 * ## Why the crash report is fetched, not pushed
 *
 * The status event carries a *path* (`crash_report`), and the report itself is a file the supervisor
 * wrote. `agent_crash_reports` reads them newest-first, and the banner only needs one — so it is read
 * when the banner appears rather than kept in sync for a state that is normally absent.
 */

import { create } from "zustand";

import { crashBannerFor, NO_BANNER, type CrashBannerState } from "@/lib/crash-recovery";
import {
  agentCrashReports,
  agentStatus,
  onAgentStatus,
  type AgentStatus,
  type CrashReport,
} from "@/lib/tauri-bridge";

interface AgentHealthState {
  banner: CrashBannerState;
  /** The newest crash report, once the banner has asked for it. */
  report: CrashReport | null;
  dismissed: boolean;
}

const useAgentHealthStore = create<AgentHealthState>(() => ({
  banner: NO_BANNER,
  report: null,
  dismissed: false,
}));

export function useAgentHealth(): AgentHealthState {
  return useAgentHealthStore((state) => state);
}

export function dismissCrashBanner(): void {
  useAgentHealthStore.setState({ dismissed: true });
}

export function resetAgentHealth(): void {
  useAgentHealthStore.setState({ banner: NO_BANNER, report: null, dismissed: false }, true);
}

/** Fold one status event. Exported so a test can drive the rule without a Tauri event bus. */
export function publishAgentStatus(status: AgentStatus, hadActiveRun: boolean): void {
  const banner = crashBannerFor(status, hadActiveRun);
  useAgentHealthStore.setState((current) => ({
    banner,
    // A new crash is a new banner: a dismissal applies to the crash it was pressed on, not to the next.
    dismissed: banner.kind === current.banner.kind ? current.dismissed : false,
  }));
  if (banner.kind !== "crashed") return;
  void agentCrashReports()
    .then((reports) => {
      useAgentHealthStore.setState({ report: reports[0] ?? null });
    })
    .catch(() => {
      /* no report is a banner without a "copy report" button, not an error */
    });
}

/**
 * Subscribe for the life of the shell. Returns its own unsubscribe, and is safe to call twice —
 * StrictMode mounts every effect twice, and two listeners would fold every event twice.
 */
export function startAgentHealthFeed(hadActiveRun: () => boolean): () => void {
  let stop: (() => void) | null = null;
  let live = true;

  // The current status first: a window opened *after* the crash would otherwise show nothing until the
  // supervisor next changed state, which for a dead sidecar is never.
  void agentStatus().then((status) => {
    if (live && status !== null) publishAgentStatus(status, hadActiveRun());
  });

  void onAgentStatus((status) => {
    publishAgentStatus(status, hadActiveRun());
  }).then((off) => {
    if (live) stop = off;
    else off();
  });

  return () => {
    live = false;
    stop?.();
    stop = null;
  };
}
