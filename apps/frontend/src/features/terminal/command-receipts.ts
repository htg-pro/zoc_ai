/** Read-only terminal projection of canonical process receipts. Feature: zoc-agent-chat-rebuild. */
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";

export interface CommandReceipt {
  id: string;
  text: string;
}
const LIMIT = 64 * 1024;
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function plain(value: string): string {
  return value
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/gu, "")
    .replace(/\u001b[P^_][\s\S]*?\u001b\\/gu, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .slice(-LIMIT);
}
/** Completed tool results are displayed once; inspecting them never dispatches a process. */
export function commandReceiptsOf(
  turns: readonly { runId: string | null; message?: ZocUIMessage }[],
): CommandReceipt[] {
  const receipts: CommandReceipt[] = [];
  for (const turn of turns) {
    if (!turn.runId || !turn.message) continue;
    for (const part of turn.message.parts) {
      const raw = record(part);
      if (!raw || typeof raw.toolCallId !== "string") continue;
      const name =
        part.type === "dynamic-tool"
          ? raw.toolName
          : part.type.startsWith("tool-")
            ? part.type.slice(5)
            : null;
      if (name !== "workspace_run_command" && name !== "workspace_run_tests") continue;
      if (
        raw.state !== "output-available" &&
        raw.state !== "output-error" &&
        raw.state !== "output-denied"
      )
        continue;
      const input = record(raw.input);
      if (!input || typeof input.command !== "string") continue;
      const args = Array.isArray(input.args)
        ? input.args.filter((arg): arg is string => typeof arg === "string")
        : [];
      const command = [
        input.command,
        ...args.map((arg) => (/\s/u.test(arg) ? JSON.stringify(arg) : arg)),
      ].join(" ");
      const output = record(raw.output);
      let body = "";
      if (output && output.ok !== false) {
        body += typeof output.stdout === "string" ? plain(output.stdout) : "";
        if (typeof output.stderr === "string" && output.stderr)
          body += `\r\n[stderr]\r\n${plain(output.stderr)}`;
        const exit =
          typeof output.exitCode === "number" && Number.isInteger(output.exitCode)
            ? String(output.exitCode)
            : "unknown";
        body += `\r\n[exit ${exit}${output.timedOut === true ? "; timed out" : ""}]`;
      } else {
        const message =
          typeof raw.errorText === "string"
            ? raw.errorText
            : typeof output?.message === "string"
              ? output.message
              : raw.state === "output-denied"
                ? "Command permission denied."
                : "No successful process receipt is available.";
        body = `[${plain(message)}]`;
      }
      receipts.push({
        id: `${turn.runId}:${raw.toolCallId}`,
        text: `\r\n[Agent command receipt]\r\n❯ ${plain(command)}\r\n${body.slice(-LIMIT)}\r\n────────────────────────────────\r\n`,
      });
    }
  }
  return receipts;
}
