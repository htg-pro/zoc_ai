/** Feature: zoc-agent-chat-rebuild, R15.6, R16.3, task 21. */
import type { ZocUIMessage } from "./build-agent.ts";
import type { RuntimeRunOptions, TranscriptOperation } from "@zoc-studio/shared-types";

import { ErrorCode, HttpError, envelope } from "../http/errors.ts";
import type { WorkspaceClient } from "../tools/workspace-client.ts";
import { flattenParts, historyFrom, type TranscriptHistory } from "./transcript-history.ts";
import { runFingerprint } from "../http/run-admission.ts";
import type { ModelRef } from "../providers/registry.ts";

export interface DurableTranscriptHistory extends TranscriptHistory {
  admitRun(request: RuntimeRunOptions & Record<string, unknown>, runId: string, qualifiedLocalModel?: ModelRef): Promise<void>;
  checkpoint(input: {
    sessionId: string;
    runId: string;
    messages: readonly ZocUIMessage[];
    aborted: boolean;
  }): Promise<void>;
}

/** Strict canonical history plus atomic writes of only this run's own messages. */
export function createDurableTranscriptHistory(client: WorkspaceClient): DurableTranscriptHistory {
  const snapshot = async (sessionId: string) => {
    const outcome = await client.transcriptSnapshot(sessionId);
    if (!outcome.ok)
      throw new HttpError(
        503,
        envelope(
          ErrorCode.WORKSPACE_UNAVAILABLE,
          "The session history could not be read. Reconnect the workspace service before continuing.",
          { retryable: outcome.retryable, details: outcome.code },
        ),
      );
    if (outcome.value.recovery != null)
      throw HttpError.conflict(
        ErrorCode.WORKSPACE_FAILED,
        "The session history needs recovery. Review its saved backup before starting another run.",
      );
    return outcome.value;
  };
  const loadRecords = async (sessionId: string) => (await snapshot(sessionId)).messages;
  const save = async (
    {
      sessionId,
      runId,
      messages,
      aborted,
    }: { sessionId: string; runId: string; messages: readonly ZocUIMessage[]; aborted: boolean },
    finished: boolean,
  ): Promise<void> => {
    let current = await snapshot(sessionId);
    const operations: TranscriptOperation[] = messages.flatMap((message): TranscriptOperation[] => {
      const existing = current.messages.find((item) => item.id === message.id);
      if (existing === undefined)
        return [{ type: "append-message", message: message as unknown as Record<string, unknown> }];
      if (existing.role !== message.role)
        throw HttpError.conflict(
          ErrorCode.IDEMPOTENCY_CONFLICT,
          "A saved message already uses this identity with a different role.",
        );
      if (message.role === "user") {
        if (flattenParts(existing) !== flattenParts(message))
          throw HttpError.conflict(
            ErrorCode.IDEMPOTENCY_CONFLICT,
            "The saved user message differs from the admitted turn.",
          );
        return []; // The renderer owns attachment references and submission metadata on user turns.
      }
      const { id: _id, role: _role, ...patch } = message;
      void _id;
      void _role;
      return [
        {
          type: "update-message",
          messageId: message.id,
          patch: patch as unknown as Record<string, unknown>,
        },
      ];
    });
    const lastSeq = Math.max(
      0,
      ...messages.map(
        (message) => (message.metadata as { lastSeq?: number } | undefined)?.lastSeq ?? 0,
      ),
    );
    operations.push({
      type: "append-run-event",
      event: {
        id: finished ? `${runId}:finished` : `${runId}:checkpoint:${lastSeq}`,
        runId,
        type: finished ? "run.finished" : "run.checkpoint",
        aborted,
        lastSeq,
      },
    });
    const request = {
      operationId: finished ? `runtime:${runId}:finish` : `runtime:${runId}:checkpoint:${lastSeq}`,
      operations,
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await client.transcriptOperations(sessionId, {
        ...request,
        expectedRevision: current.revision,
      });
      if (outcome.ok) return;
      if (outcome.code === "transcript_revision_conflict" || outcome.retryable) {
        if (attempt < 2) {
          current = await snapshot(sessionId);
          continue;
        }
      }
      throw new HttpError(
        503,
        envelope(
          ErrorCode.WORKSPACE_UNAVAILABLE,
          "The answer could not be saved. Keep this chat open and retry saving when the workspace service is available.",
          { retryable: true, details: outcome.code },
        ),
      );
    }
  };
  return {
    admitRun: async (request, runId, qualifiedLocalModel) => {
      if (request.idempotencyKey === undefined && request.userMessageId === undefined) return;
      const fingerprint = runFingerprint(request);
      const generation = request.workspaceGeneration ?? "legacy";
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await snapshot(request.sessionId);
        const prior = current.runJournal.find(
          (event) =>
            event.type === "run.admitted" &&
            event.workspaceGeneration === generation &&
            ((request.idempotencyKey !== undefined &&
              event.idempotencyKey === request.idempotencyKey) ||
              (request.userMessageId !== undefined &&
                event.userMessageId === request.userMessageId)),
        );
        if (prior !== undefined) {
          if (prior.fingerprint !== fingerprint)
            throw HttpError.conflict(
              ErrorCode.IDEMPOTENCY_CONFLICT,
              "That saved turn was already admitted with different content or settings.",
            );
          if (prior.runId === runId) return;
          throw HttpError.gone(
            ErrorCode.RUN_NOT_FOUND,
            "That turn was already admitted by an earlier runtime. Review saved history and start a new turn to continue.",
          );
        }
        const outcome = await client.transcriptOperations(request.sessionId, {
          expectedRevision: current.revision,
          operationId: `runtime:${runId}:admit`,
          operations: [
            {
              type: "append-run-event",
              event: {
                id: `${runId}:admitted`,
                runId,
                type: "run.admitted",
                workspaceGeneration: generation,
                ...(qualifiedLocalModel ? { qualifiedLocalModel } : {}),
                idempotencyKey: request.idempotencyKey ?? null,
                userMessageId: request.userMessageId ?? null,
                fingerprint,
              },
            },
          ],
        });
        if (outcome.ok) return;
        if (outcome.code === "transcript_revision_conflict" && attempt < 2) continue;
        throw HttpError.badGateway(
          ErrorCode.WORKSPACE_UNAVAILABLE,
          "This turn could not be recorded safely before execution. Reconnect the workspace service before continuing.",
        );
      }
    },
    loadRecords,
    loadHistory: async (sessionId) => historyFrom(await loadRecords(sessionId)),
    persist: (input) => save(input, true),
    checkpoint: (input) => save(input, false),
  };
}
