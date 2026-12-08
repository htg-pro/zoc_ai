/** Feature: zoc-agent-chat-rebuild, R11.7, R11.9. */
import { expect, it } from "vitest";
import type { ZocUIMessage } from "../wire/ui-message";
import { blocksOfRuntimeMessage } from "../canonical-presentation";

it("preserves expired canonical approval receipts instead of reviving their actions", () => {
  const message: ZocUIMessage = {
    id: "assistant",
    role: "assistant",
    parts: [
      {
        type: "data-zoc-permission",
        data: {
          type: "permission-request",
          seq: 1,
          runId: "run",
          messageId: "assistant",
          ts: "2026-11-23T00:00:00Z",
          requestId: "approval",
          toolCallId: "run:command",
          toolName: "workspace_run_command",
          kind: "execute",
          prompt: "Run exact command",
          paths: [],
          reason: "main-workspace",
          offeredScopes: ["call"],
          expiresAt: "2026-11-23T00:10:00Z",
          decision: "timeout",
        },
      },
    ],
  };
  expect(blocksOfRuntimeMessage(message, { approval: "approve" })).toEqual([
    expect.objectContaining({ kind: "approval", decision: "timeout" }),
  ]);
});
