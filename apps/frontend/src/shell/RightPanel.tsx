import {
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Eye,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  GitCommitHorizontal,
  PanelRightClose,
  RefreshCw,
  Search,
} from "lucide-react";
import { lazy, Suspense, useState, type KeyboardEvent } from "react";

import { Button, EmptyState, IconButton, Menu, MenuItem } from "@/components/ui";
import { cn } from "@/lib/utils";
import { MISSING } from "@/lib/format-elapsed";
import { isTauri } from "@/lib/tauri-bridge";
import {
  commitChanges,
  loadChanges,
  suggestCommitMessage,
  useChanges,
  type ChangedFile,
  type ChangesState,
} from "@/shell/changes-store";
import {
  RIGHT_PANEL_LABEL,
  RIGHT_PANEL_MORE,
  RIGHT_PANEL_TABS,
  useLayout,
  type RightPanelTab,
} from "@/shell/layout";

/* 06-polish.md §6.4's startup rule, applied to this panel's five newer views.
 *
 * `AppShell` renders `RightPanel` on the first frame, so a static import here is entry-chunk weight — and
 * these five brought `context-figures`, `tool-catalogue`, `timeline` and the index-progress socket with
 * them, which is what pushed the entry chunk over its budget. None of them is on the path to a first
 * paint: the default tab is `Changes`, and a tab the user has not selected has nothing to draw.
 *
 * `Changes` and `Files` stay static. Changes *is* the default tab, and Files is one flat list over the
 * tree the shell already holds — lazy-loading either would trade a chunk fetch for the frame the panel is
 * supposed to fill immediately. */
const ContextPanel = lazy(() =>
  import("@/shell/panels/ContextPanel").then((m) => ({ default: m.ContextPanel })),
);
const ProblemsPanel = lazy(() =>
  import("@/shell/panels/ProblemsPanel").then((m) => ({ default: m.ProblemsPanel })),
);
const SearchPanel = lazy(() =>
  import("@/shell/panels/SearchPanel").then((m) => ({ default: m.SearchPanel })),
);
const TimelinePanel = lazy(() =>
  import("@/shell/panels/TimelinePanel").then((m) => ({
    default: m.TimelinePanel,
  })),
);
const GitPanel = lazy(() =>
  import("@/features/git/GitPanel").then((m) => ({ default: m.GitPanel })),
);
const ToolsPanel = lazy(() =>
  import("@/shell/panels/ToolsPanel").then((m) => ({ default: m.ToolsPanel })),
);

/* RightPanel — 01-shell.md §1.1, measured from `app-screens.html` layers 1536
 * (frame 02, Files), 4066 (03, Changes), 5661 (04, Changes) and 11091 (16, Files).
 * Frame 07 (Activity) draws none — it is a full-width screen.
 *
 * 330px: `content-box w-[329.5px]` + a 1px left border less a `-0.5px` left
 * margin. bg is **bg-0**, the same as the titlebar, so the panel reads as darker
 * chrome against the bg-1 centre column.
 *
 * ## Two tabs, not three
 *
 * §1.1 says "Context · Files · Tools". All four instances draw `Changes` and
 * `Files`, and the measured tab strip is 224px against 144px of tabs — a third tab
 * would leave 23px of slack and there is no Context or Tools body anywhere in the
 * file. The export wins; `RightPanelTab` is narrowed to match.
 *
 * ## Where the export's own numbers had to be overruled
 *
 * `Summary` and `Commit Box` are exported as `content-box` *with* vertical padding,
 * which computes 20px and 26px too tall (55.5 and 146.5). Measured against
 * `png/03-agent-chat.png` they are 35px and 120px, i.e. border-box with the padding
 * inside. The content-box idiom in this export is only self-consistent where
 * vertical padding is zero.
 *
 * ## Two tab idioms in one shell
 *
 * This panel underlines the active tab with a 2px accent bar; the terminal dock
 * fills a pill instead. Both are drawn, deliberately different, and must not be
 * unified.
 */

export type TreeStatus = "M" | "U" | "A" | "D";

export interface TreeRow {
  /** Workspace-relative path. Also the selection key. */
  id: string;
  name: string;
  depth: number;
  kind: "folder" | "file";
  expanded?: boolean;
  /** Folders only: a descendant is dirty. Drawn as a dot, absent when clean. */
  dirty?: boolean;
  status?: TreeStatus;
}

