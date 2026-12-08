import type { IndexStatus, WorkspaceIndexProgress } from "@zoc-studio/shared-types";
import { useEffect, useState } from "react";

import { subscribeWorkspaceIndexProgress } from "@/lib/index-progress";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";

export interface WorkspaceIndexState {
  progress: WorkspaceIndexProgress | null;
  status: IndexStatus | null;
  error: string | null;
}
export function useWorkspaceIndexState(
  sessionId: string | null,
  workspaceRoot: string | null,
): WorkspaceIndexState {
  const [state, setState] = useState<WorkspaceIndexState & { connectionError: string | null }>({
    progress: null,
    status: null,
    error: null,
    connectionError: null,
  });
  useEffect(() => {
    let live = true;
    let off: (() => void) | null = null;
    setState({ progress: null, status: null, error: null, connectionError: null });
    if (!sessionId || !workspaceRoot) return;
    void getWorkspaceServicesClient()
      .then((client) => client.indexStatus(sessionId))
      .then((status) => {
        if (!live) return;
        if (status.workspace_root !== workspaceRoot)
          throw new Error("The index belongs to a different workspace.");
        setState((current) => ({ ...current, status }));
      })
      .catch((cause: unknown) => {
        if (live)
          setState((current) => ({
            ...current,
            error:
              cause instanceof Error ? cause.message : "The workspace index status is unavailable.",
          }));
      });
    void subscribeWorkspaceIndexProgress(
      (next) => {
        if (live && next.sessionId === sessionId)
          setState((current) => ({ ...current, progress: next }));
      },
      undefined,
      (status) => {
        if (live && status === "disconnected")
          setState((current) => ({
            ...current,
            connectionError: "Live index updates disconnected. Reconnecting…",
          }));
        if (live && status === "connected")
          setState((current) => ({ ...current, connectionError: null }));
      },
    )
      .then((stop) => {
        if (live) off = stop;
        else stop();
      })
      .catch((cause: unknown) => {
        if (live)
          setState((current) => ({
            ...current,
            connectionError:
              cause instanceof Error ? cause.message : "Live index updates are unavailable.",
          }));
      });
    return () => {
      live = false;
      off?.();
    };
  }, [sessionId, workspaceRoot]);
  return {
    progress: state.progress,
    status: state.status,
    error: [state.error, state.connectionError].filter(Boolean).join(" ") || null,
  };
}
