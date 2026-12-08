/**
 * TerminalDock — 01-shell.md §1.1, measured from `app-screens.html` layers 1065 (frame 02), 5190 (04) and
 * 10620 (16). Frames 03 and 07 draw no dock.
 *
 * 238px occupied: a 42px tab strip plus a 196px body, with a 1px top border. Its authored width, 1018px, is
 * 1600 − 252 − 330 — the centre column exactly. So `w-full`, and the parent decides.
 *
 * ## This used to be a picture of a terminal
 *
 * The first version drew the export literally: a hardcoded powerline prompt, one hardcoded command and four
 * lines of Vitest output from `fixtures/terminal.ts`, with a CSS-animated block cursor that never moved.
 * `lib/terminal-manager.ts` — xterm, a real PTY through the agent client, keystrokes forwarded, output
 * streamed, the pty resized on layout change — was sitting unused. So the dock now **mounts that**, and the
 * fixture is gone.
 *
 * What the export drew and this keeps: the two tabs, the 42px strip, the shell label, and the six buttons.
 * What it necessarily drops: the drawn prompt and cursor. A real shell prints its own prompt, and the
 * segments in the export (`main`, `✘!?`, `v0.9.2`, `cuda 12.4`, `38 tok/s`) are a *user's* powerline theme —
 * drawing our own on top of whatever `$PS1` emits would double every prompt line.
 *
 * ## Two tab idioms in one shell
 *
 * The dock fills a pill; `RightPanel` underlines with a 2px accent bar. Both are drawn, deliberately
 * different, and must not be unified.
 */

