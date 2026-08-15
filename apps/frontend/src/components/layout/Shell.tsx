import { useCallback } from "react";
import { Group, Panel, Separator, type Layout } from "react-resizable-panels";
import { ActivityBar } from "./ActivityBar";
import { TopBar } from "./TopBar";
import { SidePanel } from "./SidePanel";
import { BottomDock } from "./BottomDock";
import { StatusBar } from "./StatusBar";
import { EditorArea } from "@/features/editor/EditorArea";
import { OverlayEditor } from "@/features/editor/OverlayEditor";
import { AssistantView } from "@/features/chat/AssistantView";
import { ChatPanelHost } from "@/features/chat/ChatPanelHost";
import { SessionsView } from "@/features/sessions/SessionsView";
import { SettingsView } from "@/features/settings/SettingsView";
import { UpdateBanner } from "@/features/settings/UpdateBanner";
import { DiffReviewView } from "@/features/diff/DiffReviewView";
import { ShowcaseView } from "@/features/showcase/ShowcaseView";
import { CommandPalette } from "@/features/palette/CommandPalette";
import { useApp } from "@/lib/store";
import { useGlobalShortcuts } from "@/lib/key-bindings";
import { useViewport } from "@/lib/use-viewport";
import {
  DOCK_MAX_HEIGHT_RATIO,
  DOCK_MIN_HEIGHT,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
} from "@/lib/layout";
import { Toaster } from "@/components/ui/toast";

const HANDLE_H = "h-full w-[3px] bg-transparent transition-colors hover:bg-primary/40";
const HANDLE_V = "h-[3px] w-full bg-transparent transition-colors hover:bg-primary/40";

// Panel size bounds (single source of truth in lib/layout). Side panels
// (Explorer/Agent) clamp to [180, 600]px; the dock to [120px, 80%] (R12.7).
const PANEL_MIN = `${PANEL_MIN_WIDTH}px`;
const PANEL_MAX = `${PANEL_MAX_WIDTH}px`;
const DOCK_MIN = `${DOCK_MIN_HEIGHT}px`;
const DOCK_MAX = `${Math.round(DOCK_MAX_HEIGHT_RATIO * 100)}%`;

function pct(value: number): string {
  return `${value}%`;
}

export function Shell() {
  useGlobalShortcuts();
  const layout = useApp((s) => s.layout);
  const mainView = useApp((s) => s.mainView);
  const setLayoutSizes = useApp((s) => s.setLayoutSizes);
  const vp = useViewport();

  // Panels are sized as percentages of the window (resolution-adaptive) and
  // collapse automatically on narrow windows. The center editor stays mounted
  // across toggles so its scroll/cursor state is preserved.
  // The Assistant is a surface, not a pane in the workbench: the canvas gives `ch-01` one Session
  // rail and one column, and the Explorer beside it would be a second rail listing something else.
  // Its own rail replaces the side panel; the dock and the Explorer belong to the editor, which the
  // Activity bar's own entries switch to (UR13.1).
  // ponytail: the dock is hidden here rather than relocated. The canvas's `ch-02` puts Changes /
  // Terminal / Context in a right rail beside the column — build that when the run surface lands.
  const assistant = mainView === "chat";
  const showSide = layout.sidePanelOpen && !vp.hideSide && !assistant;
  // Never two chats. The Assistant view *is* `ChatPanelHost`, and a second instance on the same
  // Session would construct a second transport — two reconnects racing one stream (UR13.1).
  const showRight = layout.rightPanelOpen && !vp.hideRight && !assistant;
  const showBottom = layout.bottomDockOpen && !assistant;

  const handleHorizontal = useCallback(
    (l: Layout) => {
      const next: Partial<{ sidePanelSize: number; rightPanelSize: number }> = {};
      if (typeof l.side === "number") next.sidePanelSize = Math.round(l.side);
      if (typeof l.right === "number") next.rightPanelSize = Math.round(l.right);
      if (Object.keys(next).length > 0) setLayoutSizes(next);
    },
    [setLayoutSizes],
  );

  const handleVertical = useCallback(
    (l: Layout) => {
      if (typeof l.bottom === "number") {
        setLayoutSizes({ bottomDockSize: Math.round(l.bottom) });
      }
    },
    [setLayoutSizes],
  );

  return (
    <div className="flex h-dvh max-h-dvh min-h-0 w-screen min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <UpdateBanner />
      <TopBar />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <ActivityBar />
        <Group
          orientation="horizontal"
          className="min-h-0 min-w-0 flex-1"
          onLayoutChanged={handleHorizontal}
        >
          {showSide && (
            <>
              <Panel
                id="side"
                defaultSize={pct(layout.sidePanelSize)}
                minSize={PANEL_MIN}
                maxSize={PANEL_MAX}
                className="min-h-0 min-w-0 border-r border-border"
              >
                <SidePanel />
              </Panel>
              <Separator className={HANDLE_H} />
            </>
          )}
          <Panel id="center" minSize="480px" className="min-h-0 min-w-0">
            <Group
              orientation="vertical"
              className="h-full min-h-0 min-w-0"
              onLayoutChanged={handleVertical}
            >
              <Panel id="main" minSize="320px" className="min-h-0 min-w-0">
                <MainViewRenderer view={mainView} />
              </Panel>
              {showBottom && (
                <>
                  <Separator className={HANDLE_V} />
                  <Panel
                    id="bottom"
                    defaultSize={pct(layout.bottomDockSize)}
                    minSize={DOCK_MIN}
                    maxSize={DOCK_MAX}
                    className="min-h-0 min-w-0"
                  >
                    <BottomDock />
                  </Panel>
                </>
              )}
            </Group>
          </Panel>
          {showRight && (
            <>
              <Separator className={HANDLE_H} />
              <Panel
                id="right"
                defaultSize={pct(layout.rightPanelSize)}
                minSize={PANEL_MIN}
                maxSize={PANEL_MAX}
                className="min-h-0 min-w-0 border-l border-border"
              >
                <ChatPanelHost />
              </Panel>
            </>
          )}
        </Group>
      </div>
      <StatusBar />
      <CommandPalette />
      {/*
        The peek is mounted at the shell, not inside the editor view: floating over *whatever* the
        user was looking at is the requirement (UR5.1), and a host under `MainViewRenderer` could
        only ever float over one view. It renders nothing until `peekPath` is set.
      */}
      <OverlayEditor />
      <Toaster theme="dark" position="top-right" />
    </div>
  );
}

function MainViewRenderer({ view }: { view: string }) {
  switch (view) {
    case "chat":
      return <AssistantView />;
    case "settings":
      return <SettingsView />;
    case "sessions":
      return <SessionsView />;
    case "diff":
      return <DiffReviewView />;
    case "showcase":
      return <ShowcaseView />;
    case "editor":
    default:
      return <EditorArea />;
  }
}
