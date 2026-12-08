import type { TaskActionRequest, TaskBoard, TaskCreateRequest } from "@zoc-studio/shared-types";
import { resolveRuntimeEndpoint, runtimeAuthHeaders } from "@/lib/runtime-endpoint";

async function fetchTasks(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (cause) {
    init.signal?.throwIfAborted();
    if (cause instanceof TypeError) {
      throw new Error("The agent runtime is unavailable. Start it and refresh the task board.");
    }
    throw cause;
  }
}

async function request(
  sessionId: string,
  root: string,
  action = "",
  body?: unknown,
  signal?: AbortSignal,
): Promise<TaskBoard> {
  const endpoint = await resolveRuntimeEndpoint(signal);
  const path = `/v1/sessions/${encodeURIComponent(sessionId)}/tasks${action}?expectedWorkspaceRoot=${encodeURIComponent(root)}`;
  const response = await fetchTasks(`${endpoint.baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    signal,
    headers: {
      ...runtimeAuthHeaders(endpoint),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value: unknown = await response.json();
  if (!response.ok) {
    const error = value as { message?: string; detail?: { message?: string } };
    throw new Error(
      error.message ?? error.detail?.message ?? `Task operation failed (HTTP ${response.status}).`,
    );
  }
  const board = value as TaskBoard;
  if (
    board.schemaVersion !== 1 ||
    board.workspaceRoot !== root ||
    board.sessionId !== sessionId ||
    !Array.isArray(board.tasks) ||
    !Number.isInteger(board.revision)
  ) {
    throw new Error(
      "The task board belongs to a different session or workspace, or its data is invalid.",
    );
  }
  return board;
}

export const readTaskBoard = (sessionId: string, root: string, signal?: AbortSignal) =>
  request(sessionId, root, "", undefined, signal);
export const createTask = (sessionId: string, root: string, body: TaskCreateRequest) =>
  request(sessionId, root, "", body);
export const actOnTask = (sessionId: string, root: string, id: string, body: TaskActionRequest) =>
  request(sessionId, root, `/${encodeURIComponent(id)}/actions`, body);

export async function readTaskCommandResourceStatus(
  sessionId: string,
  root: string,
  signal: AbortSignal,
): Promise<{ supported: boolean; reason: string | null }> {
  const endpoint = await resolveRuntimeEndpoint(signal);
  const path = `/v1/sessions/${encodeURIComponent(sessionId)}/tasks/command-resources?expectedWorkspaceRoot=${encodeURIComponent(root)}`;
  const response = await fetchTasks(endpoint.baseUrl + path, {
    headers: runtimeAuthHeaders(endpoint),
    signal,
  });
  if (!response.ok) throw new Error("The runtime could not check Linux task command limits.");
  const status = (await response.json()) as { supported?: unknown; reason?: unknown };
  if (typeof status.supported !== "boolean")
    throw new Error("The runtime did not confirm Linux task command limit support.");
  return {
    supported: status.supported,
    reason: typeof status.reason === "string" ? status.reason : null,
  };
}