import {
  ChevronDown,
  Columns2,
  Copy,
  Ellipsis,
  ListChecks,
  Plus,
  SquareTerminal,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { EmptyState, IconButton, Menu, MenuItem, MenuNote } from "@/components/ui";
import { chordFor, chordOf, shortcutById } from "@/keyboard/shortcuts";
import { terminalHeader } from "@/lib/terminal-header";
import { getTrustConfig, subscribeTrust } from "@/lib/trust";
import {
  collapseCarriageReturns,
  parseTerminalOutput,
  type Annotation,
} from "@/features/terminal/output-parser";
import { useAgentTerminal } from "@/features/terminal/useAgentTerminal";
import { commandReceiptsOf } from "@/features/terminal/command-receipts";
import { bindCommands } from "@/keyboard/command-registry";
import { terminalMatchesWorkspace } from "@/lib/terminal-cwd";
import { copyText } from "@/lib/clipboard";
import { MISSING } from "@/lib/format-elapsed";
import {
  clearTerminal,
  ensureTerminalCwd,
  mountTerminal,
  getTerminalCwd,
  getTerminalState,
  restartTerminal,
  subscribeTerminalState,
  unmountTerminal,
} from "@/lib/terminal-manager";
import { cn } from "@/lib/utils";
import { useAgentChat } from "@/screens/agent-chat-store";
import { useWorkingPage } from "@/screens/working-page-store";
import {
  closePane,
  ensurePane,
  openPane,
  paneOutput,
  bindDockWorkspace,
  secondaryPaneId,
  selectPane,
  toggleCollapsed,
  toggleSplit,
  useDock,
} from "@/shell/dock-store";
import {
  activeTarget,
  discoverTasks,
  processTaskUnavailable,
  runDiscoveredTask,
  useTasks,
} from "@/shell/tasks-store";
import { useLayout } from "@/shell/layout";
import { requestOpenFile } from "@/shell/open-file";

/**
 * The shell each pane is spawned with.
 *
 * A portable host executable, with an accurate name. No shell/environment probe exists in the renderer.
 * Feature: zoc-agent-chat-rebuild.
 */
const PROFILE = /Win/i.test(navigator.userAgent || navigator.platform || "")
  ? { id: "default", name: "Command Prompt", command: "cmd.exe", args: [] }
  : { id: "default", name: "POSIX shell", command: "/bin/sh", args: [] };

/** Which registry chord a keystroke is, for the four the dock binds on its own element. */
function dockAction(event: React.KeyboardEvent<HTMLElement>): string | null {
  const chord = chordOf(event);
  for (const id of [
    "terminal.split",
    "terminal.closePane",
    "terminal.nextPane",
    "terminal.prevPane",
  ]) {
    const shortcut = shortcutById(id);
    if (shortcut !== undefined && chordFor(shortcut) === chord) return id;
  }
  return null;
}

export function TerminalDock() {
  const { terminalTab, setTerminalTab, toggleTerminal } = useLayout();
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const dock = useDock();
  const { panes, activePaneId, collapsed } = dock;
  const lastTask = dock.lastTask?.root === workspaceRoot ? dock.lastTask : null;
  const secondary = secondaryPaneId(dock);
  const chat = useAgentChat();
  const terminalConnection = useSyncExternalStore(
    (notify) => (activePaneId ? subscribeTerminalState(activePaneId, notify) : () => undefined),
    () => getTerminalState(activePaneId ?? ""),
  );
  useEffect(() => {
    bindDockWorkspace(workspaceRoot);
  }, [workspaceRoot]);

  // Canonical process receipts and older diary frames share a read-only output view.
  // The interactive PTY remains a separate process; inspecting receipts never writes shell input.
  const commandEvents = chat.turns.flatMap((turn) =>
    turn.events.filter(
      (event): event is Extract<typeof event, { type: "command" }> => event.type === "command",
    ),
  );
  useAgentTerminal({
    commandEvents,
    canonicalReceipts: commandReceiptsOf(chat.turns),
    feedIdentity: `${workspaceRoot ?? ""}:${chat.sessionId ?? chat.turns[0]?.id ?? ""}`,
    workspaceRoot,
    enabled:
      activePaneId !== null &&
      chat.workspaceRoot === workspaceRoot &&
      terminalConnection.status !== "starting" &&
      terminalMatchesWorkspace(getTerminalCwd(activePaneId), workspaceRoot),
    focusedPaneId: activePaneId,
    sessionIdOf: (paneId) => paneId,
    onFocusChange: selectPane,
  });
  const header = terminalHeader({
    resolvedRoot: workspaceRoot,
    holder: null,
    exitCode: lastTask?.done === true ? lastTask.exitCode : null,
  });
  const [copied, setCopied] = useState(false);

  /* One pane on first open. Not in the store's initial state: creating it there would spawn a shell as soon
   * as any module imported the store, including in a test that never opens the dock. */
  useEffect(() => {
    ensurePane();
  }, []);

  const activePane = panes.find((pane) => pane.id === activePaneId) ?? null;

  return (
    <section
      aria-label="Terminal"
      /* The four pane chords, on this element rather than on the window: ⌘W here must close a pane, and
         ⌘W over the settings popup must not. `useShortcuts` binds window scopes; `where: "element"`
         entries are the surface's own, which is what this handler is. */
      onKeyDown={(event) => {
        const action = dockAction(event);
        if (action === null) return;
        event.preventDefault();
        if (action === "terminal.split") toggleSplit();
        if (action === "terminal.closePane" && activePaneId !== null) void closePane(activePaneId);
        if (action === "terminal.nextPane" || action === "terminal.prevPane") {
          const index = panes.findIndex((pane) => pane.id === activePaneId);
          const step = action === "terminal.nextPane" ? 1 : -1;
          const next = panes[(index + step + panes.length) % Math.max(1, panes.length)];
          if (next !== undefined) selectPane(next.id);
        }
      }}
      className={cn(
        "flex w-full shrink-0 flex-col border-t border-border bg-bg-0",
        collapsed ? "h-[42px]" : "h-dock",
      )}
    >
      <div className="flex h-[42px] shrink-0 flex-row items-center gap-[6px] border-b border-border bg-bg-1 px-[10px]">
        <DockTab
          label="Output"
          active={terminalTab === "output"}
          onClick={() => {
            setTerminalTab("output");
          }}
        />
        <DockTab
          label="Terminal"
          active={terminalTab === "terminal"}
          onClick={() => {
            setTerminalTab("terminal");
          }}
        />

        {/* One chip per pane, once there is more than one. A single pane needs no switcher, and the export
            draws none — this appears with the second `plus`. */}
        {panes.length > 1 && terminalTab === "terminal"
          ? panes.map((pane) => (
              <div
                key={pane.id}
                className={cn(
                  "flex shrink-0 items-center gap-1 rounded-chip px-1 font-mono text-[10.5px] transition-colors duration-fast ease-out",
                  pane.id === activePaneId
                    ? "bg-bg-3 text-text-1"
                    : "text-text-3 hover:bg-bg-2 hover:text-text-2",
                )}
              >
                <button
                  type="button"
                  aria-pressed={pane.id === activePaneId}
                  onClick={() => selectPane(pane.id)}
                  className="flex items-center gap-1 rounded-chip px-1 py-1 focus-visible:outline-accent"
                >
                  <SquareTerminal size={11} strokeWidth={1.9} aria-hidden />
                  {pane.title}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${pane.title}`}
                  onClick={() => void closePane(pane.id)}
                  className="rounded-chip px-1 text-text-3 hover:text-del focus-visible:outline-accent"
                >
                  ×
                </button>
              </div>
            ))
          : null}

        {/* flex-1 + justify-end: the tabs hug the left padding, this hugs the right. */}
        <div className="flex flex-1 flex-row items-center justify-end gap-[6px]">
          <TerminalIcon size={13} strokeWidth={1.9} className="shrink-0 text-text-3" aria-hidden />
          {/* The cwd rather than the profile name: a shell's directory is the fact a user checks before
              running something, and `PROFILE.name` never changes. `—` when no folder is open, because a
              pane spawned without one is in whatever directory the host started in. */}
          <span
            className="max-w-[220px] truncate font-mono text-[11px] text-text-2"
            title={header.cwd ?? "No workspace folder is open."}
          >
            {header.cwd === null ? MISSING : header.cwd}
          </span>
          {header.occupancy === null ? null : (
            <span
              className="shrink-0 rounded-chip border border-warn/40 p-[2px_6px] font-ui text-[10px] text-warn"
              title={`Run ${header.occupancy.runId} is using the terminal.`}
            >
              {header.occupancy.label}
            </span>
          )}
          {header.exit === null ? null : (
            <span className="shrink-0 font-mono text-[10px] text-del">
              {`exit ${String(header.exit.code)}`}
            </span>
          )}
          <TaskMenu workspaceRoot={workspaceRoot} onRan={() => setTerminalTab("output")} />
          <IconButton
            icon={Plus}
            iconSize={13}
            label="New terminal"
            onClick={() => {
              openPane();
              setTerminalTab("terminal");
            }}
          />
          <IconButton
            icon={ChevronDown}
            iconSize={13}
            label={collapsed ? "Expand terminal" : "Collapse terminal"}
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
          />
          {/* Real, and horizontal — which is why the old objection ("a second mount point in this 196px
              body") does not apply: two hosts side by side leave the 196px height alone, and
              `TerminalPane` already mounts by id, so a second host is a second mount point. */}
          <IconButton
            icon={Columns2}
            iconSize={13}
            label={dock.split ? "Unsplit terminal" : "Split terminal"}
            active={dock.split}
            title={
              dock.split
                ? "Back to one pane. Both shells keep running."
                : "Show two shells side by side — a second one is started if you only have one."
            }
            onClick={() => {
              toggleSplit();
              setTerminalTab("terminal");
            }}
          />
          <IconButton
            icon={Trash2}
            iconSize={13}
            label="Clear terminal"
            onClick={() => {
              if (activePane !== null) clearTerminal(activePane.id);
            }}
          />
          <IconButton
            icon={copied ? Copy : Ellipsis}
            iconSize={13}
            label={copied ? "Buffer copied" : "Copy the terminal buffer"}
            onClick={() => {
              if (activePane === null) return;
              void copyText(paneOutput(activePane.id)).then(setCopied);
            }}
          />
          <IconButton icon={X} iconSize={13} label="Close terminal" onClick={toggleTerminal} />
        </div>
      </div>

      {collapsed ? null : terminalTab === "terminal" ? (
        activePane === null ? (
          <EmptyState
            icon={SquareTerminal}
            title="No terminal open"
            hint="Use New terminal to start a shell in this workspace."
          />
        ) : secondary === null ? (
          <TerminalPane paneId={activePane.id} workspaceRoot={workspaceRoot} />
        ) : (
          /* Split: two hosts, a hairline between them. Each keeps its own xterm element, so switching
             back to one pane leaves both shells and their scrollback alive. */
          <div className="flex min-h-0 flex-1 flex-row">
            <TerminalPane paneId={activePane.id} workspaceRoot={workspaceRoot} />
            <div aria-hidden className="w-px shrink-0 bg-border" />
            <TerminalPane paneId={secondary} workspaceRoot={workspaceRoot} />
          </div>
        )
      ) : (
        <OutputBody task={lastTask} />
      )}
    </section>
  );
}

/**
 * The dock's run-task menu — `lib/tasks.ts` and `lib/run-targets.ts`, finally with a caller.
 *
 * Here rather than in the status bar: §1.2's item list is nine drawn items and this is a tenth, while the
 * Output tab beside it is where a task's stdout, exit code and problem matches already land. The control
 * and its consequence are one region apart.
 *
 * Discovery is deferred to the first open. Six `fs_read_text` calls is nothing to do on demand and
 * something to avoid doing on every dock mount.
 */
function TaskMenu({ workspaceRoot, onRan }: { workspaceRoot: string | null; onRan: () => void }) {
  useSyncExternalStore(subscribeTrust, () => getTrustConfig(workspaceRoot));
  const { targets, discovering, running } = useTasks();
  const { runningTask } = useDock();
  const active = activeTarget();
  useEffect(
    () =>
      bindCommands([
        {
          id: "terminal.tasks.refresh",
          label: "Refresh workspace process tasks",
          run: () => discoverTasks(workspaceRoot, true),
          unavailable: () => (workspaceRoot ? null : "Open a workspace folder first."),
        },
        ...(targets ?? []).map((target) => ({
          id: `terminal.task:${target.id}`,
          label: `Run process task: ${target.label}`,
          run: async () => {
            onRan();
            await runDiscoveredTask(target.id, workspaceRoot);
          },
          unavailable: () => processTaskUnavailable(target.id, workspaceRoot),
        })),
      ]),
    [targets, workspaceRoot, onRan],
  );

  return (
    <Menu
      label="Run a task"
      trigger={
        <IconButton
          icon={ListChecks}
          iconSize={13}
          label="Run a task"
          title={active === null ? "Run a task from this workspace" : `Run ${active.label}`}
          onClick={() => {
            void discoverTasks(workspaceRoot, true);
          }}
        />
      }
    >
      {targets === null || discovering ? (
        <MenuNote>Reading this workspace&apos;s task files…</MenuNote>
      ) : targets.length === 0 ? (
        <MenuNote>
          No tasks declared. npm scripts, Cargo, a Makefile, pyproject or a tasks.json all count.
        </MenuNote>
      ) : (
        targets.map((target) => {
          const reason = processTaskUnavailable(target.id, workspaceRoot);
          return reason ? (
            <MenuNote key={target.id}>{`${target.label}: ${reason}`}</MenuNote>
          ) : (
            <MenuItem
              key={target.id}
              selected={target.id === active?.id}
              onPick={() => {
                if (processTaskUnavailable(target.id, workspaceRoot)) return;
                onRan();
                /* The dock's own runner: `run_task` is blocking on the Rust side, so the Output tab shows
                 * "running…" until it finishes and then the exit code it finished on. */
                void runDiscoveredTask(target.id, workspaceRoot);
              }}
            >
              {`${target.label} · ${target.detail}`}
            </MenuItem>
          );
        })
      )}
      {runningTask === null ? null : (
        <MenuNote>{`${running ?? runningTask.command} is running. Output appears when it ends; the timeout is 15 minutes.`}</MenuNote>
      )}
    </Menu>
  );
}

function DockTab({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      // Padding, radius and size are identical in both states: the pill must not grow when selected, or
      // the strip jitters on every tab change.
      className={cn(
        "w-fit shrink-0 rounded-control px-[10px] py-[5px] font-ui text-[11.5px] transition-colors duration-fast ease-out",
        active ? "bg-bg-3 font-medium text-text-1" : "font-normal text-text-3 hover:text-text-2",
      )}
    >
      {label}
    </button>
  );
}

/**
 * One live shell, mounted into this div.
 *
 * The xterm element is the manager's, moved in and out of this host rather than re-created: that is what
 * keeps a running command and its scrollback alive across a tab switch, a collapse, and a dock close.
 *
 * `ensureTerminalCwd` rather than `createTerminal`, because a pane spawned in a previous workspace is still
 * sitting in that directory — the manager replaces it rather than silently running the next command against
 * the wrong project.
 */
function TerminalPane({ paneId, workspaceRoot }: { paneId: string; workspaceRoot: string | null }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const state = useSyncExternalStore(
    (notify) => subscribeTerminalState(paneId, notify),
    () => getTerminalState(paneId),
  );

  useEffect(() => {
    const node = host.current;
    if (node === null) return;
    let live = true;
    void ensureTerminalCwd(paneId, PROFILE, workspaceRoot)
      .then(() => {
        if (live) mountTerminal(paneId, node);
      })
      .catch((cause: unknown) => {
        if (live)
          setError(cause instanceof Error ? cause.message : "Could not start the terminal.");
      });
    return () => {
      live = false;
      // Unmount, never kill: the shell keeps running and its buffer is intact when the tab comes back.
      unmountTerminal(paneId);
    };
  }, [paneId, workspaceRoot]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-[8px] border-b border-border px-[8px] py-[4px] font-ui text-[11px] text-text-3">
        <span role="status" className="min-w-0 flex-1 truncate">
          {error ??
            `${PROFILE.name} · ${state.status}${state.message ? ` · ${state.message}` : ""}`}
        </span>
        <button
          type="button"
          disabled={!workspaceRoot || retrying || (state.status === "starting" && !error)}
          className="shrink-0 rounded-control px-[6px] py-[3px] text-accent hover:bg-accent-soft disabled:opacity-50"
          onClick={() => {
            const node = host.current;
            if (!node || retrying) return;
            setRetrying(true);
            setError(null);
            void restartTerminal(paneId, PROFILE, workspaceRoot)
              .then(() => {
                if (host.current === node) mountTerminal(paneId, node);
              })
              .catch((cause: unknown) => {
                if (host.current === node)
                  setError(
                    cause instanceof Error ? cause.message : "Could not restart the terminal.",
                  );
              })
              .finally(() => setRetrying(false));
          }}
        >
          {state.status === "running" ? "Restart terminal" : "Retry terminal"}
        </button>
      </div>
      <div ref={host} className="min-h-0 flex-1 overflow-hidden px-2 py-1" />
    </div>
  );
}

/** The Output tab: whatever `run_task` last produced, exit code included. */
function OutputBody({ task }: { task: ReturnType<typeof useDock>["lastTask"] }) {
  if (task === null) {
    return (
      <EmptyState
        icon={SquareTerminal}
        title="No task output yet"
        hint="Run a task or a check and its output lands here, with the exit code it finished on."
      />
    );
  }
  const failed = task.done && task.exitCode !== 0;
  return (
    <div className="zoc-scroll flex flex-1 flex-col gap-[5px] overflow-auto px-4 py-3">
      <div className="flex shrink-0 flex-row items-center gap-2">
        <span className="font-mono text-[12px] font-semibold text-accent">❯</span>
        <span className="min-w-0 truncate font-mono text-[12px] text-text-1">{task.command}</span>
        <span
          className={cn(
            "ml-auto shrink-0 font-mono text-[10.5px]",
            !task.done ? "text-text-3" : failed ? "text-del" : "text-add",
          )}
        >
          {!task.done
            ? "running…"
            : `exit ${task.exitCode === null ? MISSING : String(task.exitCode)}`}
        </span>
      </div>
      {/* `pre`, not `nowrap`: a test summary is right-aligned with leading spaces, and `nowrap` eats them.
          The lines are annotated by `features/terminal/output-parser.ts` — a tested detector for file
          paths, URLs and test summaries that nothing rendered, so a `src/app.ts:12:5` in a failing test's
          output was text the user had to find by hand. */}
      {task.stdout.length === 0 ? null : <OutputLines text={task.stdout} tone="text-text-2" />}
      {task.stderr.length === 0 ? null : <OutputLines text={task.stderr} tone="text-del" />}
    </div>
  );
}

/**
 * One stream of task output, with its annotations made clickable.
 *
 * A path opens in the read-only viewer, which is the shell's one destination for a file and already the
 * palette's and the Problems view's. A URL is left as text: this window has no browser to hand it to and
 * `net_guard` exists to stop the app fetching arbitrary hosts, so a link that did nothing would be worse
 * than a legible address. A test summary is tinted rather than linked — it is a count, not a target.
 *
 * `collapseCarriageReturns` first: a progress line that rewrote itself with a carriage return is one line
 * on a terminal and would otherwise render as every frame it drew.
 */
function OutputLines({ text, tone }: { text: string; tone: string }) {
  return (
    <pre className={cn("whitespace-pre font-mono text-[11.5px]", tone)}>
      {parseTerminalOutput(text).map((line, index) => (
        <div key={index}>{renderAnnotated(line.text, line.annotations)}</div>
      ))}
    </pre>
  );
}

/** Split one line into plain runs and the annotated spans between them, in order. */
function renderAnnotated(raw: string, annotations: readonly Annotation[]): React.ReactNode {
  const text = collapseCarriageReturns(raw);
  // Offsets are into the raw line; a collapsed progress line is shorter, so its spans no longer apply.
  if (annotations.length === 0 || text !== raw) return text;
  const out: React.ReactNode[] = [];
  let cursor = 0;
  for (const [index, annotation] of annotations.entries()) {
    if (annotation.start < cursor || annotation.end > text.length) continue;
    if (annotation.start > cursor) out.push(text.slice(cursor, annotation.start));
    const body = text.slice(annotation.start, annotation.end);
    out.push(
      annotation.type === "path" ? (
        <button
          key={index}
          type="button"
          title={`Open ${annotation.path}`}
          onClick={() => {
            requestOpenFile(
              annotation.path,
              annotation.line === undefined
                ? undefined
                : { line: annotation.line, column: annotation.column ?? 1 },
            );
          }}
          className="text-accent underline decoration-dotted underline-offset-2 hover:decoration-solid"
        >
          {body}
        </button>
      ) : (
        <span key={index} className={annotation.type === "test-summary" ? "text-add" : "text-info"}>
          {body}
        </span>
      ),
    );
    cursor = annotation.end;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}
