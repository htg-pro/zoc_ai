import {
  Activity,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Minus,
  PanelLeft,
  PanelRight,
  Play,
  Square,
  SquareTerminal,
  X,
} from "lucide-react";

import { IconButton } from "@/components/ui";
import { cn } from "@/lib/utils";
import { closeWindow, isTauri, minimizeWindow, toggleMaximizeWindow } from "@/lib/tauri-bridge";
import { currentViewerContext } from "@/lib/viewer-context";
import { chooseWorkspace } from "@/screens/working-page-actions";
import { useLayout } from "@/shell/layout";

/* Titlebar — 01-shell.md §1.1, measured from `app-screens.html` layers 33 / 2582
 * / 4418 / 7192 / 9588 (frames 02, 03, 04, 07, 16).
 *
 * All five frames are structurally identical; the only difference in the whole
 * region is the breadcrumb string. So the component takes one content prop and
 * reads its own toggles from the layout store.
 *
 * ## Where this departs from the export, and why
 *
 * The export's container is `[box-sizing:content-box] w-[1600px] p-[0px_8px]`,
 * which computes to a **1616px** border box — 16px wider than the 1600px frame it
 * sits in, so the close button would be clipped. The render disagrees with its
 * own classes: the close button's right edge lands at x=1592 (= 1600 − 8) and the
 * breadcrumb's centre at x=729, both of which are what a 1600px *border* box
 * produces. `box-border w-full` is therefore the faithful implementation, and the
 * content-box idiom is an export artifact (it recurs on Sidebar and RightPanel).
 *
 * ## Where the brief is wrong about this region
 *
 * §1.1 describes Left as "app mark + workspace breadcrumb, mono 11.5px, segments
 * clickable, `/` separators in text-3". The export holds three icon buttons and
 * no text — `grep -c "ZOC AI" app-screens.html` is 0 for the entire file, so
 * there is no app mark in the chrome at all. The breadcrumb lives in Center, in
 * `font-ui` not mono, as one text node in a uniform text-2 (separator included).
 * Following the brief here would ship a titlebar with no sidebar toggle and no
 * history nav, since it never mentions `panel-left` or the chevrons.
 */

export interface TitlebarProps {
  /** The breadcrumb string. Frame 02 draws "New Session · Archivezip". */
  crumb: string;
  /**
   * What the breadcrumb does.
   *
   * Defaults to the folder picker, which is what the crumb's second segment *is* — 06-polish.md §6.2
   * binds the same action to ⌘⇧P. It stayed a plain `<div>` for a while because nothing was wired to
   * it; the picker was always the honest destination.
   */
  onCrumbClick?: () => void;
  /** View history. Absent ⇒ the chevron is disabled, which is the honest state. */
  onBack?: () => void;
  onForward?: () => void;
  /** Start a run. `play` has no drawn stop variant in any frame — see below. */
  onRun?: () => void;
  runBlocked?: string | null;
  onOpenActivity?: () => void;
}

