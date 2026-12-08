// Feature: zoc-agent-chat-rebuild.
import { act, renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { commandReceiptsOf } from "../command-receipts";
import { useAgentTerminal } from "../useAgentTerminal";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";
function message(parts: unknown[]): ZocUIMessage {
  return { id: "message", role: "assistant", parts } as ZocUIMessage;
}
const output = {
  type: "dynamic-tool",
  toolName: "workspace_run_command",
  toolCallId: "call",
  state: "output-available",
  input: { command: "node", args: ["check.js"] },
  output: { ok: true, stdout: "checked\n", stderr: "warning", exitCode: 2, timedOut: false },
};

test("canonical receipts preserve actual process output and unknown exit without replaying effects", () => {
  const receipts = commandReceiptsOf([
    {
      runId: "run",
      message: message([
        output,
        {
          ...output,
          toolCallId: "unknown",
          output: { ok: true, stdout: "partial", exitCode: null, timedOut: true },
        },
        { ...output, toolCallId: "read", toolName: "workspace_read_file" },
      ]),
    },
  ]);
  expect(receipts).toHaveLength(2);
  expect(receipts[0]).toMatchObject({ id: "run:call", text: expect.stringContaining("checked") });
  expect(receipts[0].text).toContain("[stderr]");
  expect(receipts[0].text).toContain("[exit 2]");
  expect(receipts[1].text).toContain("exit unknown; timed out");
});

test("tool failures display their reason and pending tool parts never claim execution", () => {
  const receipts = commandReceiptsOf([
    {
      runId: "run",
      message: message([
        { ...output, state: "input-available" },
        { ...output, toolCallId: "failed", output: { ok: false, message: "permission refused" } },
      ]),
    },
  ]);
  expect(receipts).toHaveLength(1);
  expect(receipts[0].text).toContain("permission refused");
  expect(receipts[0].text).not.toContain("exit 0");
});

test("restored output is plain and bounded", () => {
  const [receipt] = commandReceiptsOf([
    {
      runId: "run",
      message: message([
        {
          ...output,
          output: {
            ok: true,
            stdout: "x".repeat(100_000) + "\u001b]52;c;clipboard\u0007\u001b[2Jactual",
            exitCode: 0,
          },
        },
      ]),
    },
  ]);
  expect(receipt.text.length).toBeLessThan(66_000);
  expect(receipt.text).not.toContain("\u001b");
  expect(receipt.text).toContain("actual");
});

test("receipts wait for a workspace terminal and reconnect snapshots are displayed once", () => {
  const write = vi.fn();
  const receipts = commandReceiptsOf([{ runId: "run", message: message([output]) }]);
  const { rerender } = renderHook(
    ({ enabled, identity, records }) =>
      useAgentTerminal({
        commandEvents: [],
        canonicalReceipts: records,
        feedIdentity: identity,
        enabled,
        focusedPaneId: "pane",
        sessionIdOf: (id) => id,
        writeToPane: write,
      }),
    { initialProps: { enabled: false, identity: "workspace:session", records: receipts } },
  );
  expect(write).not.toHaveBeenCalled();
  act(() => rerender({ enabled: true, identity: "workspace:session", records: receipts }));
  expect(write).toHaveBeenCalledTimes(1);
  act(() => rerender({ enabled: true, identity: "workspace:session", records: [...receipts] }));
  expect(write).toHaveBeenCalledTimes(1);
  act(() => rerender({ enabled: true, identity: "workspace:restored-session", records: receipts }));
  expect(write).toHaveBeenCalledTimes(2);
});
