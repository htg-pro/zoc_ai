/** Feature: zoc-agent-chat-rebuild, R15.6, R16.3, task 21. */
import { describe, expect, it, vi } from "vitest";
import type { TranscriptSnapshot } from "@zoc-studio/shared-types";

import { createDurableTranscriptHistory } from "../durable-transcript.ts";
import { runBodySchema } from "../../http/run-routes.ts";
import type { WorkspaceClient } from "../../tools/workspace-client.ts";
import type { ZocUIMessage } from "../build-agent.ts";
import { ErrorCode } from "../../http/errors.ts";

const snapshot = (revision = 1): TranscriptSnapshot => ({
  schemaVersion: 1,
  revision,
  messages: [{ id: "other", role: "user", parts: [{ type: "text", text: "unrelated" }] }],
  draft: null,
  runJournal: [],
  checkpoints: [],
  updatedAt: null,
  recovery: null,
});
const message: ZocUIMessage = {
  id: "a1",
  role: "assistant",
  parts: [{ type: "text", text: "answer" }],
  metadata: { lastSeq: 17 } as unknown as ZocUIMessage["metadata"],
};

describe("durable runtime operations without sockets", () => {
  it("uses separate cursor-scoped checkpoint operations without closing the run", async () => {
    const c = {
      transcriptSnapshot: vi.fn(async () => ({ ok: true, value: snapshot() })),
      transcriptOperations: vi.fn(async () => ({ ok: true, value: snapshot(2) })),
    };
    const history = createDurableTranscriptHistory(c as unknown as WorkspaceClient);
    await history.checkpoint({ sessionId: "s1", runId: "r1", messages: [message], aborted: false });
    expect(c.transcriptOperations).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({
        operationId: "runtime:r1:checkpoint:17",
        operations: expect.arrayContaining([
          {
            type: "append-run-event",
            event: {
              id: "r1:checkpoint:17",
              runId: "r1",
              type: "run.checkpoint",
              aborted: false,
              lastSeq: 17,
            },
          },
        ]),
      }),
    );
    await history.persist({ sessionId: "s1", runId: "r1", messages: [message], aborted: false });
    expect(c.transcriptOperations).toHaveBeenLastCalledWith(
      "s1",
      expect.objectContaining({ operationId: "runtime:r1:finish" }),
    );
  });
  it("retries revision conflicts with stable operations and never resends unrelated history", async () => {
    let reads = 0;
    const c = {
      transcriptSnapshot: vi.fn(async () => ({ ok: true, value: snapshot(++reads) })),
      transcriptOperations: vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          code: "transcript_revision_conflict",
          retryable: false,
        })
        .mockResolvedValueOnce({ ok: true, value: snapshot(3) }),
    };
    await createDurableTranscriptHistory(c as unknown as WorkspaceClient).persist({
      sessionId: "s1",
      runId: "r1",
      messages: [message],
      aborted: false,
    });
    const requests = c.transcriptOperations.mock.calls.map((call) => call[1]);
    expect(requests.map((request) => request.expectedRevision)).toEqual([1, 2]);
    expect(requests[0].operations).toEqual(requests[1].operations);
    expect(requests[0].operations).toMatchObject([
      { type: "append-message", message: { id: "a1" } },
      { type: "append-run-event", event: { lastSeq: 17, type: "run.finished" } },
    ]);
    expect(JSON.stringify(requests)).not.toContain("unrelated");
  });

  it("reports read failure and recovery explicitly", async () => {
    const failed = {
      transcriptSnapshot: vi.fn(async () => ({ ok: false, code: "unavailable", retryable: true })),
    };
    await expect(
      createDurableTranscriptHistory(failed as unknown as WorkspaceClient).loadRecords("s1"),
    ).rejects.toMatchObject({ envelope: { code: ErrorCode.WORKSPACE_UNAVAILABLE } });
    const recovering = {
      transcriptSnapshot: vi.fn(async () => ({
        ok: true,
        value: { ...snapshot(), recovery: { backup: "saved.corrupt" } },
      })),
    };
    await expect(
      createDurableTranscriptHistory(recovering as unknown as WorkspaceClient).loadRecords("s1"),
    ).rejects.toMatchObject({ status: 409, envelope: { code: ErrorCode.WORKSPACE_FAILED } });
  });

  it("records admission before effects and refuses the same turn after runtime restart", async () => {
    let current = snapshot();
    const c = {
      transcriptSnapshot: vi.fn(async () => ({ ok: true, value: current })),
      transcriptOperations: vi.fn(
        async (_session: string, request: { operations: { event: Record<string, unknown> }[] }) => {
          current = {
            ...current,
            revision: current.revision + 1,
            runJournal: [...current.runJournal, request.operations[0]?.event ?? {}],
          };
          return { ok: true, value: current };
        },
      ),
    };
    const request = runBodySchema.parse({
      sessionId: "s1",
      userMessageId: "u1",
      idempotencyKey: "k1",
      workspaceGeneration: "g1",
      prompt: "check",
      mode: "agent",
      permissionMode: "ask",
      modelRef: { provider: "local-llamacpp", modelId: "m1" },
    });
    const qualified = { ...request.modelRef, baseUrl: "http://127.0.0.1:12345/v1" };
    await createDurableTranscriptHistory(c as unknown as WorkspaceClient).admitRun(request, "r1", qualified);
    expect(current.runJournal[0]).toMatchObject({ qualifiedLocalModel: qualified });
    await expect(
      createDurableTranscriptHistory(c as unknown as WorkspaceClient).admitRun(request, "r2"),
    ).rejects.toMatchObject({ status: 410, envelope: { code: ErrorCode.RUN_NOT_FOUND } });
    expect(c.transcriptOperations).toHaveBeenCalledTimes(1);
  });

  it("rejects changed content even when a caller reuses the admitted run identity", async () => {
    let current = snapshot();
    const c = {
      transcriptSnapshot: vi.fn(async () => ({ ok: true, value: current })),
      transcriptOperations: vi.fn(
        async (_session: string, request: { operations: { event: Record<string, unknown> }[] }) => {
          current = {
            ...current,
            runJournal: [...current.runJournal, request.operations[0]?.event ?? {}],
          };
          return { ok: true, value: current };
        },
      ),
    };
    const request = runBodySchema.parse({
      sessionId: "s1",
      userMessageId: "u1",
      idempotencyKey: "k1",
      prompt: "read only",
      mode: "agent",
      permissionMode: "ask",
      modelRef: { provider: "local-llamacpp", modelId: "m1" },
    });
    const history = createDurableTranscriptHistory(c as unknown as WorkspaceClient);
    await history.admitRun(request, "r1");
    await history.admitRun(request, "r1");
    await expect(
      history.admitRun({ ...request, prompt: "write instead" }, "r1"),
    ).rejects.toMatchObject({
      status: 409,
      envelope: { code: ErrorCode.IDEMPOTENCY_CONFLICT },
    });
    expect(c.transcriptOperations).toHaveBeenCalledOnce();
  });
});
