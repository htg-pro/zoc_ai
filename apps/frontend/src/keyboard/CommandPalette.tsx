/**
 * The ⌘K command palette — 06-polish.md §6.2.
 *
 * "Add a command palette (⌘K) that searches sessions, settings pages, files and shortcuts, grouped, with
 * the matched substring in accent."
 *
 * ## Four groups, and what each one can actually do
 *
 * | Group | Source | Action |
 * |---|---|---|
 * | Screens | `screens/nav.ts` | switches the centre column |
 * | Settings | `features/settings/settingsNav.ts` | opens that settings page |
 * | Files | `fs_search` over the workspace | opens the file in the read-only viewer |
 * | Shortcuts | `keyboard/shortcuts.ts` | executes an available mounted action |
 *
 * Availability is shared with the capability registry. Missing mounted handlers, unavailable services,
 * unsupported actions, and permission decisions disable a row with its reason rather than closing the
 * palette after a no-op. Service owners must provide their verified action set.
 *
 * ## Why `cmdk` and not a hand-rolled list
 *
 * It is already a dependency, and it brings the two things a palette is judged on: a filtered, keyboard-
 * driven listbox with correct `aria-activedescendant`, and a dialog that traps focus. §6.2's "popups trap
 * focus, close on Esc, and restore focus to their trigger" is then a property of the library rather than
 * a hand-written trap this file would have to keep correct.
 *
 * The match highlight is ours: `cmdk` filters but does not mark, so {@link Highlight} splits the label on
 * the query and tints the hit accent.
 */

import { Description as DialogDescription, Title as DialogTitle } from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import { FileCode, Keyboard as KeyboardIcon, LayoutGrid } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  capabilityAvailability,
  runCapability,
  type CapabilityActionId,
  type CapabilityAvailability,
  type CapabilityHandlerMap,
  type CapabilitySnapshot,
  type ServiceVerification,
} from "@/features/capabilities";
import { openSettings, SETTINGS_NAV } from "@/features/settings/settingsNav";
import { fsSearchPaths } from "@/lib/tauri-bridge";
import { workspaceRelative } from "@/lib/paths";
import { cn } from "@/lib/utils";
import { useWorkingPage } from "@/screens/working-page-store";
import { goToScreen, type Screen } from "@/screens/nav";
import { requestOpenFile } from "@/shell/open-file";
import { filePaths, useTree } from "@/shell/tree-store";

import {
  commandAvailability,
  commandRevision,
  commandsForPalette,
  executeCommand,
  mountedHandlers,
  subscribeCommands,
} from "./command-registry";
import { usePaletteRequests } from "./palette-store";
import { formatShortcut, SHORTCUTS, useShortcuts } from "./shortcuts";

const SCREENS: readonly { screen: Screen; label: string }[] = [
  { screen: "overview", label: "Overview" },
  { screen: "new-session", label: "New session" },
  { screen: "agent-chat", label: "Agent chat" },
  { screen: "review", label: "Review changes" },
  { screen: "activity", label: "Activity" },
];

export interface CommandPaletteProps {
  /** Handlers for shortcut rows whose action belongs to a mounted surface. */
  handlers?: CapabilityHandlerMap;
  /** Verification and current permission/selection state published by the owning services. */
  capabilities?: CapabilitySnapshot;
  browserFiles?: boolean;
}

