import { create } from "zustand";

/* The shell's layout state — 01-shell.md §1.1.
 *
 * Deliberately *not* in `src/lib/settings.ts`. That registry is searchable from
 * Settings, and "Right panel open" is not a setting anyone would go looking for:
 * it is where you left the window. Putting it there would add three rows to
 * settings search that no one can act on usefully, and would round-trip a
 * sidebar collapse through disk-backed scope merging.
 *
 * §1.1's acceptance list asks that the toggles persist across a reload, so this
 * writes one JSON blob to localStorage on change. Nothing here is per-workspace:
 * chrome geometry is a property of the window, not the project.
 */

const KEY = "zoc.shell.layout";

/* The export draws two tabs — `Changes` and `Files` — in a measured 224px strip, and §1.1 lists
 * "Context · Files · Tools". Both are represented: the four drawn-width tabs stay in the strip and the
 * three views that arrived with real producers (search over `fs_search`, problems over the LSP bridge,
 * a timeline over `git_log` + checkpoints) hang off an overflow menu rather than squeezing seven tabs
 * into 330px. */
export type RightPanelTab =
  | "changes"
  | "files"
  | "context"
  | "tools"
  | "search"
  | "problems"
  | "timeline";

/** The four in the strip; the rest are in the overflow menu. */
export const RIGHT_PANEL_TABS: readonly RightPanelTab[] = ["changes", "files", "context", "tools"];

export const RIGHT_PANEL_MORE: readonly RightPanelTab[] = ["search", "problems", "timeline"];

export const RIGHT_PANEL_LABEL: Readonly<Record<RightPanelTab, string>> = {
  changes: "Changes",
  files: "Files",
  context: "Context",
  tools: "Tools",
  search: "Search",
  problems: "Problems",
  timeline: "Timeline",
};
export type TerminalTab = "output" | "terminal";
/** The two status-bar popovers. One slot, so opening either closes the other. */
export type StatusPopover = "resources" | "connections" | null;

interface Persisted {
  sidebarCollapsed: boolean;
  rightPanelOpen: boolean;
  terminalOpen: boolean;
  rightPanelTab: RightPanelTab;
  terminalTab: TerminalTab;
}

const DEFAULTS: Persisted = {
  sidebarCollapsed: false,
  rightPanelOpen: true,
  terminalOpen: false,
  rightPanelTab: "changes",
  terminalTab: "output",
};

/* jsdom's localStorage in this suite is a plain object with no methods (see
 * `vitest.config.ts`), and a packaged webview can refuse storage outright. Both
 * failures look the same from here, so every access is guarded and a failure
 * degrades to the defaults rather than blanking the shell. */
/** A stored tab name that is no longer a tab (an old build wrote "tools") would
 * otherwise pass `??` untouched and render a panel with no body. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function readStored(): Persisted {
  try {
    const raw = globalThis.localStorage?.getItem?.(KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<Persisted>;
    return {
      sidebarCollapsed: parsed.sidebarCollapsed ?? DEFAULTS.sidebarCollapsed,
      rightPanelOpen: parsed.rightPanelOpen ?? DEFAULTS.rightPanelOpen,
      terminalOpen: parsed.terminalOpen ?? DEFAULTS.terminalOpen,
      rightPanelTab: oneOf(
        parsed.rightPanelTab,
        [...RIGHT_PANEL_TABS, ...RIGHT_PANEL_MORE],
        DEFAULTS.rightPanelTab,
      ),
      terminalTab: oneOf(parsed.terminalTab, ["output", "terminal"], DEFAULTS.terminalTab),
    };
  } catch {
    return DEFAULTS;
  }
}

function write(state: Persisted): void {
  try {
    const { sidebarCollapsed, rightPanelOpen, terminalOpen, rightPanelTab, terminalTab } = state;
    globalThis.localStorage?.setItem?.(
      KEY,
      JSON.stringify({
        sidebarCollapsed,
        rightPanelOpen,
        terminalOpen,
        rightPanelTab,
        terminalTab,
      }),
    );
  } catch {
    // Layout is a convenience. Losing it is not worth a thrown render.
  }
}

interface LayoutState extends Persisted {
  /** Transient: never persisted, so the app never boots with a popover open. */
  popover: StatusPopover;
  toggleSidebar: () => void;
  toggleRightPanel: () => void;
  toggleTerminal: () => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setTerminalTab: (tab: TerminalTab) => void;
  /** Passing the popover already open closes it, which is what a toggle button needs. */
  setPopover: (next: StatusPopover) => void;
}

export const useLayout = create<LayoutState>((set, get) => {
  /** Applies a change and mirrors it to disk in one step, so no caller can forget. */
  const commit = (patch: Partial<Persisted>) => {
    set(patch);
    write(get());
  };

  return {
    ...readStored(),
    popover: null,
    toggleSidebar: () => commit({ sidebarCollapsed: !get().sidebarCollapsed }),
    toggleRightPanel: () => commit({ rightPanelOpen: !get().rightPanelOpen }),
    toggleTerminal: () => commit({ terminalOpen: !get().terminalOpen }),
    setRightPanelTab: (rightPanelTab) => commit({ rightPanelTab }),
    setTerminalTab: (terminalTab) => commit({ terminalTab }),
    setPopover: (next) => set({ popover: get().popover === next ? null : next }),
  };
});

/** Test seam: forget both the store and the stored blob. */
export function resetLayout(): void {
  try {
    globalThis.localStorage?.removeItem?.(KEY);
  } catch {
    /* nothing stored, nothing to forget */
  }
  useLayout.setState({ ...DEFAULTS, popover: null });
}
