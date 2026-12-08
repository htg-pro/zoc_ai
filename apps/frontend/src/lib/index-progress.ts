import type { WorkspaceIndexProgress } from "@zoc-studio/shared-types";
import { resolveWorkspaceServicesEndpoint } from "./workspace-services-endpoint";

const INITIAL_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 5_000;

export interface IndexProgressSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

type SocketFactory = (url: string) => IndexProgressSocket;

export function workspaceIndexProgressUrl(port: number): string {
  return `ws://127.0.0.1:${port}/v1/workspace/index-progress`;
}

export async function subscribeWorkspaceIndexProgress(
  onProgress: (progress: WorkspaceIndexProgress) => void,
  socketFactory: SocketFactory = (url) => new WebSocket(url) as unknown as IndexProgressSocket,
  onStatus?: (status: "connected" | "disconnected") => void,
): Promise<() => void> {
  const { port } = await resolveWorkspaceServicesEndpoint();
  const url = workspaceIndexProgressUrl(port);
  let socket: IndexProgressSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelay = INITIAL_RECONNECT_MS;
  let disposed = false;

  const connect = () => {
    if (disposed) return;
    const connected = socketFactory(url);
    socket = connected;
    connected.onopen = () => {
      if (disposed || socket !== connected) return;
      reconnectDelay = INITIAL_RECONNECT_MS;
      onStatus?.("connected");
    };
    connected.onmessage = (event) => {
      if (disposed || socket !== connected) return;
      const parsed = parseIndexProgress(event.data);
      if (parsed) onProgress(parsed);
    };
    connected.onerror = () => {
      if (disposed || socket !== connected) return;
      onStatus?.("disconnected");
      connected.close();
    };
    connected.onclose = () => {
      if (socket !== connected) return;
      socket = null;
      if (disposed) return;
      onStatus?.("disconnected");
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(MAX_RECONNECT_MS, reconnectDelay * 2);
    };
  };

  connect();
  return () => {
    disposed = true;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    socket?.close();
    socket = null;
  };
}

export function parseIndexProgress(payload: string): WorkspaceIndexProgress | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const type = value.type;
  if (
    type !== "index.started" &&
    type !== "index.progress" &&
    type !== "index.completed" &&
    type !== "index.error"
  ) {
    return null;
  }
  if (
    typeof value.sessionId !== "string" ||
    value.sessionId.length === 0 ||
    !isNonnegativeNumber(value.processedFiles) ||
    !isNonnegativeNumber(value.totalFiles) ||
    !isNonnegativeNumber(value.indexedFiles) ||
    !isNonnegativeNumber(value.tokenCount)
  ) {
    return null;
  }
  if (
    (value.message !== undefined && value.message !== null && typeof value.message !== "string") ||
    (value.currentFile !== undefined &&
      value.currentFile !== null &&
      typeof value.currentFile !== "string")
  )
    return null;
  return value as unknown as WorkspaceIndexProgress;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