export function CommandPalette({ handlers = {}, capabilities = {}, browserFiles = false }: CommandPaletteProps = {}) {
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const tree = useTree();
  useSyncExternalStore(subscribeCommands, commandRevision);
  const [filesystem, setFilesystem] = useState<ServiceVerification>({
    status: "unverified",
    reason: "Workspace search has not been checked.",
  });
  useEffect(() => {
    let live = true;
    setFilesystem({ status: "unverified", reason: "Workspace search has not been checked." });
    if (!workspaceRoot || browserFiles) return;
    void fsSearchPaths(
      {
        query: "",
        is_regex: false,
        case_sensitive: false,
        whole_word: false,
        includes: [],
        excludes: [],
        use_gitignore: true,
        max_results: 1,
      },
      workspaceRoot,
    )
      .then(() => {
        if (live)
          setFilesystem({
            status: "ready",
            verifiedBy: "Desktop Core path-search response",
            supportedActions: ["file.search", "file.open"],
          });
      })
      .catch((cause: unknown) => {
        if (live)
          setFilesystem({
            status: "unavailable",
            reason: cause instanceof Error ? cause.message : "Workspace search is unavailable.",
          });
      });
    return () => {
      live = false;
    };
  }, [workspaceRoot, browserFiles]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const browserFilesystem: ServiceVerification = tree.root === workspaceRoot && workspaceRoot && (tree.nodes.length > 0 || (!tree.error && !tree.loading))
    ? { status: "ready", verifiedBy: "Local gateway file tree", supportedActions: ["file.search", "file.open"] }
    : { status: "unavailable", reason: tree.error ?? "The browser workspace files are unavailable." };
  const snapshot = {
    ...capabilities,
    services: {
      ...capabilities.services,
      filesystem: capabilities.services?.filesystem ?? (browserFiles ? browserFilesystem : filesystem),
    },
  };
  const latest = useRef({ handlers, capabilities: snapshot });
  latest.current = { handlers, capabilities: snapshot };

  const close = () => {
    setOpen(false);
    setQuery("");
    setActionError(null);
  };

  const environment = (local: CapabilityHandlerMap = {}) => ({
    snapshot: latest.current.capabilities,
    handlers: {
      ...mountedHandlers(),
      ...latest.current.handlers,
      "palette.open": close,
      ...local,
    },
  });

  const selectAction = (id: string, local: CapabilityHandlerMap = {}) => {
    setActionError(null);
    void executeCommand(id, () => environment(local)).then((result) => {
      if (result.status === "executed") close();
      else setActionError(result.status === "failed" ? result.reason : result.availability.reason);
    });
  };

  useShortcuts("global", {
    "palette.open": () => {
      setOpen((value) => !value);
    },
  });

  /* The other way in: `openPalette()` from a surface that has no business owning a keyboard shortcut — the
   * right panel's Search button. Skipped on the first render, because the count starts at 0 and a mount is
   * not a request. */
  const requests = usePaletteRequests();
  const seen = useRef(requests);
  useEffect(() => {
    if (requests === seen.current) return;
    seen.current = requests;
    setOpen(true);
  }, [requests]);

  /* File search is debounced and only asks once there is something to match. `fs_search` walks the
   * workspace, so firing it per keystroke would queue a walk per character. */
  useEffect(() => {
    const needle = query.trim();
    setFiles([]);
    if (!open || !workspaceRoot || needle.length < 2) {
      return;
    }
    if (browserFiles) {
      if (tree.root === workspaceRoot) {
        const text = needle.toLowerCase();
        setFiles(filePaths(tree).filter((path) => workspaceRelative(path, workspaceRoot).toLowerCase().includes(text)).slice(0, 8));
      }
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void runCapability("file.search", () => ({
        snapshot: latest.current.capabilities,
        handlers: {
          "file.search": async () => {
            const results = await fsSearchPaths(
              {
                query: needle,
                is_regex: false,
                case_sensitive: false,
                whole_word: false,
                includes: [],
                excludes: [],
                use_gitignore: true,
                max_results: 20,
              },
              workspaceRoot,
            );
            if (!cancelled) setFiles(results.files.slice(0, 8));
          },
        },
      })).then((result) => {
        if (!cancelled && result.status === "failed") setActionError(result.reason);
      });
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, workspaceRoot, capabilities.services?.filesystem, filesystem, browserFiles, tree]);

  const shortcuts = useMemo(
    () =>
      SHORTCUTS.filter((shortcut) => shortcut.where !== "element" || shortcut.scope !== "popup"),
    [],
  );

  const shortcutIds = new Set(shortcuts.map((shortcut) => shortcut.id));
  const connected = { ...mountedHandlers(), ...handlers };
  const additionalActions = commandsForPalette().filter(
    (action) =>
      (connected[action.id as CapabilityActionId] !== undefined || action.extension) &&
      !shortcutIds.has(action.id) &&
      !SCREENS.some((entry) => `screen.${entry.screen}` === action.id) &&
      !["file.open", "file.search", "chat.submit", "chat.cancel"].includes(action.id),
  );

  return (
    <Command.Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        else setOpen(true);
      }}
      label="Command palette"
      /* The same frame as every other popup in the app: bg-1, 1px border-2, the popover radius, and the
         backdrop `Command.Dialog` renders behind it. */
      className="fixed left-1/2 top-[18%] z-50 w-[560px] max-w-[calc(100vw-32px)] -translate-x-1/2 overflow-hidden rounded-popover border border-border-2 bg-bg-1 shadow-2xl"
    >
      <DialogTitle className="sr-only">Command palette</DialogTitle>
      <DialogDescription className="sr-only">
        Search screens, settings, files and connected actions. Unavailable actions show their
        reason.
      </DialogDescription>
      <div className="flex h-[38px] items-center gap-2 border-b border-border px-3">
        <Command.Input
          value={query}
          onValueChange={setQuery}
          placeholder="Search screens, settings, files and shortcuts"
          className="min-w-0 flex-1 bg-transparent font-ui text-[12.5px] text-text-1 outline-none placeholder:text-text-3"
        />
        <kbd className="font-mono text-[10px] text-text-3">Esc</kbd>
      </div>

      <Command.List className="zoc-scroll max-h-[320px] overflow-y-auto p-1">
        <Command.Empty className="px-3 py-6 text-center font-ui text-[11.5px] text-text-3">
          Nothing matches that.
        </Command.Empty>

        <Group heading="Screens">
          {SCREENS.map((entry) => (
            <Row
              key={entry.screen}
              icon={LayoutGrid}
              label={entry.label}
              query={query}
              availability={capabilityAvailability(
                `screen.${entry.screen}`,
                environment({
                  [`screen.${entry.screen}`]: () => goToScreen(entry.screen),
                }),
              )}
              onSelect={() =>
                selectAction(`screen.${entry.screen}`, {
                  [`screen.${entry.screen}`]: () => goToScreen(entry.screen),
                })
              }
            />
          ))}
        </Group>

        <Group heading="Settings">
          {SETTINGS_NAV.map((item) => (
            <Row
              key={item.id}
              icon={item.icon}
              label={item.label}
              hint="Settings"
              query={query}
              availability={capabilityAvailability(
                "settings.open",
                environment({
                  "settings.open": () => openSettings(item.id),
                }),
              )}
              onSelect={() =>
                selectAction("settings.open", {
                  "settings.open": () => openSettings(item.id),
                })
              }
            />
          ))}
        </Group>

        {files.length === 0 ? null : (
          <Group heading="Files">
            {files.map((path) => (
              <Row
                key={path}
                icon={FileCode}
                label={path}
                mono
                query={query}
                availability={capabilityAvailability(
                  "file.open",
                  environment({
                    "file.open": () => requestOpenFile(path),
                  }),
                )}
                onSelect={() =>
                  selectAction("file.open", {
                    "file.open": () => requestOpenFile(path),
                  })
                }
              />
            ))}
          </Group>
        )}

        <Group heading="Shortcuts">
          {shortcuts.map((shortcut) => {
            const local = shortcut.run === undefined ? {} : { [shortcut.id]: shortcut.run };
            const availability = commandAvailability(shortcut.id, environment(local));
            return (
              <Row
                key={shortcut.id}
                icon={KeyboardIcon}
                label={shortcut.label}
                hint={formatShortcut(shortcut)}
                query={query}
                availability={availability}
                onSelect={() => selectAction(shortcut.id as CapabilityActionId, local)}
              />
            );
          })}
        </Group>
        {additionalActions.length === 0 ? null : (
          <Group heading="Actions">
            {additionalActions.map((action) => (
              <Row
                key={action.id}
                icon={KeyboardIcon}
                label={action.label}
                query={query}
                availability={commandAvailability(action.id, environment())}
                onSelect={() => selectAction(action.id)}
              />
            ))}
          </Group>
        )}
      </Command.List>
      {actionError === null ? null : (
        <p
          role="alert"
          className="border-t border-border px-3 py-2 font-ui text-[11.5px] text-text-2"
        >
          {actionError}
        </p>
      )}
    </Command.Dialog>
  );
}

