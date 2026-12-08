/** Mounted command execution shared by shortcuts, palette, Monaco and worker contributions. */
import {
  CAPABILITY_ACTIONS,
  capabilityAvailability,
  runCapability,
  type CapabilityAvailability,
  type CapabilityEnvironment,
  type CapabilityExecution,
  type CapabilityHandler,
} from "@/features/capabilities";
import type { Command } from "@/lib/commands";

export interface MountedCommand {
  id: string;
  label: string;
  run: CapabilityHandler;
  /** Service-owner checks for commands with a live editor/worker, evaluated again before execution. */
  unavailable?: () => string | null;
}
const bindings = new Map<symbol, readonly MountedCommand[]>();
let contributed: Command[] = [];
let revision = 0;
const listeners = new Set<() => void>();
function publish() {
  revision += 1;
  for (const notify of listeners) notify();
}
export const subscribeCommands = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};
export const commandRevision = () => revision;
export const hasMountedCommands = () => bindings.size > 0;
export const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  "workbench.action.quickOpen": "editor.open",
  "workbench.action.showCommands": "palette.open",
  "workbench.action.openSettings": "settings.open",
  "workbench.action.toggleSidebar": "sidebar.toggle",
  "workbench.action.togglePanel": "terminal.toggle",
  "workbench.action.terminal.toggleTerminal": "terminal.toggle",
  "workbench.action.toggleAgentPanel": "rightPanel.toggle",
  "workbench.action.files.save": "editor.save",
  "editor.action.formatDocument": "editor.format",
  "workbench.action.gotoLine": "editor.gotoLine",
  "editor.action.gotoSymbol": "editor.gotoSymbol",
  "zoc.agent.reviewChanges": "screen.review",
  "zoc.agent.restoreCheckpoint": "checkpoint.restore",
};
export function isReservedCommand(id: string): boolean {
  return (
    /^(?:editor|terminal|screen|settings|workbench)\./.test(id) ||
    id.startsWith("terminal.task:") ||
    CAPABILITY_ACTIONS.some((action) => action.id === id) ||
    id in COMMAND_ALIASES ||
    ["editor.undo", "editor.redo", "editor.gotoLine", "editor.gotoSymbol"].includes(id)
  );
}

export function bindCommands(commands: readonly MountedCommand[]): () => void {
  const owner = Symbol("mounted-command-owner");
  bindings.set(owner, commands);
  publish();
  return () => {
    if (bindings.delete(owner)) publish();
  };
}
/** Executable contributions only; plugin host removes them when a worker stops or trust changes. */
export function setContributedCommands(commands: Command[]): void {
  if (commands.some((command) => isReservedCommand(command.id)))
    throw new Error("Extensions cannot replace built-in commands.");
  contributed = commands;
  publish();
}
export const contributedCommands = () => contributed;
function bound(id: string): MountedCommand | undefined {
  return [...bindings.values()]
    .reverse()
    .flat()
    .find((command) => command.id === id);
}
export function mountedHandlers(): CapabilityEnvironment["handlers"] {
  return Object.assign(
    {},
    ...[...bindings.values()].map((commands) =>
      Object.fromEntries(commands.map((command) => [command.id, command.run])),
    ),
  ) as CapabilityEnvironment["handlers"];
}
export function commandsForPalette(): { id: string; label: string; extension: boolean }[] {
  const entries = new Map<string, { id: string; label: string; extension: boolean }>();
  for (const command of CAPABILITY_ACTIONS)
    entries.set(command.id, { id: command.id, label: command.label, extension: false });
  for (const commands of bindings.values())
    for (const command of commands)
      entries.set(command.id, { id: command.id, label: command.label, extension: false });
  for (const command of contributed)
    entries.set(command.id, { id: command.id, label: command.title, extension: true });
  return [...entries.values()];
}
export function commandAvailability(
  id: string,
  environment: CapabilityEnvironment,
): CapabilityAvailability {
  const local = bound(id);
  if (local?.unavailable) {
    const reason = local.unavailable();
    return reason ? { available: false, code: "blocked", reason } : { available: true };
  }
  const extension = contributed.find((command) => command.id === id);
  if (extension) {
    const reason = extension.unavailable?.();
    return reason ? { available: false, code: "blocked", reason } : { available: true };
  }
  return capabilityAvailability(id, {
    ...environment,
    handlers: { ...mountedHandlers(), ...environment.handlers },
  });
}
export async function executeCommand(
  id: string,
  environment: () => CapabilityEnvironment,
): Promise<CapabilityExecution> {
  try {
    const availability = commandAvailability(id, environment());
    if (!availability.available) return { status: "blocked", availability };
    const local = bound(id);
    if (local?.unavailable) {
      await local.run();
      return { status: "executed" };
    }
    const extension = contributed.find((command) => command.id === id);
    if (extension) {
      await extension.run();
      return { status: "executed" };
    }
    return runCapability(id, () => {
      const current = environment();
      return { ...current, handlers: { ...mountedHandlers(), ...current.handlers } };
    });
  } catch (cause) {
    return { status: "failed", reason: cause instanceof Error ? cause.message : String(cause) };
  }
}
