/**
 * Feature: zoc-agent-chat-rebuild, task 18.2 (UR7.1, UR7.2).
 *
 * The durable apply result is part of the transcript. This guard proves a restored transcript turns
 * that result back into the same receipt the live review card reads, including local provenance.
 */

import { describe, expect, it } from "vitest";

import { PLAN } from "@/features/chat/story-fixtures";
import { receiptsOfMessages } from "@/features/chat/review/receipt-map";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";

const provenance = {
  checkpoint_id: "ckpt_receipt",
  run_id: "run_receipt",
  model_id: "qwen2.5-coder-7b",
  conversation_mode: "agent" as const,
  prompt_hash: "sha256:0123456789abcdef",
  timestamp: "2026-08-13T20:00:00.000Z",
  transcript_uri: "zoc://runs/run_receipt",
  files: [
    {
      path: PLAN.files[0]?.path ?? "",
      start_line: 10,
      end_line: 12,
      post_digest: "sha256:after",
    },
  ],
  superseded: false,
};

function transcript(output: unknown): readonly ZocUIMessage[] {
  return [
    {
      id: "assistant-receipt",
      role: "assistant",
      parts: [
        { type: "data-zoc-plan", data: PLAN },
        {
          type: "tool-workspace_apply_hunks",
          toolName: "workspace_apply_hunks",
          toolCallId: "call_apply",
          state: "output-available",
          input: { planId: PLAN.planId, files: [] },
          output,
        },
      ],
    } as unknown as ZocUIMessage,
  ];
}

describe("Feature: zoc-agent-chat-rebuild, task 18.2: transcript apply receipts", () => {
  it("reconstructs the checkpoint, applied files, and durable provenance", () => {
    const receipts = receiptsOfMessages(
      transcript({
        ok: true,
        planId: PLAN.planId,
        checkpointId: "ckpt_receipt",
        applied: [{ path: PLAN.files[0]?.path }],
        provenance,
      }),
    );

    const receipt = receipts.get(PLAN.planId);
    expect(receipt?.checkpointId).toBe("ckpt_receipt");
    expect(receipt?.files.map((file) => file.path)).toEqual([PLAN.files[0]?.path]);
    expect(receipt?.provenance).toEqual(provenance);
    expect(receipt?.summary).toBe("Applied 1 file.");
  });

  it("accepts JSON output from a restored legacy tool part", () => {
    const output = JSON.stringify({
      ok: true,
      planId: PLAN.planId,
      checkpoint_id: "ckpt_legacy",
      applied: [{ path: PLAN.files[1]?.path }],
      provenance: null,
    });

    expect(receiptsOfMessages(transcript(output)).get(PLAN.planId)?.checkpointId).toBe(
      "ckpt_legacy",
    );
  });
});