export function Titlebar({
  crumb,
  onCrumbClick,
  onBack,
  onForward,
  onRun,
  runBlocked,
  onOpenActivity,
}: TitlebarProps) {
  const { rightPanelOpen, terminalOpen, toggleSidebar, toggleRightPanel, toggleTerminal } =
    useLayout();
  const desktop = isTauri();
  const readOnly = currentViewerContext().readOnly;

  return (
    <header
      // Tauri 2 propagates the drag region to children; the two button groups and
      // the breadcrumb opt out explicitly below.
      data-tauri-drag-region={desktop || undefined}
      onDoubleClick={desktop ? () => void toggleMaximizeWindow() : undefined}
      className="box-border flex h-titlebar w-full shrink-0 flex-row items-center gap-[6px] border-b border-border bg-bg-1 px-2"
    >
      {/* Left — 3 × 26 + 2 × 2 = 82px, x 8→90 */}
      <div data-tauri-drag-region="false" className="flex w-fit items-center gap-[2px]">
        <IconButton icon={PanelLeft} label="Toggle sidebar" onClick={toggleSidebar} />
        <IconButton
          icon={ChevronLeft}
          label="Back"
          tone={onBack ? "default" : "muted"}
          disabled={!onBack}
          onClick={onBack}
        />
        <IconButton
          icon={ChevronRight}
          label="Forward"
          tone={onForward ? "default" : "muted"}
          disabled={!onForward}
          onClick={onForward}
        />
      </div>

      {/* Center — flex:1, absorbs all slack, which is why a panel toggle can never
          reflow this bar. The empty space either side is the drag handle. */}
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 flex-row items-center justify-center gap-0"
      >
        <Breadcrumb
          crumb={crumb}
          onClick={
            desktop && !readOnly ? (onCrumbClick ?? (() => void chooseWorkspace())) : undefined
          }
        />
      </div>

      {/* Right — 4 × 26 + 19 + 90 + 5 × 2 = 223px, x 1369→1592 */}
      <div data-tauri-drag-region="false" className="flex w-fit items-center gap-[2px]">
        {/* No frame draws a stop/pause here, not even frame 03 mid-run, so the
            running affordance is undesigned. Don't invent one. */}
        <IconButton
          icon={Play}
          label="Run"
          title={runBlocked ?? undefined}
          disabled={!onRun || !!runBlocked}
          onClick={onRun}
        />
        <IconButton
          icon={SquareTerminal}
          label="Toggle terminal"
          disabled={readOnly}
          title={readOnly ? "The terminal is available in the workspace window." : undefined}
          aria-pressed={terminalOpen}
          onClick={toggleTerminal}
        />
        <IconButton
          icon={PanelRight}
          label="Toggle right panel"
          aria-pressed={rightPanelOpen}
          onClick={toggleRightPanel}
        />
        <IconButton
          icon={Activity}
          label="Activity"
          onClick={onOpenActivity}
          disabled={!onOpenActivity}
        />

        {/* 19px flat violet circle: no child, no ring, no initials, no status dot,
            and no behaviour assigned anywhere. Decorative until an account menu is
            actually in scope. */}
        <span aria-hidden className="ml-[2px] size-[19px] shrink-0 rounded-full bg-violet" />

        {/* Window controls — 8px left pad + 26 + 2 + 26 + 2 + 26 = 90px.
            26px box, 12px glyph, text-3: lighter than the app buttons by both. */}
        {desktop ? (
          <div className="flex w-fit items-center gap-[2px] pl-2">
            <IconButton
              icon={Minus}
              iconSize={12}
              tone="muted"
              label="Minimise"
              onClick={() => void minimizeWindow()}
            />
            <IconButton
              icon={Square}
              iconSize={12}
              tone="muted"
              label="Maximise"
              onClick={() => void toggleMaximizeWindow()}
            />
            <IconButton
              icon={X}
              iconSize={12}
              tone="muted"
              label="Close"
              onClick={() => void closeWindow()}
            />
          </div>
        ) : null}
      </div>
    </header>
  );
}

/**
 * The 520×20 chip. Fixed width, not `max-w`: 520px is what puts its centre at
 * x=729 in every frame, and a max-width would visibly slide it left on a short
 * string. `leading-[12px]` pins the 20px height the render measures — left at
 * `normal`, 11.5px text resolves to ~14px in a real browser and the chip grows to
 * 22px.
 */
function Breadcrumb({ crumb, onClick }: { crumb: string; onClick?: () => void }) {
  const shell =
    "flex h-[20px] w-[520px] min-w-0 max-w-full flex-row items-center justify-center gap-[7px] rounded-chip border border-border bg-bg-2 px-3";
  const body = (
    <>
      <GitBranch size={12} strokeWidth={1.9} className="shrink-0 text-text-3" aria-hidden />
      <span className="truncate text-left font-ui text-[11.5px] leading-[12px] text-text-2">
        {crumb}
      </span>
    </>
  );

  // The export draws a plain div; it is a button whenever something is wired to it, so the a11y tree
  // never advertises a control that does nothing. With the picker as the default, that is always.
  return onClick ? (
    <button
      type="button"
      data-tauri-drag-region="false"
      onClick={onClick}
      // nowrap means a long crumb clips visually; the title keeps it readable.
      // The crumb names the folder; the tooltip says what pressing it does, since "Archivezip" alone
      // does not read as a control.
      title={`${crumb} — choose the workspace folder`}
      aria-label={`Workspace: ${crumb}. Choose another folder.`}
      className={cn(shell, "transition-colors duration-fast ease-out hover:border-border-2")}
    >
      {body}
    </button>
  ) : (
    <div data-tauri-drag-region="false" className={shell} title={crumb}>
      {body}
    </div>
  );
}
