import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useWorkingPage } from "@/screens/working-page-store";
import { RightPanel, type TreeRow } from "@/shell/RightPanel";
import { Sidebar, type SidebarProps } from "@/shell/Sidebar";
import { StatusBar } from "@/shell/StatusBar";
import { NoticeRegion } from "@/shell/NoticeRegion";

import { Titlebar, type TitlebarProps } from "@/shell/Titlebar";
import { WarnStrip } from "@/components/ui";
import { loadChanges, resetChanges } from "@/shell/changes-store";
import { loadSessions, resetSessions } from "@/shell/sessions-store";
import { resetProblems } from "@/shell/problems-store";
import { resetTasks } from "@/shell/tasks-store";
import { resetActivity } from "@/screens/activity-store";
import { goToScreen } from "@/screens/nav";
import {
  clearOpenFileRequest,
  requestOpenFile,
  setCurrentFile,
  useOpenFileRequest,
} from "@/shell/open-file";
import { loadTree, panelRows, refreshTree, toggleFolder, useTree } from "@/shell/tree-store";
import { useLayout } from "@/shell/layout";
import { useViewport } from "@/lib/use-viewport";
import {
  loadMissingModel,
  startRuntimeFeed,
  useMissingModel,
  useEngineStatus,
} from "@/shell/runtime";
import { dismissCrashBanner, startAgentHealthFeed, useAgentHealth } from "@/shell/agent-health";
import { copyText } from "@/lib/clipboard";
import { formatReportForClipboard } from "@/lib/crash-recovery";
import { currentViewerContext } from "@/lib/viewer-context";
import { isTauri } from "@/lib/tauri-bridge";
import { isLive, readAgentChat } from "@/screens/agent-chat-store";
import { workspaceRelative } from "@/lib/paths";
import type { DocumentLocation } from "@/features/editor/document-buffers/store";

/* AppShell — 01-shell.md §1.1. Five chrome regions around one centre column.
 *
 * ## The export's vertical arithmetic does not survive the status bar
 *
 * Every drawn frame is 1000px of titlebar 40 + body 960 and contains **no status
 * bar**: the dock is authored `absolute top-[722px] h-[237.5px]`, which bottoms out
 * at exactly 960. §1.2's 26px bar is real, so with it the body is 1000 − 40 − 26 =
 * 934 and the dock's top moves to 696. Hard-coding the export's 722 or 960 would
 * encode "no status bar" and put the dock 26px under the window.
 *
 * So nothing here is positioned. Titlebar, dock and bar are `shrink-0` rows and the
 * centre column is `flex-1`; the reflow §1.1's acceptance list asks for falls out of
 * that, and `min-h-0` is what stops a long transcript pushing the dock off-screen
 * instead of scrolling.
 *
 * ## The dock is 1018px wide, not 1600
 *
 * `w-[1018px]` = 1600 − 252 sidebar − 330 right panel. It belongs to the centre
 * column, so the right panel runs the body's full height beside it — which is also
 * why closing the right panel widens the terminal.
 */

/* §6.4's "Startup" again, from the shell's side: the read-only viewer and the terminal dock are both
 * conditional, and the dock drags xterm in with it. Lazy, so a window that opens on Overview pays for
 * neither. The dock's fallback keeps its 238px so the reflow happens once, not twice. */
const CodePopup = lazy(() =>
  import("@/components/CodePopup").then((m) => ({ default: m.CodePopup })),
);

const TerminalDock = lazy(() =>
  import("@/shell/TerminalDock").then((m) => ({ default: m.TerminalDock })),
);

