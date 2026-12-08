import * as Dialog from "@radix-ui/react-dialog";
import type { LucideIcon } from "lucide-react";
import {
  LayoutGrid,
  MessagesSquare,
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useRef, useState } from "react";

import { IconButton, Kbd, Menu, MenuItem, MenuNote } from "@/components/ui";
import { copyText } from "@/lib/clipboard";
import { postAgentCancel } from "@/lib/gateway-client";
import { viewerUrl } from "@/lib/share-link";
import { shareSession } from "@/lib/tauri-bridge";
import { cn } from "@/lib/utils";
import {
  archiveConversation,
  exportConversation,
  pinConversation,
  renameConversation,
  useSessions,
} from "@/shell/sessions-store";
import { useLayout } from "@/shell/layout";

/* Sidebar — 01-shell.md §1.1, measured from `app-screens.html:280-611` (frame 02).
 *
 * 252px occupied: `content-box w-[251.5px]` + a 1px right border pulled back by a
 * `-0.5px` right margin. Same half-pixel idiom as the titlebar; implemented as a
 * plain `border-r` on a 252px box.
 *
 * The header is **not** a 40px bar — it is `h-fit p-[12px_10px]` with no bottom
 * border, so its height is set by its tallest child (a 26px icon button) at 50px.
 * The only rule inside the sidebar is the footer's 1px top border.
 *
 * ## Two things the brief gets wrong here
 *
 * - It calls the title "ZOC AI". The export draws **"Sessions"**, and
 *   `grep -c "ZOC AI" app-screens.html` is 0 for the whole file — the app mark
 *   appears nowhere in the chrome.
 * - It calls the session group "Today". The export draws **"agent coding"**, which
 *   is a mode grouping rather than a date one.
 *
 * The footer group holds exactly Overview and Settings, which the brief and the
 * export agree on.
 */

export interface SidebarSession {
  id: string;
  title: string;
  /** Unspecified rows preserve historical run-diary navigation used by fixtures. */
  kind?: "session" | "legacy-run";
  pinned?: boolean;
  archived?: boolean;
  updatedAt?: number;
  /** accent = running, warn = needs attention, idle = neither. */
  state: "running" | "attention" | "idle";
  /** Exact diary state distinguishes a waiting review from a settled failure. */
  runState?: string;
  /** "Archivezip · 2 mos ago" — workspace and relative age, already formatted. */
  meta: string;
}

const DOT: Record<SidebarSession["state"], string> = {
  running: "bg-accent",
  attention: "bg-warn",
  idle: "bg-text-3",
};

/** The filter menu's rows: every state, plus "all". */
const STATE_FILTERS: readonly {
  id: "all" | "archived" | SidebarSession["state"];
  label: string;
}[] = [
  { id: "all", label: "All sessions" },
  { id: "running", label: "Running" },
  { id: "attention", label: "Needs attention" },
  { id: "idle", label: "Idle" },
  { id: "archived", label: "Archived" },
];

export interface SidebarProps {
  /** Overrides the store — the dev shell page and the tests pass their own rows. */
  sessions?: readonly SidebarSession[];
  selectedId?: string;
  onSelect?: (id: string) => void;
  onNew?: () => void;
  /** Which footer destination is showing, so its NavItem can read as active. */
  view?: "chats" | "overview" | "settings";
  onNavigate?: (view: "chats" | "overview" | "settings", opener?: HTMLElement) => void;
}

