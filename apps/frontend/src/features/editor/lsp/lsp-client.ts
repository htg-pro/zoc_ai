/** Lazily initialize one Monaco language client for each required local server. */
import { openLspConnection } from "./lsp-connection";
import type { LanguageServerState, LspSocket, LspSocketFactory } from "./lsp-connection";
import type { LspDiagnostic } from "./diagnostics-bridge";
import type { ServerName } from "./lsp-registry";

/**
 * Language ids each server serves, used as the client's `documentSelector` so
 * Monaco registers definition/reference/rename/hover providers for them.
 */
const SERVER_LANGUAGES: Readonly<Record<ServerName, string[]>> = {
  "typescript-language-server": ["typescript", "typescriptreact", "javascript", "javascriptreact"],
  pyright: ["python"],
  "rust-analyzer": ["rust"],
};

/**
 * The minimal language-client surface the adapter drives. A real
 * `MonacoLanguageClient` satisfies it structurally; keeping it minimal frees
 * the unit tests from the heavy `monaco-languageclient` type.
 */
export interface ManagedLanguageClient {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  dispose?(): unknown;
}

/** Seam: build a language client for a server over a live socket. */
export type CreateLanguageClient = (args: {
  server: ServerName;
  socket: LspSocket;
  onPublishDiagnostics?: LspClientDeps["onPublishDiagnostics"];
}) => ManagedLanguageClient | Promise<ManagedLanguageClient>;

export interface LspClient {
  start(server: ServerName): void;
  stop(server: ServerName): void;
  runningServers(): ReadonlySet<ServerName>;
}

export interface LspClientDeps {
  workspaceRoot?: string;
  /** Idempotent one-time init of the monaco-languageclient service layer. */
  ensureServicesInitialized: () => Promise<void> | void;
  /** Reports state to the status slice (drives the indicator). */
  onServerState: (server: ServerName, state: LanguageServerState, detail?: string) => void;
  /** Removes the server's status entry when it shuts down (R5.6). */
  onServerRemoved: (server: ServerName) => void;
  /** Injected in tests; forwarded to the connection. */
  socketFactory?: LspSocketFactory;
  /** Injected in tests; defaults to the real MonacoLanguageClient builder. */
  createLanguageClient?: CreateLanguageClient;
  /**
   * Net-new (§3.2, R1): forward each `publishDiagnostics` notification to the
   * LSP_Diagnostics_Bridge. Wired as `middleware.handleDiagnostics` on the
   * language client so it runs after the client parses the wire payload into a
   * typed `Diagnostic[]` and a `Uri`, without disturbing the native squiggles.
   */
  onPublishDiagnostics?: (server: ServerName, uri: string, diags: readonly LspDiagnostic[]) => void;
}

const defaultCreateLanguageClient: CreateLanguageClient = async ({
  server,
  socket,
  onPublishDiagnostics,
}) => {
  const { MonacoLanguageClient } = await import("monaco-languageclient");
  const { WebSocketMessageReader, WebSocketMessageWriter } = await import("vscode-ws-jsonrpc");
  // Use DOM listeners so the reader and the reconnect owner both receive close/error.
  const rpc: import("vscode-ws-jsonrpc").IWebSocket = {
    send: (data) => socket.send(data),
    onMessage: (cb) => socket.addEventListener("message", (event) => cb(event.data)),
    onClose: (cb) => socket.addEventListener("close", (event) => cb(event.code, event.reason)),
    onError: (cb) =>
      socket.addEventListener("error", () => cb(new Error("Language server socket error"))),
    dispose: () => socket.close(),
  };
  const reader = new WebSocketMessageReader(rpc);
  const writer = new WebSocketMessageWriter(rpc);
  return new MonacoLanguageClient({
    name: server,
    clientOptions: {
      documentSelector: SERVER_LANGUAGES[server],
      // A replacement client needs fresh JSON-RPC transports after every close.
      connectionOptions: { maxRestartCount: 0 },
      middleware: createDiagnosticsMiddleware(server, onPublishDiagnostics),
    },
    messageTransports: { reader, writer },
  });
};

// vscode-languageclient converts the wire severity (1–4) to VS Code severity
// (0–3) before calling this middleware. Native squiggles keep the original objects.
type EditorDiagnostic = Omit<LspDiagnostic, "severity"> & { severity: 0 | 1 | 2 | 3 };
const WIRE_SEVERITIES = [1, 2, 3, 4] as const;

export function createDiagnosticsMiddleware(
  server: ServerName,
  onPublishDiagnostics?: LspClientDeps["onPublishDiagnostics"],
) {
  return {
    handleDiagnostics<Uri extends { toString(): string }, D extends EditorDiagnostic>(
      uri: Uri,
      diagnostics: D[],
      next: (uri: Uri, diagnostics: D[]) => void,
    ): void {
      try {
        onPublishDiagnostics?.(
          server,
          uri.toString(),
          diagnostics.map((d) => ({
            range: d.range,
            message: d.message,
            code: d.code,
            source: d.source,
            severity: WIRE_SEVERITIES[d.severity],
          })),
        );
      } finally {
        next(uri, diagnostics);
      }
    },
  };
}

async function disposeClient(client: ManagedLanguageClient): Promise<void> {
  try {
    await client.stop();
  } catch {
    // A disconnected or still-initializing client may already refuse shutdown.
  }
  try {
    await client.dispose?.();
  } catch {
    // The physical socket was already closed by the connection owner.
  }
}

export function createLspClient(deps: LspClientDeps): LspClient {
  const clients = new Map<ServerName, AbortController>();
  const build = deps.createLanguageClient ?? defaultCreateLanguageClient;
  const diagnosticOwners = new Map<string, AbortSignal>();

  return {
    start(server) {
      if (clients.has(server)) return;
      const lifetime = new AbortController();
      clients.set(server, lifetime);
      deps.onServerState(server, "starting");
      void (async () => {
        try {
          await deps.ensureServicesInitialized();
          if (lifetime.signal.aborted) return;
          await openLspConnection(server, {
            signal: lifetime.signal,
            workspaceRoot: deps.workspaceRoot,
            socketFactory: deps.socketFactory,
            onState: (state, detail) => deps.onServerState(server, state, detail),
            onOpen: async (socket, signal) => {
              signal.addEventListener(
                "abort",
                () => {
                  for (const [uri, owner] of diagnosticOwners) {
                    if (owner === signal) {
                      diagnosticOwners.delete(uri);
                      deps.onPublishDiagnostics?.(server, uri, []);
                    }
                  }
                },
                { once: true },
              );
              const client = await build({
                server,
                socket,
                onPublishDiagnostics: (name, uri, diagnostics) => {
                  if (signal.aborted) return;
                  if (diagnostics.length) diagnosticOwners.set(uri, signal);
                  else diagnosticOwners.delete(uri);
                  deps.onPublishDiagnostics?.(name, uri, diagnostics);
                },
              });
              if (signal.aborted) {
                await disposeClient(client);
                return;
              }
              signal.addEventListener(
                "abort",
                () => {
                  void disposeClient(client);
                },
                { once: true },
              );
              await client.start();
            },
          });
        } catch (error) {
          if (!lifetime.signal.aborted) {
            deps.onServerState(
              server,
              "error",
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      })();
    },
    stop(server) {
      const lifetime = clients.get(server);
      if (!lifetime) return;
      clients.delete(server);
      lifetime.abort();
      deps.onServerRemoved(server);
    },
    runningServers() {
      return new Set(clients.keys());
    },
  };
}