export interface AppShellProps {
  /** The active screen. 02-main-screens.md's seven screens are all this one slot. */
  children: React.ReactNode;
  /** Titlebar breadcrumb — "New Session · Archivezip" as drawn. */
  crumb?: string;
  titlebar?: Omit<TitlebarProps, "crumb">;
  /**
   * The sidebar's own props, forwarded.
   *
   * `Sidebar` already models which region is active and what "New" does; it just had
   * nobody to tell it, so every prop defaulted. Threading three optionals through is
   * what lets `App.tsx` own navigation without the shell knowing what a screen is —
   * and leaving them optional keeps every existing mount, and its test, unchanged.
   */
  view?: SidebarProps["view"];
  onNavigate?: SidebarProps["onNavigate"];
  onNew?: SidebarProps["onNew"];
  /** A run in the sidebar was clicked. `App` opens it in §2.3, which is the only destination it has. */
  onSelectSession?: SidebarProps["onSelect"];
}

export function AppShell({
  children,
  crumb = "New Session · Archivezip",
  titlebar,
  view,
  onNavigate,
  onNew,
  onSelectSession,
}: AppShellProps) {
  const rightPanelOpen = useLayout((s) => s.rightPanelOpen);
  const terminalOpen = useLayout((s) => s.terminalOpen);
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const previousWorkspaceRoot = useRef(workspaceRoot);
  /* The tree is `shell/tree-store` now, for two reasons. The chevrons in the right panel had nothing to
   * write to — this component flattened every folder as `expanded: true` — and the composer's
   * `@`-mention popover needs the same file list, which is one `fs_list_dir` walk rather than two. */
  const treeState = useTree();
  const tree = useMemo(() => panelRows(treeState), [treeState]);
  const [openFile, setOpenFile] = useState<TreeRow | null>(null);
  const [openLocation, setOpenLocation] = useState<DocumentLocation | undefined>();
  const [openLocationNonce, setOpenLocationNonce] = useState(0);
  const selectFile = (file: TreeRow) => {
    setOpenLocation(undefined);
    setOpenFile(file);
  };
  const missingModel = useMissingModel();
  const engine = useEngineStatus();
  /* The strip's own load, which used to be `void loadMissingModel(...)` — every message Desktop_Core
   * builds for a failed load (a missing .gguf, a port another process holds, a spawn that could not
   * find the engine, the readiness deadline, a residency that will not fit) was discarded, so the
   * only symptom of any of them was a button that appeared to do nothing. `store.ts`'s picker path
   * has always kept its error; this is the same contract for the strip. */
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // The 1Hz sampler is idempotent and returns its own stop, so StrictMode's double
  // mount does not double the interval — that is what keeps §1.2's 60s soak flat.
  useEffect(() => startRuntimeFeed(), []);

  /* §11.1's crash banner. `agent://status` was a live channel with no listener, so a sidecar that died
   * showed up as requests that quietly stopped working. `hadActiveRun` is read at event time rather than
   * captured, because "was a run streaming when it crashed" is only knowable then — and it is what
   * decides whether a retry is offered. */
  /* Constant for the life of the window: it is a function of the URL this bundle was opened with, and a
   * viewer never navigates into being the host. */
  const viewer = currentViewerContext();
  const desktop = isTauri();
  const health = useAgentHealth();
  useEffect(() => startAgentHealthFeed(() => isLive(readAgentChat())), []);

  /* Adaptive layout, from `lib/use-viewport`: 252 + 330 of chrome leaves nothing of the centre column on
   * a half-screen window, so the two side regions fold away when the window crosses their breakpoint.
   * Keyed on the boolean rather than the width, so it fires on the crossing and not on every resize
   * frame — a user who re-opens a panel at 900px keeps it open. Only ever collapses: expanding on the way
   * back would undo a choice the user made while narrow. */
  const viewport = useViewport();
  useEffect(() => {
    if (viewport.hideSide && !useLayout.getState().sidebarCollapsed) {
      useLayout.getState().toggleSidebar();
    }
  }, [viewport.hideSide]);
  useEffect(() => {
    if (viewport.hideRight && useLayout.getState().rightPanelOpen) {
      useLayout.getState().toggleRightPanel();
    }
  }, [viewport.hideRight]);

  useEffect(() => {
    if (previousWorkspaceRoot.current !== workspaceRoot) {
      previousWorkspaceRoot.current = workspaceRoot;
      setOpenFile(null);
      setOpenLocation(undefined);
      setCurrentFile(null);
      clearOpenFileRequest();
      resetProblems();
      resetTasks();
      resetActivity();
      resetChanges();
      resetSessions();
    }
    void loadTree(workspaceRoot);
  }, [workspaceRoot]);

  /* The `@`-mention popover offers the symbols of the file the viewer has open, and this is the one
   * place that knows which that is. */
  useEffect(() => {
    setCurrentFile(openFile?.id ?? null);
  }, [openFile]);

  /* The Changes tab's own read. Keyed on the workspace root for the reason the tree is: `git_status`
   * resolves against Desktop_Core's current root, so a switch has to re-ask rather than keep the previous
   * project's file list. Deliberately not polled — a run's changes arrive with the run, and the panel's
   * Refresh is the manual path. */
  useEffect(() => {
    if (desktop) void loadChanges();
    // The sidebar's run list is workspace-scoped for the same reason: the diary lives in the workspace.
    void loadSessions(workspaceRoot);
  }, [workspaceRoot, desktop]);

  /* 06-polish.md §6.2's Files group asks the shell to open a path it found itself.
   *
   * Matched against the tree first so the popup gets the row it already knows — name, depth and kind are
   * what the header and the ⌘P picker read. A path the tree does not carry (a file below the 8-level walk,
   * or one that changed since the last refresh) is still opened, from a row built out of the path itself:
   * refusing would make the palette's own search results unopenable. */
  const openRequest = useOpenFileRequest();
  useEffect(() => {
    if (openRequest === null) return;
    const requestedPath = workspaceRelative(openRequest.path, workspaceRoot);
    const known = tree.find(
      (row) => row.kind === "file" && workspaceRelative(row.id, workspaceRoot) === requestedPath,
    );
    setOpenLocation(openRequest.location);
    setOpenLocationNonce(openRequest.nonce);
    setOpenFile(
      known ?? {
        id: openRequest.path,
        name: openRequest.path.split(/[/\\]/).filter(Boolean).pop() ?? openRequest.path,
        depth: 0,
        kind: "file",
      },
    );
    clearOpenFileRequest();
  }, [openRequest, tree, workspaceRoot]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg-1">
      {/* 06-polish.md §6.2: "Skip-to-content link at the top of AppShell." Visually hidden until it
          takes focus, which is the only state it needs to be visible in — the first Tab of a fresh
          window lands here rather than walking the sidebar's session list. */}
      <a
        href="#zoc-main"
        className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:left-2 focus-visible:top-2 focus-visible:z-50 focus-visible:rounded-chip focus-visible:border focus-visible:border-accent focus-visible:bg-bg-2 focus-visible:px-3 focus-visible:py-1.5 focus-visible:font-ui focus-visible:text-[11.5px] focus-visible:text-text-0"
      >
        Skip to content
      </a>
      <Titlebar crumb={crumb} {...titlebar} />
      <div className="flex min-h-0 w-full flex-1 flex-row overflow-hidden">
        <Sidebar view={view} onNavigate={onNavigate} onNew={onNew} onSelect={onSelectSession} />

        <main
          id="zoc-main"
          tabIndex={-1}
          className="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden"
        >
          {/* 06-polish.md §6.1's fourth state, at the top of the centre column so it covers every screen:
              "No model is loaded." + a ghost action that loads the configured one. `useMissingModel`
              reads the supervisor's resident id, so this disappears the moment the load lands — and the
              composers' send controls read the same predicate. */}
          {/* R1.3/R1.4's read-only gate. `share.rs` serves this same bundle publicly and gates every byte
              of live data on the token, so a viewer window that drew the full shell would be offering
              write actions the server refuses. `currentViewerContext` is the determination — a token in
              the URL and not the desktop shell — and it was written with no reader. */}
          {viewer.readOnly ? (
            <WarnStrip
              message={`Watching a shared session on ${viewer.host ?? "another machine"} — read only. Nothing you do here can change that workspace.`}
            />
          ) : null}
          {/* Above the model strip: a dead agent is the reason a model cannot load, so it reads first. */}
          {health.banner.kind === null || health.dismissed ? null : (
            <WarnStrip
              message={
                health.banner.detail === null
                  ? health.banner.message
                  : `${health.banner.message} ${health.banner.detail}`
              }
              action={
                health.report === null
                  ? { label: "Dismiss", onClick: dismissCrashBanner }
                  : {
                      // Local, never an upload — §11.1's "no network call — privacy first". The user
                      // reads the log tail before it leaves the machine.
                      label: "Copy report",
                      onClick: () => {
                        const report = health.report;
                        if (report !== null) void copyText(formatReportForClipboard(report));
                      },
                    }
              }
            />
          )}
          {missingModel === null ? null : (
            <div
              aria-label="Local model status"
              data-model-id={missingModel.id}
              data-model-state={
                loading ? "starting" : (engine?.state ?? (engine?.running ? "ready" : "stopped"))
              }
              data-model-endpoint={engine?.running ? (engine.base_url ?? "") : ""}
            >
              <WarnStrip
                message={
                  loading
                    ? `Loading ${missingModel.name}…`
                    : (loadError ?? engine?.last_error ?? "No model is loaded.")
                }
                action={
                  loading
                    ? undefined
                    : {
                        label: `Load ${missingModel.name}`,
                        onClick: () => {
                          setLoadError(null);
                          setLoading(true);
                          loadMissingModel(missingModel)
                            // A load reports failure two ways and both were dropped. Desktop_Core
                            // rejects; the browser-preview fallback in `tauri-bridge` *resolves* with a
                            // `last_error` and `running: false`, because there is no shell to reject on
                            // its behalf. Reading only the rejection would leave the preview showing
                            // "No model is loaded." again with no reason for it.
                            .then((status) => {
                              if (
                                status !== null &&
                                !status.running &&
                                status.last_error !== null
                              ) {
                                setLoadError(status.last_error);
                              }
                            })
                            .catch((cause: unknown) => {
                              setLoadError(cause instanceof Error ? cause.message : String(cause));
                            })
                            .finally(() => {
                              setLoading(false);
                            });
                        },
                      }
                }
              />
            </div>
          )}
          <NoticeRegion />
          <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
          {/* Two of the three drawn instances author the dock `absolute
              top-[722px]`, so the transcript scrolls *under* it. In flow instead:
              §1.1's acceptance asks that toggling it reflow, and an overlay would
              hide the last 238px of whatever is above it. */}
          {terminalOpen && !viewer.readOnly ? (
            <Suspense
              fallback={<div className="h-dock w-full shrink-0 border-t border-border bg-bg-1" />}
            >
              <TerminalDock />
            </Suspense>
          ) : null}
        </main>
        {rightPanelOpen ? (
          <RightPanel
            tree={tree}
            treeLoading={treeState.loading}
            treeError={treeState.error}
            anchoredId={openFile?.id}
            onOpenFile={selectFile}
            onToggleFolder={(row) => {
              toggleFolder(row.id);
            }}
            onRefresh={() => {
              void refreshTree();
            }}
            workspaceRoot={workspaceRoot}
            /* Both were unwired. A changed file opens in the read-only viewer — the same popup the Files tab
             * opens, which is what the panel already has a mount for; and Diff goes to §2.4, the screen whose
             * whole job is the review this panel is a summary of. */
            onSelectChange={(file) => {
              requestOpenFile(file.path.length === 0 ? file.name : `${file.path}/${file.name}`);
            }}
            onOpenDiff={() => goToScreen("review")}
          />
        ) : null}
      </div>
      <StatusBar />
      {workspaceRoot && openFile ? (
        <Suspense fallback={null}>
          <CodePopup
            mode="file"
            open
            workspaceRoot={workspaceRoot}
            file={openFile}
            files={tree}
            onSelectFile={selectFile}
            location={openLocation}
            locationNonce={openLocationNonce}
            readOnly={viewer.readOnly || !desktop}
            onOpenChange={(open) => {
              if (!open) setOpenFile(null);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