export function Sidebar({
  sessions,
  selectedId,
  onSelect,
  onNew,
  view = "chats",
  onNavigate,
}: SidebarProps) {
  const collapsed = useLayout((s) => s.sidebarCollapsed);
  const toggleSidebar = useLayout((s) => s.toggleSidebar);
  const store = useSessions();
  /* The two controls the header has always drawn and never had handlers for. Local state, because a
   * filter is where you left this window rather than something to persist: the list is re-read per
   * workspace anyway, and a search box that remembered yesterday's query would look broken. */
  const [search, setSearch] = useState("");
  const [searching, setSearching] = useState(false);
  const [state, setState] = useState<"all" | "archived" | SidebarSession["state"]>("all");
  /* The prop wins when it is given — the dev shell page and the tests supply rows — and the store answers
   * otherwise. `null` from the store is "not read yet or Workspace_Services is down", which the list below
   * draws differently from an empty diary. */
  const all = sessions ?? store.sessions;
  const group = store.group;
  /* Filtered here rather than in the store: both controls are about what this window is showing, and a
   * store that held them would make the dev shell page and the tests reason about a filter they never
   * set. `null` (not read yet) stays `null` — an unanswered service is not an empty result. */
  const rows =
    all === null
      ? null
      : all.filter(
          (session) =>
            (state === "archived"
              ? session.archived === true
              : session.archived !== true && (state === "all" || session.state === state)) &&
            matchesRow(session, search),
        );
  const hidden = all === null || rows === null ? 0 : all.length - rows.length;

  if (collapsed) {
    return (
      <Rail
        view={view}
        onNavigate={onNavigate}
        onNew={onNew}
        onExpand={toggleSidebar}
        running={(all ?? []).filter((session) => session.state === "running").length}
      />
    );
  }

  return (
    <aside
      aria-label="Sessions"
      /* §1.1: "the sidebar collapse animates width only", and no rail geometry is drawn — so collapsing
       * used to mean `w-0`, with the titlebar's `panel-left` as the only way back. A zero-width sidebar
       * also takes the session list, the New button and the three nav destinations with it, which on a
       * narrow window (where `useViewport` collapses it *for* the user) leaves no way to start a session
       * without knowing the shortcut. The rail is 44px of the same chrome: icons only, one width. */
      className="box-border flex h-full w-sidebar shrink-0 flex-col overflow-hidden border-r border-border bg-bg-1 transition-[width] duration-base ease-out"
    >
      <div className="flex w-full shrink-0 flex-row items-center gap-2 px-[10px] py-3">
        <h2 className="flex-1 text-left font-ui text-[13px] font-semibold text-text-1">Sessions</h2>
        {/* Label + shortcut in one control, not a Button with a trailing Kbd —
            the export gives both a 1px border-2 frame at different radii (6 and 4). */}
        <button
          type="button"
          onClick={onNew}
          className="flex w-fit shrink-0 flex-row items-center gap-[6px] rounded-chip border border-border-2 bg-bg-3 px-[6px] py-1 transition-colors duration-fast ease-out hover:brightness-125"
        >
          <span className="whitespace-nowrap font-ui text-[11.5px] font-medium text-text-1">
            New
          </span>
          <Kbd>Ctrl+N</Kbd>
        </button>
        <Menu
          label="Filter sessions"
          trigger={
            <IconButton
              icon={SlidersHorizontal}
              label="Filter sessions"
              // The active state is drawn, so a filter that is hiding rows is never silent.
              active={state !== "all"}
              title={
                state === "all"
                  ? "Filter sessions by status or show archived sessions"
                  : `Showing ${STATE_FILTERS.find((row) => row.id === state)?.label ?? state}`
              }
            />
          }
        >
          {STATE_FILTERS.map((row) => (
            <MenuItem
              key={row.id}
              selected={state === row.id}
              onPick={() => {
                setState(row.id);
              }}
            >
              {row.label}
            </MenuItem>
          ))}
        </Menu>
        <IconButton
          icon={searching ? X : Search}
          label={searching ? "Close the session search" : "Search sessions"}
          active={search.length > 0}
          onClick={() => {
            setSearching((open) => !open);
            if (searching) setSearch("");
          }}
        />
      </div>

      {searching ? (
        <div className="w-full shrink-0 px-[10px] pb-2">
          <input
            autoFocus
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              setSearch("");
              setSearching(false);
            }}
            placeholder="Search sessions"
            aria-label="Search sessions"
            className="w-full rounded-chip border border-border bg-bg-2 p-[5px_8px] font-ui text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus:border-accent"
          />
        </div>
      ) : null}

      <div className="zoc-scroll flex w-full flex-1 flex-col items-start gap-[2px] overflow-y-auto px-[10px]">
        <NavItem
          icon={MessagesSquare}
          label="Chats"
          active={view === "chats"}
          onClick={() => onNavigate?.("chats")}
        />

        {/* The export's heading is "agent coding" — a workspace-ish label. With a real workspace open the
            honest version of that is the folder's own name; with none, the list is empty anyway. */}
        {group === null ? null : (
          <div className="flex w-full flex-row items-center gap-[6px] px-[9px] pb-[6px] pt-[14px]">
            <span className="whitespace-nowrap font-ui text-[10.5px] font-semibold tracking-[0.4px] text-text-3">
              {group}
            </span>
          </div>
        )}

        {/* §6.3: "the rail is a `nav` + `ul`". A list of sessions announces its length and position;
            a stack of buttons announces neither. */}
        {rows === null ? (
          <p className="px-[9px] pt-3 font-ui text-[11px] leading-[1.5] text-text-3">
            Session service has not answered yet. Saved sessions appear here once it does.
          </p>
        ) : rows.length === 0 ? (
          <p className="px-[9px] pt-3 font-ui text-[11px] leading-[1.5] text-text-3">
            {all !== null && all.length > 0
              ? "No session here matches that filter."
              : "No sessions in this workspace yet. Start a session and it shows up here."}
          </p>
        ) : null}

        <ul className="flex w-full flex-col">
          {(rows ?? []).map((session) => (
            <li key={session.id} className="group/row relative w-full">
              <button
                type="button"
                data-session-id={session.id}
                aria-current={session.id === selectedId || undefined}
                onClick={() => onSelect?.(session.id)}
                className={cn(
                  "flex w-full flex-col items-start gap-[5px] rounded-chip px-[9px] py-2 pr-[26px] text-left transition-colors duration-fast ease-out",
                  session.id === selectedId ? "bg-bg-3" : "hover:bg-bg-2",
                )}
              >
                <span className="flex w-full flex-row items-center gap-2">
                  {/* §6.3: "color is never the only signal". The dot is decorative and the state is a word
                  only a screen reader hears, so the row reads "running · Fix worktree cleanup". */}
                  <span className="sr-only">{`${session.state} · `}</span>
                  <span
                    aria-hidden
                    className={cn("size-[5px] shrink-0 rounded-full", DOT[session.state])}
                  />
                  <span className="flex-1 font-ui text-[12px] leading-4 text-text-1">
                    {session.title}
                  </span>
                  {session.pinned ? (
                    <Pin size={11} aria-label="Pinned" className="shrink-0 text-text-3" />
                  ) : null}
                </span>
                {/* 13px left pad aligns the meta under the title, past the 5px dot
                and its 8px gap. */}
                <span className="flex w-fit flex-row items-center gap-[6px] pl-[13px]">
                  <FolderGlyph />
                  <span className="whitespace-nowrap font-ui text-[10.5px] text-text-3">
                    {session.meta}
                  </span>
                </span>
              </button>
              {/* The row's own actions, absolutely positioned inside it: a second button *inside* the row
              button would be invalid nesting, and a flex sibling would shorten the title every row. */}
              <RowActions session={session} onOpen={() => onSelect?.(session.id)} />
            </li>
          ))}
        </ul>

        {hidden > 0 && rows !== null && rows.length > 0 ? (
          <p className="px-[9px] pt-2 font-ui text-[10.5px] text-text-3">
            {`${String(hidden)} session${hidden === 1 ? "" : "s"} hidden by the filter`}
          </p>
        ) : null}

        {store.moreWorkspaces > 0 && (
          <div className="flex w-full flex-row items-center gap-[6px] px-[9px] pt-3">
            <span className="font-ui text-[11.5px] text-text-3">
              +{store.moreWorkspaces} more workspace{store.moreWorkspaces === 1 ? "" : "s"}
            </span>
          </div>
        )}
        {sessions === undefined && store.error !== null ? (
          <p role="alert" className="px-[9px] pt-2 font-ui text-[11px] text-text-2">
            {store.error}
          </p>
        ) : null}
      </div>

      <div className="flex w-full shrink-0 flex-col gap-[2px] border-t border-border px-[10px] pb-[14px] pt-3">
        <div className="px-[9px] pb-[6px] pt-[2px]">
          <span className="font-ui text-[10.5px] font-semibold tracking-[0.4px] text-text-3">
            Workspace
          </span>
        </div>
        <NavItem
          icon={LayoutGrid}
          label="Overview"
          active={view === "overview"}
          onClick={() => onNavigate?.("overview")}
        />
        <NavItem
          icon={Settings}
          label="Settings"
          active={view === "settings"}
          onClick={(event) => onNavigate?.("settings", event.currentTarget)}
        />
      </div>
    </aside>
  );
}