function Group({ heading, children }: { heading: string; children: React.ReactNode }) {
  return (
    <Command.Group
      heading={heading}
      className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:font-ui [&_[cmdk-group-heading]]:text-[9.5px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-[0.07em] [&_[cmdk-group-heading]]:text-text-3"
    >
      {children}
    </Command.Group>
  );
}

function Row({
  icon: Icon,
  label,
  hint,
  mono = false,
  query,
  availability = { available: true },
  onSelect,
}: {
  icon: typeof LayoutGrid;
  label: string;
  hint?: string;
  mono?: boolean;
  query: string;
  availability?: CapabilityAvailability;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      value={label}
      disabled={!availability.available}
      title={availability.available ? undefined : availability.reason}
      onSelect={onSelect}
      className="flex min-h-[30px] cursor-pointer items-center gap-2 rounded-chip px-2 py-1 data-[selected=true]:bg-bg-3 data-[disabled=true]:cursor-default data-[disabled=true]:opacity-60"
    >
      <Icon size={13} strokeWidth={1.9} className="shrink-0 text-text-3" aria-hidden />
      <span className="min-w-0 flex-1">
        <span
          className={cn("block truncate text-[11.5px] text-text-1", mono ? "font-mono" : "font-ui")}
        >
          <Highlight text={label} query={query} />
        </span>
        {availability.available ? null : (
          <span className="block text-[10px] leading-4 text-text-3">{availability.reason}</span>
        )}
      </span>
      {hint === undefined ? null : (
        <span className="shrink-0 font-mono text-[10px] text-text-3">{hint}</span>
      )}
    </Command.Item>
  );
}

/** §6.2's "matched substring in accent". Case-insensitive, first hit only — which is what was matched. */
export function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  if (needle.length === 0) return <>{text}</>;
  const at = text.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <span className="text-accent">{text.slice(at, at + needle.length)}</span>
      {text.slice(at + needle.length)}
    </>
  );
}
