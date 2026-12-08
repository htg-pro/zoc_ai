/** Feature: zoc-agent-chat-rebuild, R12.1, R12.3, R15.6. */
import type { RuntimeContextManifest } from "@zoc-studio/shared-types";

import { RuntimeRequestError } from "@/features/chat/wire/zoc-transport";
import type { AgentRunRequest } from "@/lib/gateway-client";
import { wireProviderId } from "@/lib/providers";
import { isWorkspaceContextSnapshot, SNAPSHOT_LIMIT } from "./snapshot-attachment";

export async function submitSnapshots(request: AgentRunRequest): Promise<RuntimeContextManifest> {
  const snapshots = request.workspaceContext ?? [];
  const destination = `${wireProviderId(request.provider ?? "")}/${request.model ?? ""}`;
  if (
    snapshots.length > SNAPSHOT_LIMIT ||
    snapshots.some(
      (entry) =>
        !isWorkspaceContextSnapshot(entry) ||
        entry.workspaceRoot !== request.workspaceRoot ||
        entry.destinationModel !== destination,
    )
  ) {
    throw new RuntimeRequestError(409, {
      code: "context_stale",
      message: "Remove the old snapshot and review it again for the current workspace and model.",
      retryable: false,
      details: null,
    });
  }
  return {
    entries: await Promise.all(
      snapshots.map(async ({ kind, path, workspaceRoot, destinationModel, excerpt, truncated }) => {
        const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(excerpt));
        const hash = `sha256:${Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
        const ranges = [{ startLine: 1, endLine: excerpt.split(/\r?\n/u).length }];
        return {
          kind,
          path,
          workspaceRoot,
          destinationModel,
          excerpt,
          truncated,
          hash,
          ranges,
          estimatedTokens: Math.ceil(excerpt.length / 4),
        };
      }),
    ),
  };
}