/**
 * The active fill is the brief's, not the export's: frame 02 draws every NavItem
 * inactive, so `bg-accent` with a `text-on-accent` label at weight 500 comes from
 * §1.1. Never `text-white` on that fill — it sits near 1.9:1.
 */
function NavItem({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active: boolean;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      aria-current={active || undefined}
      onClick={onClick}
      className={cn(
        "flex w-full flex-row items-center gap-[10px] rounded-chip px-[9px] py-[7px] text-left transition-colors duration-fast ease-out",
        active ? "bg-accent" : "hover:bg-bg-2",
      )}
    >
      <Icon
        size={15}
        strokeWidth={1.9}
        className={cn("shrink-0", active ? "text-on-accent" : "text-text-2")}
        aria-hidden
      />
      <span
        className={cn(
          "flex-1 font-ui text-[12.5px]",
          active ? "font-medium text-on-accent" : "text-text-2",
        )}
      >
        {label}
      </span>
    </button>
  );
}

/**
 * Whether a row survives the search box.
 *
 * Title and meta, case-insensitively: the meta line is the workspace and the age, which is what a user
 * typing "archivezip" or "ago" is reaching for. Not `lib/session-query`'s `matchesSearch` — that one
 * takes a `Session` (a workspace-services record with a model and a mode) and these rows are
 * `AgentRunSummary` projections, so satisfying it would mean inventing the fields it reads.
 */
