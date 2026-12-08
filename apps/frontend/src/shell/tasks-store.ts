/**
 * The tasks this workspace can run, discovered from the files that declare them.
 * Feature: zoc-agent-chat-rebuild.
 *
 * `lib/tasks.ts` has five parsers — `.vscode/tasks.json`, `.zoc/tasks.json`, npm scripts, Cargo,
 * Makefile, Python — and `lib/run-targets.ts` orders and selects between them. Both were written, tested
 * and read by nothing, so a workspace with a `pnpm test` script had no way to run it from the app: the
 * dock's `run_task` existed, and nothing ever told it what to run.
 *
 * ## Read on demand, not on a timer
 *
 * Six `fs_read_text` calls per discovery, and a task list changes when someone edits a manifest. The dock
 * discovers when it first needs the menu and on a workspace change; there is no watcher, because a stale
 * entry costs one failed run and a watcher costs a subscription per window.
 *
 * ## Debug configurations are not offered
 *
 * `buildRunTargets` takes launch configs first and this passes `[]`. There is no debug adapter in this
 * build — nothing would attach — so a "Launch Program" row would be a target that cannot run. Tasks are
 * the half that has a producer: `run_task` spawns them and their output lands in the dock's Output tab,
 * where the problem matchers already read it.
 */

import { create } from "zustand";

import { buildRunTargets, defaultRunTarget, type RunTarget } from "@/lib/run-targets";
import { fsReadText, isTauri } from "@/lib/tauri-bridge";
import { evaluatePermission } from "@/lib/permissions-engine";
import { getTrustConfig } from "@/lib/trust";
import {
  dedupeTasks,
  detectCargo,
  detectMake,
  detectNpmScripts,
  detectPython,
  parseTasksJson,
  resolveProcessTask,
  type Task,
} from "@/lib/tasks";
import { bindDockWorkspace, readDock, runTask, taskActionRequest } from "./dock-store";

/** Where a task can be declared, and which parser reads it. */
const SOURCES: readonly { file: string; parse: (text: string, root: string) => Task[] }[] = [
  { file: ".vscode/tasks.json", parse: (text) => parseTasksJson(text, "vscode") },
  { file: ".zoc/tasks.json", parse: (text) => parseTasksJson(text, "zoc") },
  { file: "package.json", parse: (text) => detectNpmScripts(text) },
  { file: "Cargo.toml", parse: (text) => detectCargo(text) },
  { file: "Makefile", parse: (text) => detectMake(text) },
  { file: "pyproject.toml", parse: (text) => detectPython(text) },
];

interface TasksState {
  /** `null` before the first discovery — different from a workspace that declares none. */
  targets: readonly RunTarget[] | null;
  tasks: readonly Task[];
  selectedId: string | null;
  discovering: boolean;
  /** Which target is running, so its row can say so. `run_task` is blocking, so at most one. */
  running: string | null;
  root: string | null;
}

const EMPTY: TasksState = {
  targets: null,
  tasks: [],
  selectedId: null,
  discovering: false,
  running: null,
  root: null,
};

const useTasksStore = create<TasksState>(() => EMPTY);
let loadGeneration = 0;

export function useTasks(): TasksState {
  return useTasksStore((state) => state);
}

export function readTasks(): TasksState {
  return useTasksStore.getState();
}

export function resetTasks(): void {
  loadGeneration += 1;
  useTasksStore.setState(EMPTY, true);
}

export function selectTarget(id: string): void {
  useTasksStore.setState({ selectedId: id });
}

/** The target the run button would run: the explicit selection while it still exists, else the first. */
export function activeTarget(state: TasksState = readTasks()): RunTarget | null {
  return defaultRunTarget([...(state.targets ?? [])], state.selectedId);
}

/**
 * Read every declaring file and publish what parsed.
 *
 * A missing file is the normal case for five of the six, so `fsReadText` answering `null` contributes
 * nothing rather than failing the pass. Re-discovering for the same root is skipped: the menu asks on
 * every open and six reads per open would be six syscalls for a list that has not changed.
 */
export async function discoverTasks(root: string | null, force = false): Promise<void> {
  bindDockWorkspace(root);
  const current = readTasks();
  if (root === null) {
    loadGeneration += 1;
    useTasksStore.setState({ ...EMPTY, targets: [] });
    return;
  }
  if (!force && current.root === root && current.targets !== null) return;
  const generation = ++loadGeneration;

  useTasksStore.setState({ ...EMPTY, discovering: true, root });
  const base = root.replace(/[/\\]+$/u, "");
  const found: Task[] = [];
  for (const source of SOURCES) {
    const text = await fsReadText(`${base}/${source.file}`).catch(() => null);
    if (generation !== loadGeneration) return;
    if (text === null) continue;
    found.push(...source.parse(text, base));
  }
  const tasks = dedupeTasks(found);
  useTasksStore.setState({
    tasks,
    // No launch configs: see the module header.
    targets: buildRunTargets([], tasks),
    discovering: false,
  });
}

export function processTaskUnavailable(id: string, root: string | null): string | null {
  if (!isTauri()) return "Process tasks require the desktop application.";
  const state = readTasks();
  if (state.root !== root || state.discovering)
    return "Task discovery is not ready for this workspace.";
  if (readDock().runningTask)
    return `A task is still running in ${readDock().runningTask?.root ?? "the previous workspace"}. Wait for it to finish.`;
  const task = taskFor(id, state);
  if (!task) return "This task is no longer declared in the workspace.";
  const resolved = resolveProcessTask(task, root);
  if (!resolved.ok) return resolved.reason;
  const decision = evaluatePermission(
    getTrustConfig(root),
    taskActionRequest(resolved.command, resolved.args, root),
    root,
  );
  return decision.effect === "allow"
    ? null
    : `${decision.reason} Review this workspace in Settings → Permissions.`;
}

/** Explicit menu/palette actions only. Selection and running state belong to the launching workspace. */
export async function runDiscoveredTask(id: string, root: string | null): Promise<boolean> {
  if (processTaskUnavailable(id, root)) return false;
  const task = taskFor(id);
  if (!task) return false;
  const resolved = resolveProcessTask(task, root);
  if (!resolved.ok) return false;
  const generation = loadGeneration;
  useTasksStore.setState({ selectedId: id, running: task.label });
  try {
    return await runTask(resolved.command, resolved.args, resolved.cwd, root);
  } finally {
    if (generation === loadGeneration && readTasks().root === root)
      useTasksStore.setState({ running: null });
  }
}

/** The `Task` behind a target id, or `null` for one that is not a task. */
export function taskFor(id: string, state: TasksState = readTasks()): Task | null {
  return state.tasks.find((task) => task.id === id) ?? null;
}
