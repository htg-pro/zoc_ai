import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonacoLanguageClientOptions } from "monaco-languageclient";
import { createLspClient, type CreateLanguageClient } from "../lsp-client";
import {
  INITIAL_RECONNECT_MS,
  SERVER_NOT_INSTALLED_CLOSE_CODE,
  STARTUP_LIMIT_MS,
} from "../lsp-connection";

const { readerClosed } = vi.hoisted(() => ({
  readerClosed: vi.fn(),
}));

// Exercise the mounted adapter, including the pinned JSON-RPC reader/writer.
// Only the VS Code UI client and the local server are replaced in this handshake.
vi.mock("monaco-languageclient", () => ({
  MonacoLanguageClient: class {
    constructor(private options: MonacoLanguageClientOptions) {}
    start() {
      const { reader, writer } = this.options.messageTransports;
      expect(this.options.clientOptions.connectionOptions?.maxRestartCount).toBe(0);
      return new Promise<void>((resolve) => {
        reader.listen(() => resolve());
        reader.onClose(readerClosed);
        const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
        void writer.write(request);
      });
    }
    stop() {}
    dispose() {}
  },
}));

class Socket extends EventTarget {
  constructor(readonly workspaceRoot?: string) {
    super();
  }
  send = vi.fn();
  close = vi.fn();
  open() {
    this.dispatchEvent(new Event("open"));
  }
  disconnect(code: number) {
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}

function harness(build?: CreateLanguageClient) {
  const sockets: Socket[] = [];
  const onServerState = vi.fn();
  const onPublishDiagnostics = vi.fn();
  const client = createLspClient({
    workspaceRoot: "/work/fixture",
    ensureServicesInitialized: () => {},
    onServerState,
    onPublishDiagnostics,
    onServerRemoved: vi.fn(),
    socketFactory: (_server, root) => {
      const socket = new Socket(root);
      sockets.push(socket);
      return socket;
    },
    createLanguageClient: build,
  });
  client.start("pyright");
  return { sockets, onServerState, onPublishDiagnostics, client };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it("waits for initialize; the reader and reconnect manager both see the same physical close", async () => {
  const { client, sockets, onServerState } = harness();
  await vi.advanceTimersByTimeAsync(0);
  sockets[0].open();
  await vi.dynamicImportSettled();
  expect(JSON.parse(sockets[0].send.mock.calls[0][0]).method).toBe("initialize");
  expect(onServerState.mock.lastCall?.[1]).toBe("starting");
  sockets[0].dispatchEvent(
    new MessageEvent("message", { data: '{"jsonrpc":"2.0","id":1,"result":{}}' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(onServerState.mock.lastCall?.[1]).toBe("connected");

  sockets[0].disconnect(1006);
  expect(readerClosed).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(INITIAL_RECONNECT_MS);
  expect(sockets).toHaveLength(2);
  expect(onServerState.mock.lastCall?.[1]).toBe("starting");
  sockets[1].disconnect(SERVER_NOT_INSTALLED_CLOSE_CODE);
  expect(onServerState.mock.lastCall).toEqual([
    "pyright",
    "error",
    expect.stringContaining("pyright-langserver"),
  ]);
  await vi.advanceTimersByTimeAsync(INITIAL_RECONNECT_MS * 10);
  expect(sockets).toHaveLength(2);
  client.stop("pyright");
});

it.each(["build", "initialize"])("reports a %s failure and releases its socket", async (stage) => {
  const failure = new Error("initialization rejected");
  const { client, sockets, onServerState } = harness(() => {
    if (stage === "build") throw failure;
    return { start: () => Promise.reject(failure), stop: vi.fn() };
  });
  await vi.advanceTimersByTimeAsync(0);
  sockets[0].open();
  await vi.advanceTimersByTimeAsync(0);
  expect(onServerState.mock.lastCall).toEqual(["pyright", "error", failure.message]);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  sockets[0].disconnect(1000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sockets).toHaveLength(1);
  client.stop("pyright");
});

it("discards a delayed build, diagnostics, and errors from a replaced socket", async () => {
  const old = { start: vi.fn(), stop: vi.fn(), dispose: vi.fn() };
  let finishBuild!: (value: typeof old) => void;
  let publishOld: Parameters<CreateLanguageClient>[0]["onPublishDiagnostics"];
  const current = { start: vi.fn(), stop: vi.fn() };
  const { sockets, client, onServerState, onPublishDiagnostics } = harness(
    ({ onPublishDiagnostics }) => {
      if (publishOld) return current;
      publishOld = onPublishDiagnostics;
      return new Promise((resolve) => {
        finishBuild = resolve;
      });
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  sockets[0].open();
  sockets[0].disconnect(1006);
  await vi.advanceTimersByTimeAsync(INITIAL_RECONNECT_MS);
  sockets[1].open();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.start).toHaveBeenCalledOnce();
  finishBuild(old);
  await vi.advanceTimersByTimeAsync(0);
  sockets[0].dispatchEvent(new Event("error"));
  publishOld!("pyright", "file:///old.py", []);
  expect(onPublishDiagnostics).not.toHaveBeenCalled();
  expect(old.start).not.toHaveBeenCalled();
  expect(old.dispose).toHaveBeenCalledOnce();
  expect(sockets[1].close).not.toHaveBeenCalled();
  expect(onServerState.mock.lastCall?.[1]).toBe("connected");
  client.stop("pyright");
});

it("a late initialization failure cannot erase replacement readiness or leave stale problems", async () => {
  let rejectOld!: (reason: Error) => void;
  const { client, sockets, onServerState, onPublishDiagnostics } = harness(
    ({ onPublishDiagnostics: publish }) => ({
      start() {
        if (sockets.length !== 1) return;
        publish!("pyright", "file:///old.py", [
          { range: { start: { line: 1, character: 1 } }, message: "stale" },
        ]);
        return new Promise<void>((_, reject) => {
          rejectOld = reject;
        });
      },
      stop: vi.fn(),
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  sockets[0].open();
  await vi.advanceTimersByTimeAsync(0);
  sockets[0].disconnect(1006);
  expect(onPublishDiagnostics.mock.lastCall).toEqual(["pyright", "file:///old.py", []]);
  await vi.advanceTimersByTimeAsync(INITIAL_RECONNECT_MS);
  expect(sockets[1].workspaceRoot).toBe("/work/fixture");
  sockets[1].open();
  await vi.advanceTimersByTimeAsync(0);
  rejectOld(new Error("stale handshake"));
  await vi.advanceTimersByTimeAsync(0);
  expect(onServerState.mock.lastCall?.[1]).toBe("connected");
  client.stop("pyright");
});

it("stopping before startup prevents opening a socket for the old workspace", async () => {
  const { client, sockets } = harness();
  client.stop("pyright");
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(0);
});

it("times out initialization, closes the native transport, and ignores late readiness", async () => {
  let complete!: () => void;
  const { client, onServerState, sockets } = harness(() => ({
    start: () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    stop: vi.fn(),
  }));
  await vi.advanceTimersByTimeAsync(0);
  sockets[0].open();
  await vi.advanceTimersByTimeAsync(STARTUP_LIMIT_MS);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(onServerState.mock.lastCall).toEqual([
    "pyright",
    "error",
    expect.stringContaining("did not finish initializing"),
  ]);
  complete();
  await vi.advanceTimersByTimeAsync(0);
  expect(onServerState.mock.lastCall?.[1]).toBe("error");
  client.stop("pyright");
});