function matchesRow(session: SidebarSession, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return true;
  return (
    session.title.toLocaleLowerCase().includes(needle) ||
    session.meta.toLocaleLowerCase().includes(needle)
  );
}

/**
 * The 44px rail — what a collapsed sidebar is instead of nothing.
 *
 * Icons only, and only the destinations that exist: New, the three nav rows, and a count of running runs
 * so a collapsed sidebar still reports that something is happening. No session list: 44px cannot carry a
 * title, and a column of anonymous dots would be a control nobody can aim.
 */
function Rail({
  view,
  onNavigate,
  onNew,
  onExpand,
  running,
}: {
  view: "chats" | "overview" | "settings";
  onNavigate?: SidebarProps["onNavigate"];
  onNew?: () => void;
  onExpand: () => void;
  running: number;
}) {
  return (
    <aside
      aria-label="Sessions"
      className="box-border flex h-full w-[44px] shrink-0 flex-col items-center gap-[2px] border-r border-border bg-bg-1 py-3 transition-[width] duration-base ease-out"
    >
      <IconButton icon={Plus} label="New session" title="New session" onClick={onNew} />
      <RailItem
        icon={MessagesSquare}
        label="Chats"
        active={view === "chats"}
        badge={running}
        onClick={() => onNavigate?.("chats")}
      />
      <div className="flex-1" />
      <RailItem
        icon={LayoutGrid}
        label="Overview"
        active={view === "overview"}
        onClick={() => onNavigate?.("overview")}
      />
      <RailItem
        icon={Settings}
        label="Settings"
        active={view === "settings"}
        onClick={(event) => onNavigate?.("settings", event.currentTarget)}
      />
      {/* The way back, beside the titlebar's — a user who collapsed the sidebar by dragging the window
          narrow never pressed a button and has no reason to look in the titlebar for one. */}
      <IconButton
        icon={MessagesSquare}
        label="Expand the sidebar"
        title="Expand the sidebar"
        onClick={onExpand}
        className="mt-1"
      />
    </aside>
  );
}

