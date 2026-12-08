import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { Diagnostic } from "@/lib/problem-matchers";
import { lspSourceKey } from "../lsp/diagnostics-bridge";

// Capture the fs-changed callback and unsubscribe spy so the test can drive
// `fs://changed` events and assert unsubscription on dispose.
const h = vi.hoisted(() => ({
  fsCb: null as ((paths: string[]) => void) | null,
  sockets: [] as Array<{ close: ReturnType<typeof vi.fn>; root: string | undefined }>,
  unsub: vi.fn(),
}));

vi.mock("@/lib/tauri-bridge", () => ({
  workspaceReadDocument: vi.fn(async (path: string) => ({
    path,
    content: "value = 1",
    hash: "fixture",
  })),
  onFsChanged: vi.fn(async (cb: (paths: string[]) => void) => {
    h.fsCb = cb;
    return h.unsub;
  }),
  fsStat: vi.fn(async (path: string) =>
    path.includes("deleted")
      ? { exists: false, is_dir: false, is_file: false, size: 0, modified_ms: null }
      : { exists: true, is_dir: false, is_file: true, size: 1, modified_ms: null },
  ),
  isTauri: () => false,
}));

// Keep the heavy monaco services layer inert in this hook test.
vi.mock("../lsp/monaco-services", async (original) => ({
  ...(await original<typeof import("../lsp/monaco-services")>()),
  ensureServicesInitialized: vi.fn(async () => undefined),
}));
vi.mock("../lsp/native-socket", () => ({
  NativeLanguageSocket: class extends EventTarget {
    close = vi.fn();
    constructor(
      _server: string,
      readonly root: string | undefined,
    ) {
      super();
      h.sockets.push(this);
    }
  },
}));

import { useApp } from "@/lib/store";
import { __resetTrustForTests, setTrustWorkspace, setTrust } from "@/lib/trust";
import { __resetDocumentBuffersForTests, openDocument } from "../document-buffers/store";
import { useLspLifecycle } from "../useLspLifecycle";

const initial = useApp.getState();

function diag(file: string): Diagnostic {
  return { source: "pyright", file, line: 1, column: 1, severity: "error", message: "m" };
}

beforeEach(() => {
  useApp.setState({ ...initial, diagnostics: {}, openFiles: [] });
  h.fsCb = null;
  h.sockets.length = 0;
  h.unsub.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("useLspLifecycle diagnostics wiring (task 4.2)", () => {
  it("adds no lsp:* keys and leaves checker entries untouched with no server (R7.1, R7.2)", async () => {
    const checker: Diagnostic[] = [
      {
        source: "typescript",
        file: "/ws/a.ts",
        line: 1,
        column: 1,
        severity: "error",
        message: "e",
      },
    ];
    useApp.setState({ diagnostics: { typescript: checker } });

    const { unmount } = renderHook(() => useLspLifecycle());
    await waitFor(() => expect(h.fsCb).not.toBeNull());

    const diagnostics = useApp.getState().diagnostics;
    // No server connected → no LSP entries were created.
    expect(Object.keys(diagnostics).some((k) => k.startsWith("lsp:"))).toBe(false);
    // The command-checker entry is byte-identical.
    expect(diagnostics.typescript).toBe(checker);
    unmount();
  });

  it("clears the lsp:* entry for a confirmed-deleted file, and ignores events after dispose (R5.1, R5.5)", async () => {
    const key = lspSourceKey("file:///ws/deleted.ts");
    const kept = lspSourceKey("file:///ws/keep.ts");
    useApp.setState({
      diagnostics: {
        [key]: [diag("/ws/deleted.ts")],
        [kept]: [diag("/ws/keep.ts")],
        typescript: [diag("/ws/a.ts")],
      },
    });

    const { unmount } = renderHook(() => useLspLifecycle());
    await waitFor(() => expect(h.fsCb).not.toBeNull());

    // A deletion event for the deleted file clears only its lsp entry.
    h.fsCb?.(["/ws/deleted.ts"]);
    await waitFor(() => expect(key in useApp.getState().diagnostics).toBe(false));
    const afterDelete = useApp.getState().diagnostics;
    expect(kept in afterDelete).toBe(true); // other lsp entry kept
    expect(afterDelete.typescript).toBeDefined(); // checker entry kept

    // R5.5: after dispose, unsubscribe fired and later events change nothing.
    unmount();
    expect(h.unsub).toHaveBeenCalledTimes(1);
    const snapshot = useApp.getState().diagnostics;
    h.fsCb?.(["/ws/keep.ts"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(useApp.getState().diagnostics).toBe(snapshot);
    expect(kept in useApp.getState().diagnostics).toBe(true);
  });
});

it("only opens a language socket for the exact trusted workspace and closes it immediately on revocation or switch", async () => {
  __resetTrustForTests();
  __resetDocumentBuffersForTests();
  const sockets = h.sockets;
  setTrustWorkspace("/ws");
  setTrust("restricted");
  await openDocument("/ws", "one.py");
  await openDocument("/ws-other", "two.py");
  const view = renderHook(({ root }) => useLspLifecycle(root), { initialProps: { root: "/ws" } });
  await act(async () => {});
  expect(sockets).toHaveLength(0);
  act(() => setTrust("trusted"));
  await waitFor(() => expect(sockets).toHaveLength(1));
  expect(sockets[0].root).toBe("/ws");

  act(() => setTrust("restricted"));
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(useApp.getState().serverStates.has("pyright")).toBe(false);
  act(() => setTrust("trusted"));
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => {
    setTrustWorkspace("/ws-other");
    setTrust("trusted");
  });
  expect(sockets[1].close).toHaveBeenCalledOnce();
  await act(async () => {});
  expect(sockets).toHaveLength(2);
  view.rerender({ root: "/ws-other" });
  await waitFor(() => expect(sockets).toHaveLength(3));
  expect(sockets[2].root).toBe("/ws-other");

  view.unmount();
  expect(sockets[2].close).toHaveBeenCalledOnce();
  __resetTrustForTests();
  __resetDocumentBuffersForTests();
});
