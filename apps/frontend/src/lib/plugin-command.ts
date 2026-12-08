/** Strict extension argv input; privileged effects belong to a canonical Run. */
import type { RuntimeCommandInput, RuntimeCommandResult } from "@zoc-studio/shared-types";
export type PluginCommandInput = RuntimeCommandInput;
export type PluginCommandResult = RuntimeCommandResult;
export interface PluginCommandOwner {
  pluginId: string;
  invocationId: string;
  signal: AbortSignal;
}
export const MAX_PLUGIN_COMMAND_LIFETIME_MS = 30 * 60_000;

export function parsePluginCommand(value: unknown): PluginCommandInput {
  if (typeof value === "string")
    throw new Error(
      "Extension terminal.run requires { command, args, cwd?, timeoutMs? }. Shell command strings are unsupported.",
    );
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid extension command input.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["command", "args", "cwd", "timeoutMs"].includes(key)))
    throw new Error("Unknown extension command field.");
  if (
    typeof input.command !== "string" ||
    !input.command.trim() ||
    input.command.length > 32_768 ||
    input.command.includes("\0")
  )
    throw new Error("The command must be a bounded executable name.");
  if (
    !Array.isArray(input.args) ||
    input.args.length > 256 ||
    input.args.some((arg) => typeof arg !== "string" || arg.length > 32_768 || arg.includes("\0"))
  )
    throw new Error("Command args must be a bounded array of strings.");
  if (
    input.cwd !== undefined &&
    (typeof input.cwd !== "string" ||
      !input.cwd ||
      input.cwd.length > 4096 ||
      input.cwd.includes("\0"))
  )
    throw new Error("Invalid command cwd.");
  if (
    input.timeoutMs !== undefined &&
    (!Number.isSafeInteger(input.timeoutMs) ||
      (input.timeoutMs as number) < 1 ||
      (input.timeoutMs as number) > 900_000)
  )
    throw new Error("Command timeout must be between 1 and 900000 ms.");
  return Object.freeze({
    command: input.command,
    args: Object.freeze([...input.args]) as unknown as string[],
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
    ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
  });
}