function RailItem({
  icon: Icon,
  label,
  active,
  badge = 0,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active: boolean;
  badge?: number;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      aria-current={active || undefined}
      aria-label={badge > 0 ? `${label}, ${String(badge)} running` : label}
      title={label}
      onClick={onClick}
      className={cn(
        "relative inline-flex size-[30px] shrink-0 items-center justify-center rounded-chip transition-colors duration-fast ease-out",
        active ? "bg-accent text-on-accent" : "text-text-2 hover:bg-bg-2 hover:text-text-1",
      )}
    >
      <Icon size={15} strokeWidth={1.9} aria-hidden />
      {badge > 0 ? (
        <span
          aria-hidden
          className="absolute right-[3px] top-[3px] size-[6px] rounded-full bg-accent ring-2 ring-bg-1"
        />
      ) : null}
    </button>
  );
}

/**
 * A row's actions — the four a *run* can honestly offer.
 *
 * Not rename or delete: these rows are `AgentRunSummary` projections of the run diary, and neither the
 * Gateway nor Workspace_Services has a route that renames or deletes a run — `updateSession`/
 * `deleteSession` act on a session record, which is a different thing with a different id. Offering
 * either would be a menu item that reports success and changes nothing.
 *
 * What is real: open it (the row's own click), copy its id, copy the read-only viewer link
 * (`share_session`, the same producer §2.6's share button uses), and stop it while it is still running.
 */
function RowActions(props: { session: SidebarSession; onOpen: () => void }) {
  return props.session.kind === "session" ? (
    <ConversationRowActions {...props} />
  ) : (
    <LegacyRowActions {...props} />
  );
}

