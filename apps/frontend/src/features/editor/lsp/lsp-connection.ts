/** A single reconnect owner for the local language server transport and LSP handshake. */
import { NativeLanguageSocket } from "./native-socket";
import type { ServerName } from "./lsp-registry";

export const ABNORMAL_SERVER_TERMINATION_CLOSE_CODE = 4050;
export const SERVER_NOT_INSTALLED_CLOSE_CODE = 4041;
export const INITIAL_RECONNECT_MS = 500;
export const MAX_RECONNECT_MS = 5_000;
export const STARTUP_LIMIT_MS = 25_000;

export type LanguageServerState = "starting" | "connected" | "error";
export interface LanguageServerStatus {
  state: LanguageServerState;
  detail?: string;
}

export type LspSocket = Pick<WebSocket, "addEventListener" | "send" | "close">;
export type LspSocketFactory = (server: ServerName, root?: string) => LspSocket;

export interface LspConnectionOptions {
  /** Resolves after LSP initialize. The signal expires with this physical socket. */
  onOpen: (socket: LspSocket, signal: AbortSignal) => void | Promise<void>;
  onState: (state: LanguageServerState, detail?: string) => void;
  socketFactory?: LspSocketFactory;
  signal?: AbortSignal;
  workspaceRoot?: string;
}

export interface LspConnection {
  dispose(): void;
}

export async function openLspConnection(
  serverName: ServerName,
  options: LspConnectionOptions,
): Promise<LspConnection> {
  options.signal?.throwIfAborted();
  const lifetime = new AbortController();
  const factory =
    options.socketFactory ?? ((server, root) => new NativeLanguageSocket(server, root));
  let active: { socket: LspSocket; lifecycle: AbortController } | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = INITIAL_RECONNECT_MS;

  const dispose = () => {
    lifetime.abort();
    options.signal?.removeEventListener("abort", dispose);
    clearTimeout(reconnectTimer);
    const last = active;
    active = undefined;
    last?.lifecycle.abort();
    last?.socket.close();
  };

  function connect() {
    if (lifetime.signal.aborted) return;
    options.onState("starting");
    let socket: LspSocket;
    try {
      socket = factory(serverName, options.workspaceRoot);
    } catch (error) {
      if (!lifetime.signal.aborted) {
        dispose();
        options.onState("error", error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const lifecycle = new AbortController();
    active = { socket, lifecycle };
    const timeout = setTimeout(() => {
      if (lifecycle.signal.aborted) return;
      dispose();
      options.onState(
        "error",
        "The language server did not finish initializing. Reopen the editor to retry.",
      );
    }, STARTUP_LIMIT_MS);
    lifecycle.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
    socket.addEventListener(
      "open",
      async () => {
        if (lifecycle.signal.aborted) return;
        try {
          await options.onOpen(socket, lifecycle.signal);
          if (lifecycle.signal.aborted) return;
          clearTimeout(timeout);
          reconnectDelay = INITIAL_RECONNECT_MS;
          options.onState("connected");
        } catch (error) {
          if (lifecycle.signal.aborted) return;
          dispose();
          options.onState("error", error instanceof Error ? error.message : String(error));
        }
      },
      { once: true },
    );
    socket.addEventListener("error", () => {
      if (!lifecycle.signal.aborted) socket.close();
    });
    socket.addEventListener(
      "close",
      (event) => {
        if (lifecycle.signal.aborted) return;
        active = undefined;
        lifecycle.abort();
        if (event.code === SERVER_NOT_INSTALLED_CLOSE_CODE) {
          const executable = serverName === "pyright" ? "pyright-langserver" : serverName;
          options.onState("error", `Install ${executable} on PATH and reopen the editor.`);
          return;
        }
        if (event.code === 1008 || event.code === 4004) {
          options.onState(
            "error",
            event.reason || "The desktop could not start this language server.",
          );
          return;
        }
        options.onState("starting", "Reconnecting to the language server…");
        reconnectTimer = setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(MAX_RECONNECT_MS, reconnectDelay * 2);
      },
      { once: true },
    );
  }

  options.signal?.addEventListener("abort", dispose, { once: true });
  connect();
  return { dispose };
}
