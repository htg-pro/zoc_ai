import { afterEach, expect, it, vi } from "vitest";
import { NativeLanguageSocket } from "../native-socket";

const { invoke, waitForLanguageServerTrust } = vi.hoisted(() => ({
  invoke: vi.fn(),
  waitForLanguageServerTrust: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/lsp-trust", () => ({ waitForLanguageServerTrust }));

afterEach(() => {
  invoke.mockReset();
  waitForLanguageServerTrust.mockReset();
  vi.unstubAllGlobals();
});

it("uses the trusted root, retains frame order and closes the native session", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  let trust!: () => void;
  waitForLanguageServerTrust.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        trust = resolve;
      }),
  );
  let read = 0;
  invoke.mockImplementation(async (command: string) => {
    if (command !== "lsp_read") return;
    if (read++ === 0) return { kind: "message", data: '{"jsonrpc":"2.0","id":1,"result":{}}' };
    return new Promise(() => {});
  });
  const mockOpened = vi.fn();
  const receive = vi.fn();
  const socket = new NativeLanguageSocket("pyright", "/work/selected folder");
  socket.addEventListener("open", mockOpened);
  socket.addEventListener("message", receive);
  await vi.waitFor(() => expect(waitForLanguageServerTrust).toHaveBeenCalledOnce());
  expect(invoke).not.toHaveBeenCalled();
  trust();
  await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce());
  expect(mockOpened).toHaveBeenCalledOnce();
  expect(invoke.mock.calls[0]).toEqual([
    "lsp_open",
    { id: expect.any(String), expectedRoot: "/work/selected folder", server: "pyright" },
  ]);
  const id: string = invoke.mock.calls[0][1].id;
  socket.send('{"jsonrpc":"2.0","id":2}');
  socket.send('{"jsonrpc":"2.0","id":3}');
  await vi.waitFor(() =>
    expect(invoke.mock.calls.filter(([command]) => command === "lsp_write")).toEqual([
      ["lsp_write", { id, message: '{"jsonrpc":"2.0","id":2}' }],
      ["lsp_write", { id, message: '{"jsonrpc":"2.0","id":3}' }],
    ]),
  );
  socket.close();
  expect(invoke).toHaveBeenLastCalledWith("lsp_close", { id });
});

it("reports native isolation errors without switching transports", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  waitForLanguageServerTrust.mockResolvedValue(undefined);
  invoke.mockImplementation(async (command: string) => {
    if (command === "lsp_open") throw new Error("Bubblewrap isolation is unavailable.");
  });
  const opened = vi.fn();
  const socket = new NativeLanguageSocket("rust-analyzer", "/work/selected");
  socket.addEventListener("open", opened);
  const closed = await new Promise<CloseEvent>((resolve) => {
    socket.addEventListener("close", (event) => resolve(event as CloseEvent), { once: true });
  });
  expect(closed.reason).toBe("Bubblewrap isolation is unavailable.");
  expect(closed.code).toBe(1008);
  expect(opened).not.toHaveBeenCalled();
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["lsp_open", "lsp_close"]);
});