function ConversationRowActions({
  session,
  onOpen,
}: {
  session: SidebarSession;
  onOpen: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(session.title);
  const renameOpening = useRef(false);
  const renameInput = useRef<HTMLInputElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);

  async function run(action: () => Promise<void>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The session action could not complete.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <span className="absolute right-[6px] top-[7px] opacity-0 transition-opacity duration-fast focus-within:opacity-100 group-hover/row:opacity-100">
        <Menu
          label={`Actions for ${session.title}`}
          onCloseAutoFocus={(event) => {
            if (renameOpening.current) event.preventDefault();
          }}
          trigger={
            <IconButton
              ref={menuTrigger}
              icon={MoreHorizontal}
              iconSize={12}
              size={20}
              tone="muted"
              label={`Actions for ${session.title}`}
              disabled={busy}
            />
          }
        >
          <MenuItem selected={false} onPick={onOpen}>
            Open session
          </MenuItem>
          <MenuItem
            selected={session.pinned === true}
            onPick={() => {
              void run(() => pinConversation(session.id, !session.pinned));
            }}
          >
            {session.pinned ? "Unpin session" : "Pin session"}
          </MenuItem>
          <MenuItem
            selected={false}
            onPick={() => {
              setTitle(session.title);
              setError(null);
              renameOpening.current = true;
              setRenaming(true);
            }}
          >
            Rename session
          </MenuItem>
          <MenuItem
            selected={false}
            onPick={() => {
              void run(() => archiveConversation(session.id, !session.archived));
            }}
          >
            {session.archived ? "Restore session" : "Archive session"}
          </MenuItem>
          <MenuItem
            selected={false}
            onPick={() => {
              void run(async () => {
                const exported = await exportConversation(session.id);
                if (typeof URL.createObjectURL !== "function") {
                  if (!(await copyText(exported.text)))
                    throw new Error(
                      "The clipboard is unavailable. Open this app in a supported browser to export.",
                    );
                  setNotice("Session JSON copied to the clipboard.");
                  return;
                }
                const url = URL.createObjectURL(
                  new Blob([exported.text], { type: "application/json" }),
                );
                const anchor = document.createElement("a");
                anchor.href = url;
                anchor.download = exported.filename;
                document.body.append(anchor);
                anchor.click();
                anchor.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1_000);
                setNotice("Session export started.");
              });
            }}
          >
            Export session
          </MenuItem>
          <MenuItem
            selected={false}
            onPick={() => {
              void run(async () => {
                if (!(await copyText(session.id)))
                  throw new Error("The session id could not be copied.");
                setNotice("Session id copied.");
              });
            }}
          >
            Copy session id
          </MenuItem>
        </Menu>
      </span>
      {error === null ? null : (
        <p role="alert" className="px-[9px] pb-2 font-ui text-[10.5px] leading-4 text-warn">
          {error}
        </p>
      )}
      {notice === null ? null : (
        <p role="status" className="px-[9px] pb-2 font-ui text-[10.5px] leading-4 text-text-3">
          {notice}
        </p>
      )}
      <Dialog.Root
        open={renaming}
        onOpenChange={(open) => {
          if (!busy) setRenaming(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-backdrop" />
          <Dialog.Content
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              renameInput.current?.focus();
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              renameOpening.current = false;
              menuTrigger.current?.focus();
            }}
            className="fixed left-1/2 top-1/3 z-50 w-[360px] max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-popover border border-border-2 bg-bg-1 p-4 shadow-2xl"
          >
            <Dialog.Title className="font-ui text-[13px] font-semibold text-text-1">
              Rename session
            </Dialog.Title>
            <Dialog.Description className="mt-1 font-ui text-[11.5px] text-text-3">
              Choose a title for this saved session.
            </Dialog.Description>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run(() => renameConversation(session.id, title)).then((saved) => {
                  if (saved) setRenaming(false);
                });
              }}
            >
              <label className="mt-3 block font-ui text-[11.5px] text-text-2">
                Session title
                <input
                  ref={renameInput}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={200}
                  disabled={busy}
                  className="mt-1 w-full rounded-chip border border-border bg-bg-2 px-2 py-1.5 text-text-1 outline-none focus:border-accent"
                />
              </label>
              {error === null ? null : (
                <p role="alert" className="mt-2 font-ui text-[11px] text-warn">
                  {error}
                </p>
              )}
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setRenaming(false)}
                  className="rounded-chip px-3 py-1.5 font-ui text-[11.5px] text-text-2"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy || title.trim().length === 0}
                  className="rounded-chip bg-accent px-3 py-1.5 font-ui text-[11.5px] text-on-accent disabled:opacity-50"
                >
                  {busy ? "Saving…" : "Save title"}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function LegacyRowActions({ session, onOpen }: { session: SidebarSession; onOpen: () => void }) {
  const [error, setError] = useState<string | null>(null);

  return (
    <span className="absolute right-[6px] top-[7px] opacity-0 transition-opacity duration-fast focus-within:opacity-100 group-hover/row:opacity-100">
      <Menu
        label={`Actions for ${session.title}`}
        trigger={
          <IconButton
            icon={MoreHorizontal}
            iconSize={12}
            size={20}
            tone="muted"
            label={`Actions for ${session.title}`}
          />
        }
      >
        <MenuItem selected={false} onPick={onOpen}>
          Open
        </MenuItem>
        <MenuItem
          selected={false}
          onPick={() => {
            void copyText(session.id);
          }}
        >
          Copy run id
        </MenuItem>
        <MenuItem
          selected={false}
          onPick={() => {
            setError(null);
            void shareSession(session.id)
              .then((share) => copyText(viewerUrl(share)))
              .catch((cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
              });
          }}
        >
          Copy share link
        </MenuItem>
        {session.state === "running" ? (
          <MenuItem
            selected={false}
            onPick={() => {
              setError(null);
              void postAgentCancel(session.id).catch((cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
              });
            }}
          >
            Stop this run
          </MenuItem>
        ) : null}
        {error === null ? null : <MenuNote>{error}</MenuNote>}
      </Menu>
    </span>
  );
}

/** lucide `folder` at 11px — small enough that the stroke width matters. */
function FolderGlyph() {
  return (
    <svg
      width={11}
      height={11}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0 text-text-3"
      aria-hidden
    >
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  );
}
