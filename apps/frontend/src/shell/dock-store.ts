/**
 * The dock's two tabs, and the real processes behind them — 01-shell.md §1.1.
 * Feature: zoc-agent-chat-rebuild.
 *
 * ## What was wrong
 *
 * `TerminalDock` drew a *picture* of a terminal: a hardcoded powerline prompt, one hardcoded command, and
 * four lines of Vitest output from `fixtures/terminal.ts`. Meanwhile `lib/terminal-manager.ts` — a complete
 * xterm + PTY implementation that spawns through the agent client, streams output back, forwards keystrokes
 * and resizes the pty on layout change — had no caller in the rebuilt shell at all. The dock was a
 * screenshot sitting on top of a working terminal.
 *
 * This module is the missing wiring. It owns the *serialisable* half — which panes exist, which one is
 * showing, what the Output tab last ran — and leaves the DOM and the socket to the manager, which is where
 * they belong.
 *
 * | Region | Producer |
 * |---|---|
 * | Terminal tab | `terminal-manager`: `spawnTerminal` → xterm, `onData` → `writeTerminal`, SSE → `term.write` |
 * | pane cwd | the workspace root; a pane started in a previous workspace is replaced, not reused |
 * | Output tab | `run_task` / `run_check`, the two commands Desktop_Core actually exposes |
 * | shell name | the profile the pane was spawned with |
 *
 * ## Why panes are ids, not objects
 *
 * The xterm instance, its PTY and its scrollback live in the manager, keyed by id, and they must survive a
 * tab switch — §1.1's dock is expected to keep a running command alive while the user reads a diff. So this
 * store holds ids and the manager holds everything that cannot be serialised. Unmounting a pane's DOM node
 * is not the same as killing its shell, and only `closePane` does the second.
 */

import { create } from "zustand";

import { disposeTerminal, getTerminalOutput } from "@/lib/terminal-manager";
import { runTaskCommand } from "@/lib/tauri-bridge";
import { evaluatePermission, type ActionRequest } from "@/lib/permissions-engine";
import { checkAction, getTrustConfig } from "@/lib/trust";

/** One shell pane. `title` is what the dock's label shows. */
export interface TerminalPane {
  id: string;
  title: string;
}

export interface TaskRun {
  root: string | null;
  /** The command line as it was run, so the Output tab can show what produced this. */
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** `false` while it is still running — Desktop_Core's `run_task` is blocking, so this is one flag. */
  done: boolean;
}

interface DockState {
  panes: readonly TerminalPane[];
  activePaneId: string | null;
  /** Collapsed keeps the 42px strip and drops the body. Distinct from closed, which unmounts the dock. */
  collapsed: boolean;
  /**
   * Two panes side by side in the one body — the `columns-2` button the export draws.
   *
   * A flag rather than a layout tree: the export draws one split and 01-shell.md asks for no more, and a
   * pane tree would be a general answer to a question nobody has asked. The second pane is whichever
   * follows the active one, so `split` needs no id of its own to stay consistent when a pane closes.
   */
  split: boolean;
  lastTask: TaskRun | null;
  runningTask: { command: string; root: string | null } | null;
}

const useDockStore = create<DockState>(() => ({
  panes: [],
  activePaneId: null,
  collapsed: false,
  split: false,
  lastTask: null,
  runningTask: null,
}));

export function useDock(): DockState {
  return useDockStore((state) => state);
}

export function readDock(): DockState {
  return useDockStore.getState();
}

let counter = 0;
let taskGeneration = 0;
let dockWorkspace: string | null | undefined;
let activeExecution: symbol | null = null;

/** Old completions never become output in a different workspace. A process remains occupied until it ends. */
export function bindDockWorkspace(root: string | null): void {
  if (dockWorkspace === root) return;
  dockWorkspace = root;
  taskGeneration += 1;
  useDockStore.setState({ lastTask: null });
}

/**
 * Add a pane and make it active. Returns its id.
 *
 * The id is a counter rather than a uuid because it is also the manager's key and appears in no URL; a
 * readable `terminal-2` is worth more in a debug session than 36 random characters.
 */
export function openPane(): string {
  counter += 1;
  const pane: TerminalPane = {
    id: `terminal-${String(counter)}`,
    title: `Terminal ${String(counter)}`,
  };
  useDockStore.setState((state) => ({
    panes: [...state.panes, pane],
    activePaneId: pane.id,
  }));
  return pane.id;
}

/** The active pane, opening the first one on demand — the dock has no useful empty state. */
export function ensurePane(): string {
  const { activePaneId, panes } = readDock();
  if (activePaneId !== null && panes.some((pane) => pane.id === activePaneId)) return activePaneId;
  return openPane();
}

export function selectPane(id: string): void {
  useDockStore.setState({ activePaneId: id });
}

/** Kill the shell *and* forget the pane. The `x` on a pane tab, not the dock's own close. */
export async function closePane(id: string): Promise<void> {
  useDockStore.setState((state) => {
    const panes = state.panes.filter((pane) => pane.id !== id);
    return {
      panes,
      activePaneId:
        state.activePaneId === id ? (panes[panes.length - 1]?.id ?? null) : state.activePaneId,
    };
  });
  // After the state change: the pane must leave the strip even if the kill fails, or a dead shell keeps
  // its tab for ever.
  await disposeTerminal(id);
}