export type { ChangedFile };

/** U+2212 MINUS SIGN, not a hyphen — verified by codepoint on all five del counts. */
const MINUS = "−";

const STATUS_COLOUR: Record<TreeStatus, string> = {
  M: "text-warn",
  U: "text-info",
  A: "text-add",
  // Never drawn anywhere; del by analogy with the `−N` counts.
  D: "text-del",
};

export interface RightPanelProps {
  /** Flattened by `AppShell` from `fs_list_dir`; `[]` while no workspace is open. */
  tree?: TreeRow[];
  treeLoading?: boolean;
  treeError?: string | null;
  /** The file a Code Popup is currently open on — drawn with a 2px left edge. */
  anchoredId?: string;
  onOpenFile?: (row: TreeRow) => void;
  /** A folder row was clicked. The caller re-supplies `tree` with its children
   *  spliced in or removed; this component does not own the tree. */
  onToggleFolder?: (row: TreeRow) => void;
  onSelectChange?: (file: ChangedFile) => void;
  onRefresh?: () => void;
  onOpenDiff?: () => void;
  /** The open workspace, for the two views that read it (Search, Timeline). */
  workspaceRoot?: string | null;
}

export function RightPanel({
  tree = [],
  treeLoading = false,
  treeError = null,
  anchoredId,
  onOpenFile,
  onToggleFolder,
  onSelectChange,
  onRefresh,
  onOpenDiff,
  workspaceRoot = null,
}: RightPanelProps) {
  const { rightPanelTab, setRightPanelTab, toggleRightPanel } = useLayout();
  const changes = useChanges();
  const desktop = isTauri();
  const tabs = RIGHT_PANEL_MORE.includes(rightPanelTab)
    ? [...RIGHT_PANEL_TABS, rightPanelTab]
    : RIGHT_PANEL_TABS;
  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.indexOf(rightPanelTab);
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setRightPanelTab(tabs[next]!);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  };

  return (
    <aside
      aria-label="Workspace panel"
      className="box-border flex h-full w-rightpanel shrink-0 flex-col border-l border-border bg-bg-0"
    >
      <div
        role="tablist"
        aria-label="Panel view"
        onKeyDown={onTabKeyDown}
        className="zoc-scroll flex h-titlebar shrink-0 items-center gap-[2px] overflow-x-auto border-b border-border px-2"
      >
        {tabs.map((tab) => (
          <PanelTab
            key={tab}
            tab={tab}
            active={rightPanelTab === tab}
            onClick={() => setRightPanelTab(tab)}
          />
        ))}
      </div>
      <div
        role="group"
        aria-label="Workspace panel actions"
        className="flex shrink-0 items-center justify-end gap-1 border-b border-border px-2 py-1"
      >
        {/* 13px / text-3, where the sidebar header's pair is 14px / text-2:
            deliberately quieter on this side. */}
        <IconButton
          icon={RefreshCw}
          iconSize={13}
          tone="muted"
          label="Refresh"
          onClick={() => {
            // Both tabs, because both are stale after a run: the tree comes from the caller's
            // `fs_list_dir` and the changes from this panel's own `git_status`.
            onRefresh?.();
            if (desktop) void loadChanges();
          }}
        />
        {/* Was `openPalette()`, with a comment saying the Search panel was not rebuilt. It is: the palette
            searches *paths*, and this searches *contents* through `fs_search`. */}
        <IconButton
          icon={Search}
          iconSize={13}
          tone="muted"
          label="Search"
          title="Search file contents"
          onClick={() => setRightPanelTab("search")}
        />
        <Menu
          label="More panel views"
          trigger={
            <IconButton
              icon={Ellipsis}
              iconSize={13}
              tone="muted"
              label="More views"
              title="Problems, Timeline, Search"
            />
          }
        >
          {RIGHT_PANEL_MORE.map((tab) => (
            <MenuItem
              key={tab}
              selected={rightPanelTab === tab}
              onPick={() => setRightPanelTab(tab)}
            >
              {RIGHT_PANEL_LABEL[tab]}
            </MenuItem>
          ))}
        </Menu>
        <IconButton
          icon={PanelRightClose}
          iconSize={13}
          tone="muted"
          label="Close panel"
          onClick={toggleRightPanel}
        />
      </div>

      {/* One boundary for all five: the fallback keeps the body's height so switching tabs does not
          collapse the panel for a frame. `null` rather than a spinner — a 6 kB chunk on a loopback fetch
          resolves inside a frame or two, and a flash of spinner is worse than a blank body. */}
      <div
        role="tabpanel"
        id="workspace-panel-view"
        aria-labelledby={`workspace-tab-${rightPanelTab}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <Suspense fallback={<div className="min-h-0 flex-1" />}>
          <PanelBody
            tab={rightPanelTab}
            tree={tree}
            anchoredId={anchoredId}
            onOpenFile={onOpenFile}
            onToggleFolder={onToggleFolder}
            changes={changes}
            treeLoading={treeLoading}
            treeError={treeError}
            onRefresh={onRefresh}
            desktop={desktop}
            onSelectChange={onSelectChange}
            onOpenDiff={onOpenDiff}
            workspaceRoot={workspaceRoot}
          />
        </Suspense>
      </div>
    </aside>
  );
}

/** One body per view. A `switch` rather than a map, so a new tab cannot compile without one. */
function PanelBody({
  tab,
  tree,
  anchoredId,
  onOpenFile,
  onToggleFolder,
  changes,
  treeLoading,
  treeError,
  onRefresh,
  desktop,
  onSelectChange,
  onOpenDiff,
  workspaceRoot,
}: {
  tab: RightPanelTab;
  tree: TreeRow[];
  anchoredId?: string;
  onOpenFile?: (row: TreeRow) => void;
  onToggleFolder?: (row: TreeRow) => void;
  changes: ChangesState;
  treeLoading: boolean;
  treeError: string | null;
  onRefresh?: () => void;
  desktop: boolean;
  onSelectChange?: (file: ChangedFile) => void;
  onOpenDiff?: () => void;
  workspaceRoot: string | null;
}) {
  switch (tab) {
    case "files":
      return (
        <>
          {treeLoading ? (
            <p role="status" className="px-3 py-2 text-[11.5px] text-text-2">
              Reading workspace files…
            </p>
          ) : null}
          {treeError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11.5px] text-del"
            >
              {treeError}
              <Button variant="secondary" size="sm" onClick={onRefresh}>
                Retry
              </Button>
            </div>
          ) : null}
          {tree.length > 0 || (!treeLoading && !treeError) ? (
            <FileTree
              rows={tree}
              hasWorkspace={workspaceRoot !== null}
              anchoredId={anchoredId}
              onOpen={onOpenFile}
              onToggle={onToggleFolder}
            />
          ) : null}
        </>
      );
    case "context":
      return <ContextPanel />;
    case "tools":
      return <ToolsPanel />;
    case "search":
      return desktop ? (
        <SearchPanel workspaceRoot={workspaceRoot} />
      ) : (
        <DesktopRequired feature="Content search and replace" />
      );
    case "timeline":
      return desktop ? (
        <TimelinePanel workspaceRoot={workspaceRoot} />
      ) : (
        <DesktopRequired feature="Workspace timeline" />
      );
    case "problems":
      return <ProblemsPanel />;
    case "changes":
      if (!desktop && workspaceRoot) return <DesktopRequired feature="Git changes" />;
      return workspaceRoot ? (
        <GitPanel workspaceRoot={workspaceRoot} onSelect={onSelectChange} onOpenDiff={onOpenDiff} />
      ) : (
        <ChangesView state={changes} onSelect={onSelectChange} onOpenDiff={onOpenDiff} />
      );
  }
}

function DesktopRequired({ feature }: { feature: string }) {
  return (
    <EmptyState
      icon={Folder}
      title={`${feature} requires the desktop app`}
      hint="Open the workspace in Zoc Studio to use this view."
    />
  );
}

/**
 * Active is drawn twice over: the label lifts text-3 → text-1 *and* a 2px accent
 * bar appears under the full tab width. The inactive bar is transparent rather
 * than absent, so the label never shifts by 2px on selection. Widths are fixed
 * (80 / 62), not content-derived — the underline length is part of the design.
 */
function PanelTab({
  tab,
  active,
  onClick,
}: {
  tab: RightPanelTab;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      id={`workspace-tab-${tab}`}
      aria-controls="workspace-panel-view"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      onClick={onClick}
      className="flex h-full shrink-0 flex-col justify-end"
    >
      <span
        className={cn(
          "flex w-full flex-1 items-center justify-center px-[9px] font-ui text-[12px] font-medium transition-colors duration-fast ease-out",
          active ? "text-text-1" : "text-text-3 hover:text-text-2",
        )}
      >
        {RIGHT_PANEL_LABEL[tab]}
      </span>
      <span
        aria-hidden
        className={cn("h-[2px] w-full shrink-0", active ? "bg-accent" : "bg-transparent")}
      />
    </button>
  );
}

function FileTree({
  rows,
  hasWorkspace,
  anchoredId,
  onOpen,
  onToggle,
}: {
  rows: TreeRow[];
  hasWorkspace: boolean;
  anchoredId?: string;
  onOpen?: (row: TreeRow) => void;
  onToggle?: (row: TreeRow) => void;
}) {
  // No pre-selected row: the export anchors one because a Code Popup is open on it in that frame, and a
  // real tree has no reason to highlight a file the user has not touched.
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);

  if (rows.length === 0) {
    return (
      <EmptyState
        icon={Folder}
        title={hasWorkspace ? "No files in this workspace" : "No workspace open"}
        hint={hasWorkspace ? "Refresh after adding files." : "Open a folder to see its files."}
      />
    );
  }

  return (
    <div
      role="tree"
      aria-label="Files"
      className="zoc-scroll flex w-full flex-1 flex-col items-start gap-px overflow-y-auto px-[6px] py-2"
    >
      {rows.map((row) => {
        const leaf = row.kind === "file";
        const FileGlyph = leaf ? (isCodeFile(row.name) ? FileCode : FileText) : null;
        return (
          <button
            key={row.id}
            type="button"
            role="treeitem"
            aria-level={row.depth + 1}
            aria-expanded={leaf ? undefined : Boolean(row.expanded)}
            aria-selected={row.id === selectedId}
            onClick={() => {
              setSelectedId(row.id);
              if (leaf) onOpen?.(row);
              else onToggle?.(row);
            }}
            // 10px base + 14px per level, and a chevron-less leaf adds the
            // chevron's 12px plus its 7px gap so every icon column lines up.
            // Dynamic, so inline — a class per depth would be 20 arbitrary values.
            style={{ paddingLeft: 10 + 14 * row.depth + (leaf ? 19 : 0) }}
            className={cn(
              "flex h-[22px] w-full shrink-0 flex-row items-center gap-[7px] rounded-[5px] pr-[10px] text-left transition-colors duration-fast ease-out",
              row.id === selectedId ? "bg-bg-3" : "hover:bg-bg-2",
              // The Code Popup's anchor. 2px in border-2 rather than accent: this
              // is a weaker selection than a session's, and an accent bar here
              // would compete with the tab indicator 60px above it.
              row.id === anchoredId && "border-l-2 border-border-2 -ml-px",
            )}
          >
            {leaf ? null : row.expanded ? (
              // Two separate lucide glyphs, not one rotated: chevron-down is not
              // chevron-right turned 90° in lucide's grid, so a rotate transition
              // would be a substitution rather than a reproduction.
              <ChevronDown
                size={12}
                strokeWidth={1.9}
                className="shrink-0 text-text-3"
                aria-hidden
              />
            ) : (
              <ChevronRight
                size={12}
                strokeWidth={1.9}
                className="shrink-0 text-text-3"
                aria-hidden
              />
            )}
            {leaf && FileGlyph ? (
              <FileGlyph size={12} strokeWidth={1.9} className="shrink-0 text-text-3" aria-hidden />
            ) : row.expanded ? (
              <FolderOpen
                size={12}
                strokeWidth={1.9}
                className="shrink-0 text-text-2"
                aria-hidden
              />
            ) : (
              <Folder size={12} strokeWidth={1.9} className="shrink-0 text-text-2" aria-hidden />
            )}
            <span
              className={cn(
                "flex-1 truncate font-ui text-[11.5px]",
                leaf ? "text-text-2" : "text-text-1",
              )}
            >
              {row.name}
            </span>
            {/* The export draws a 7px `●` glyph here and 5×5 divs in the sidebar.
                One primitive for both: a 5px div, whose optical size matches a 7px
                bullet, and which cannot pick up a mono side bearing inside the
                row's 10px right padding. */}
            {row.dirty ? (
              <span
                aria-label="contains changes"
                className="size-[5px] shrink-0 rounded-full bg-add"
              />
            ) : null}
            {row.status ? (
              <span
                className={cn(
                  "shrink-0 font-mono text-[10px] leading-none",
                  STATUS_COLOUR[row.status],
                )}
              >
                {row.status}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** As drawn: `.yaml .json .lock .toml .js` get `file-code`, everything else
 *  `file-text`. Extension-driven so a real tree does not need a per-file decision. */
const CODE_EXT = /\.(ya?ml|json|lock|toml|[cm]?[jt]sx?|rs|py|toml|css|html|sh)$/i;
function isCodeFile(name: string): boolean {
  return CODE_EXT.test(name);
}

/**
 * The Changes tab.
 *
 * Four states, not two: "reading", "this is not a repository", "Desktop_Core did not answer" and a real
 * list. The third is the one a naive wiring gets wrong — `callOrNull` turns a failed command into its
 * fallback, so without it the panel would draw "0 files changed" beside a Commit button on a machine where
 * Git could not be reached at all.
 */
function ChangesView({
  state,
  onSelect,
  onOpenDiff,
}: {
  state: ChangesState;
  onSelect?: (file: ChangedFile) => void;
  onOpenDiff?: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState("");

  if (state.kind === "reading") {
    return (
      <div className="flex flex-1 items-start px-3 py-3 font-ui text-[11.5px] text-text-3">
        Reading the working tree…
      </div>
    );
  }
  if (state.kind === "unavailable") {
    return (
      <EmptyState
        icon={GitCommitHorizontal}
        title="Git could not be read"
        hint="Desktop_Core did not answer git status. This is not a claim that the tree is clean — Refresh to try again."
      />
    );
  }
  if (state.kind === "no-repo") {
    return (
      <EmptyState
        icon={GitCommitHorizontal}
        title="Not a Git repository"
        hint="This workspace has no .git directory, so there is nothing to stage or commit. Settings → Git & Worktrees explains what a repository buys you."
      />
    );
  }

  const { files, conflicts, branch, result, committing, suggesting } = state;

  if (files.length === 0) {
    return (
      <EmptyState
        icon={GitCommitHorizontal}
        title="No changes"
        hint={
          branch === null
            ? "Edits the agent or you make in this workspace show up here, ready to review."
            : `${branch} is clean. Edits the agent or you make show up here, ready to review.`
        }
      />
    );
  }

  // The drawn "+126 / −18" is exactly the sum of the rows, so it is derived rather than a second source
  // that could disagree with the list beside it. A row whose count could not be read is skipped rather than
  // counted as zero, and the total says so.
  const counted = files.filter((file) => file.added !== null && file.removed !== null);
  const added = counted.reduce((n, f) => n + (f.added ?? 0), 0);
  const removed = counted.reduce((n, f) => n + (f.removed ?? 0), 0);
  const partial = counted.length !== files.length;

  return (
    <div className="flex w-full flex-1 flex-col overflow-hidden">
      <div className="box-border flex h-[35px] w-full shrink-0 flex-row items-center gap-2 border-b border-border px-3">
        <span className="flex-1 truncate font-ui text-[11.5px] font-medium text-text-2">
          {files.length} file{files.length === 1 ? "" : "s"} changed
          {branch === null ? "" : ` · ${branch}`}
        </span>
        <span
          className="whitespace-nowrap font-mono text-[11px] text-add"
          title={partial ? "At least one file's diff could not be counted." : undefined}
        >
          {partial ? "+≥" : "+"}
          {added}
        </span>
        <span className="whitespace-nowrap font-mono text-[11px] text-del">
          {MINUS}
          {removed}
        </span>
      </div>

      <div className="zoc-scroll flex w-full flex-1 flex-col items-start gap-px overflow-y-auto p-[6px]">
        {files.map((file) => (
          <button
            key={file.id}
            type="button"
            aria-current={file.id === selectedId || undefined}
            onClick={() => {
              setSelectedId(file.id);
              onSelect?.(file);
            }}
            className={cn(
              "flex w-full shrink-0 flex-row items-center gap-[9px] rounded-chip px-2 py-[7px] text-left transition-colors duration-fast ease-out",
              file.id === selectedId ? "bg-bg-3" : "hover:bg-bg-2",
            )}
          >
            {/* The only bold text in the panel. */}
            <span
              className={cn(
                "shrink-0 font-mono text-[10.5px] font-bold",
                STATUS_COLOUR[file.status],
              )}
            >
              {file.status}
            </span>
            <span className="flex min-w-0 flex-1 flex-col items-start gap-[2px]">
              {/* Name in mono, path in Inter — the mixing is deliberate. */}
              <span className="w-full truncate font-mono text-[11.5px] text-text-1">
                {file.name}
              </span>
              {/* rtl keeps the informative tail of a long path visible when it
                  truncates; `dir` alone would also flip the leading dot, so the
                  text node stays ltr inside it. */}
              <span dir="rtl" className="w-full truncate text-left font-ui text-[10px] text-text-3">
                <span dir="ltr">{file.path}</span>
              </span>
            </span>
            {/* `−0` is printed, not omitted — a pure addition still shows both. A count nobody could
                read is the em-dash, never a zero. */}
            <span className="shrink-0 font-mono text-[10.5px] text-add">
              {file.added === null ? MISSING : `+${String(file.added)}`}
            </span>
            <span className="shrink-0 font-mono text-[10.5px] text-del">
              {file.removed === null ? MISSING : `${MINUS}${String(file.removed)}`}
            </span>
          </button>
        ))}
      </div>

      {/* 120px, pinned to the bottom by the list's flex:1 above it. */}
      <div className="box-border flex w-full shrink-0 flex-col gap-[9px] border-t border-border px-3 pb-[14px] pt-3">
        <div className="flex w-full flex-row items-center gap-2">
          <label
            htmlFor="zoc-commit-message"
            className="flex-1 whitespace-nowrap font-ui text-[11px] font-medium text-text-3"
          >
            Commit message
          </label>
          {/* `lib/commit-message-client.ts` reads the staged diff and routes it through the active model.
              It existed with no caller; this is it. */}
          <button
            type="button"
            disabled={suggesting}
            onClick={() => {
              void suggestCommitMessage().then((message) => {
                if (message !== null) setDraft(message);
              });
            }}
            className="shrink-0 font-ui text-[10.5px] text-accent transition-opacity duration-fast ease-out hover:opacity-80 disabled:opacity-40"
          >
            {suggesting ? "Writing…" : "Suggest"}
          </button>
        </div>
        {/* The export draws static text. A commit message has to be editable, so
            this is a real textarea at the drawn 11px/17px — two lines of it, which
            is what 120px leaves after the label and the button row. */}
        <textarea
          id="zoc-commit-message"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={2}
          className="zoc-scroll w-full resize-none rounded-control border border-border bg-bg-2 px-[10px] py-[9px] font-mono text-[11px] leading-[17px] text-text-1 outline-none"
        />
        <div className="flex w-full shrink-0 flex-row items-center gap-2">
          <Button
            size="sm"
            icon={GitCommitHorizontal}
            className="flex-1 font-semibold"
            disabled={draft.trim().length === 0 || committing || conflicts.length > 0}
            title={
              conflicts.length > 0
                ? `${String(conflicts.length)} file(s) still have conflict markers.`
                : undefined
            }
            onClick={() => {
              void commitChanges(draft.trim());
            }}
          >
            {committing
              ? "Committing…"
              : `Commit ${String(files.length)} file${files.length === 1 ? "" : "s"}`}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={Eye}
            className="bg-transparent font-semibold text-text-2"
            onClick={onOpenDiff}
          >
            Diff
          </Button>
        </div>
        {result === null ? null : (
          <p
            role="status"
            className={cn("font-mono text-[10px]", result.ok ? "text-add" : "text-del")}
          >
            {result.message}
          </p>
        )}
      </div>
    </div>
  );
}