export function setCollapsed(collapsed: boolean): void {
  useDockStore.setState({ collapsed });
}

export function toggleCollapsed(): void {
  useDockStore.setState((state) => ({ collapsed: !state.collapsed }));
}

/**
 * Split the body, opening a second shell if there is only one.
 *
 * Splitting with a single pane and then drawing half an empty body would be the control doing something
 * useless, so the split *is* "show me two", and it spawns the second one it needs. Un-splitting leaves
 * both shells running — the pane strip still switches between them.
 */
export function toggleSplit(): void {
  const state = readDock();
  if (!state.split && state.panes.length < 2) openPane();
  useDockStore.setState({ split: !state.split });
}

/**
 * The pane drawn beside the active one, or `null` when there is nothing to draw beside it.
 *
 * The one after the active pane, wrapping — so closing either half leaves a defined pair rather than a
 * dangling id, which is the whole reason `split` is a flag and not a second `activePaneId`.
 */
export function secondaryPaneId(state: DockState = readDock()): string | null {
  if (!state.split || state.panes.length < 2) return null;
  const index = state.panes.findIndex((pane) => pane.id === state.activePaneId);
  if (index === -1) return state.panes[0]?.id ?? null;
  return state.panes[(index + 1) % state.panes.length]?.id ?? null;
}

/** The buffer the `ellipsis` menu copies — the manager's captured output, not the DOM. */
export function paneOutput(id: string): string {
  return getTerminalOutput(id);
}

/** An inspectable permission identity; quoted arguments never become shell input. */
export function taskActionRequest(
  command: string,
  args: readonly string[],
  root: string | null,
): ActionRequest {
  return {
    kind: "task",
    argv: [command, ...args],
    name: [command, ...args]
      .map((part) => (part === "" || /\s|["\\]/u.test(part) ? JSON.stringify(part) : part))
      .join(" "),
    target: root ?? undefined,
    // A native process has a bounded lifetime, but it does not run in an isolated sandbox.
    sandboxable: false,
  };
}

/**
 * Run a task and publish its output to the Output tab.
 *
 * `run_task` is blocking on the Rust side, so this is not a stream: the row goes in with `done: false`, the
 * call resolves, and the same row is replaced with the result. That is the honest shape of the command that
 * exists — pretending to stream would mean inventing chunk boundaries.
 */
export async function runTask(
  command: string,
  args: readonly string[],
  cwd: string | null,
  root: string | null = cwd,
): Promise<boolean> {
  if (activeExecution !== null) return false;
  if (dockWorkspace === undefined) bindDockWorkspace(root);
  if (dockWorkspace !== root) return false;
  if (root === null) {
    useDockStore.setState({
      lastTask: {
        root,
        command: [command, ...args].join(" "),
        stdout: "",
        stderr: "Could not run the task. Open a workspace folder first.",
        exitCode: null,
        done: true,
      },
    });
    return false;
  }
  const execution = Symbol("task-execution");
  activeExecution = execution;
  const generation = taskGeneration;
  const line = [command, ...args].join(" ");
  useDockStore.setState({
    lastTask: { root, command: line, stdout: "", stderr: "", exitCode: null, done: false },
    runningTask: { command: line, root },
  });
  try {
    const request = taskActionRequest(command, args, root);
    const audited = checkAction(request, root);
    // Audit listeners can synchronously change the policy. Re-read after them, with no await or
    // store notification between this check and dispatch to the native process owner.
    const decision = evaluatePermission(getTrustConfig(root), request, root);
    if (generation !== taskGeneration || dockWorkspace !== root) return false;
    if (audited.effect !== "allow" || decision.effect !== "allow") {
      if (generation === taskGeneration && dockWorkspace === root)
        useDockStore.setState({
          lastTask: {
            root,
            command: line,
            stdout: "",
            stderr: (audited.effect !== "allow" ? audited : decision).reason,
            exitCode: null,
            done: true,
          },
        });
      return false;
    }
    const result = await runTaskCommand(command, [...args], cwd);
    if (generation !== taskGeneration || dockWorkspace !== root) return true;
    useDockStore.setState({
      lastTask:
        result === null
          ? {
              root,
              command: line,
              stdout: "",
              // `callOrNull` swallows the cause, so this says what is knowable rather than inventing one.
              stderr:
                "Desktop_Core could not run the task. Check the executable, arguments and workspace directory.",
              exitCode: null,
              done: true,
            }
          : {
              root,
              command: line,
              stdout: result.stdout,
              stderr: result.stderr,
              exitCode: result.code,
              done: true,
            },
    });
  } catch (cause) {
    if (generation === taskGeneration && dockWorkspace === root)
      useDockStore.setState({
        lastTask: {
          root,
          command: line,
          stdout: "",
          stderr: cause instanceof Error ? cause.message : "Could not run the task.",
          exitCode: null,
          done: true,
        },
      });
  } finally {
    if (activeExecution === execution) {
      activeExecution = null;
      useDockStore.setState({ runningTask: null });
    }
  }
  return true;
}

/** Test seam. */
export function resetDock(): void {
  counter = 0;
  taskGeneration += 1;
  dockWorkspace = undefined;
  useDockStore.setState(
    {
      panes: [],
      activePaneId: null,
      collapsed: false,
      split: false,
      lastTask: null,
      runningTask: null,
    },
    true,
  );
}
