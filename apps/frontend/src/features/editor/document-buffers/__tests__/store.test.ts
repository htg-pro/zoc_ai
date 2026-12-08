import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const bridge = vi.hoisted(() => ({
  workspaceReadDocument: vi.fn(),
  workspaceSaveDocument: vi.fn(),
}));
vi.mock("@/lib/tauri-bridge", () => bridge);
import {
  __resetDocumentBuffersForTests,
  activateDocument,
  checkExternalChange,
  closeDocument,
  documentIdentity,
  editDocument,
  isDocumentDirty,
  loadDocument,
  openDocument,
  resolveDocument,
  restoreDraft,
  saveDocument,
  useDocumentBuffers,
  workspaceDraftPaths,
} from "../store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const disk = (content = "const n = 1;", hash = "base", path = "/workspace/src/a.ts") => ({
  path,
  content,
  hash,
});
const current = (key: string) => useDocumentBuffers.getState().documents[key];
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
  });
  __resetDocumentBuffersForTests();
  vi.clearAllMocks();
  bridge.workspaceReadDocument.mockResolvedValue(disk());
  bridge.workspaceSaveDocument.mockImplementation(async (path: string, content: string) => ({
    status: "saved",
    document: disk(content, "saved", path),
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("workspace document identity and loading", () => {
  it("uses one canonical tab for absolute and normalized relative paths", async () => {
    const first = await openDocument("/workspace", "src/./a.ts");
    expect(await openDocument("/workspace", "/workspace/src/a.ts")).toBe(first);
    expect(useDocumentBuffers.getState().tabs).toEqual([first]);
    expect(bridge.workspaceReadDocument).toHaveBeenCalledTimes(1);
    expect(bridge.workspaceReadDocument).toHaveBeenCalledWith("/workspace/src/a.ts", "/workspace");
    expect(current(first).uri).toBe("file:///workspace/src/a.ts");
  });
  it("rejects escaping and sibling paths before I/O", async () => {
    for (const path of ["../secret", "/workspace-neighbour/a", "src/../../a", "a\0.ts"])
      await expect(openDocument("/workspace", path)).rejects.toThrow("inside");
    expect(bridge.workspaceReadDocument).not.toHaveBeenCalled();
  });
  it("keeps Windows and UNC paths valid and encoded", () => {
    expect(documentIdentity("C:\\repo", "src\\a b.ts").uri).toBe("file:///C:/repo/src/a%20b.ts");
    expect(documentIdentity("\\\\server\\repo", "src\\a.ts").uri).toBe(
      "file://server/repo/src/a.ts",
    );
  });
  it("coalesces concurrent loads and preserves selection while a prior tab resolves", async () => {
    const pending = deferred<ReturnType<typeof disk>>();
    bridge.workspaceReadDocument
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(disk("second", "b", "/workspace/b.ts"));
    const first = openDocument("/workspace", "src/a.ts");
    const same = openDocument("/workspace", "src/a.ts");
    const secondKey = await openDocument("/workspace", "b.ts");
    pending.resolve(disk());
    const firstKey = await first;
    expect(await same).toBe(firstKey);
    expect(useDocumentBuffers.getState().active["/workspace"]).toBe(secondKey);
    expect(current(firstKey).text).toBe("const n = 1;");
    expect(bridge.workspaceReadDocument).toHaveBeenCalledTimes(2);
  });
  it("does not let a closed load populate a newly reopened tab", async () => {
    const pending = deferred<ReturnType<typeof disk>>();
    bridge.workspaceReadDocument
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(disk("new", "new"));
    const first = openDocument("/workspace", "src/a.ts");
    const key = documentIdentity("/workspace", "src/a.ts").key;
    expect(closeDocument(key)).toBe(true);
    await openDocument("/workspace", "src/a.ts");
    pending.resolve(disk("stale", "stale"));
    await first;
    expect(current(key).text).toBe("new");
  });
  it("reports native structured failures and retries without pretending an empty file", async () => {
    bridge.workspaceReadDocument.mockRejectedValueOnce({
      code: "document_io",
      message: "Permission denied",
    });
    const key = await openDocument("/workspace", "src/a.ts");
    expect(current(key).status).toBe("error");
    expect(current(key).error).toBe("Permission denied");
    await loadDocument(key);
    expect(current(key).status).toBe("ready");
  });
});

describe("hash guarded saving and explicit close", () => {
  it("keeps per-tab dirty state and passes the exact baseline and workspace to save", async () => {
    const a = await openDocument("/workspace", "src/a.ts");
    const b = await openDocument("/workspace", "b.ts");
    editDocument(a, "edited");
    activateDocument(a);
    expect(isDocumentDirty(current(a))).toBe(true);
    expect(isDocumentDirty(current(b))).toBe(false);
    expect(closeDocument(a)).toBe(false);
    expect(await saveDocument(a)).toBe(true);
    expect(bridge.workspaceSaveDocument).toHaveBeenCalledWith(
      "/workspace/src/a.ts",
      "edited",
      "base",
      "/workspace",
    );
    expect(isDocumentDirty(current(a))).toBe(false);
    expect(closeDocument(a)).toBe(true);
    expect(useDocumentBuffers.getState().active["/workspace"]).toBe(b);
  });
  it("retains edits made during a save and coalesces duplicate save requests", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "first");
    const pending = deferred<{ status: "saved"; document: ReturnType<typeof disk> }>();
    bridge.workspaceSaveDocument.mockReturnValueOnce(pending.promise);
    const save = saveDocument(key);
    expect(saveDocument(key)).toBe(save);
    editDocument(key, "second");
    expect(closeDocument(key, true)).toBe(false);
    pending.resolve({ status: "saved", document: disk("first", "first-hash") });
    expect(await save).toBe(false);
    expect(current(key)).toMatchObject({
      text: "second",
      baselineText: "first",
      baselineHash: "first-hash",
      saving: false,
    });
    expect(await saveDocument(key)).toBe(true);
    expect(bridge.workspaceSaveDocument).toHaveBeenLastCalledWith(
      "/workspace/src/a.ts",
      "second",
      "first-hash",
      "/workspace",
    );
  });
  it("keeps a failed save dirty and recoverable, and permits retry", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "edits");
    bridge.workspaceSaveDocument.mockRejectedValueOnce({
      code: "workspace_changed",
      message: "The workspace changed",
    });
    expect(await saveDocument(key)).toBe(false);
    expect(current(key)).toMatchObject({
      text: "edits",
      saving: false,
      error: "The workspace changed",
    });
    expect(workspaceDraftPaths("/workspace")).toEqual(["/workspace/src/a.ts"]);
    expect(await saveDocument(key)).toBe(true);
  });
  it("blocks blind retries on a conflict until the displayed disk version is accepted", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "edits");
    bridge.workspaceSaveDocument.mockResolvedValueOnce({
      status: "conflict",
      document: disk("external", "external-hash"),
    });
    expect(await saveDocument(key)).toBe(false);
    expect(await saveDocument(key)).toBe(false);
    expect(bridge.workspaceSaveDocument).toHaveBeenCalledTimes(1);
    resolveDocument(key, "keep-edits");
    expect(current(key)).toMatchObject({
      text: "edits",
      baselineText: "external",
      baselineHash: "external-hash",
    });
    expect(await saveDocument(key)).toBe(true);
  });
  it("cannot recreate a deleted file through a conflict retry", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "edits");
    bridge.workspaceSaveDocument.mockResolvedValueOnce({ status: "conflict", document: null });
    expect(await saveDocument(key)).toBe(false);
    resolveDocument(key, "keep-edits");
    expect(await saveDocument(key)).toBe(false);
    expect(current(key).external).toBeNull();
    expect(current(key).text).toBe("edits");
  });
});

describe("external changes and crash drafts", () => {
  it("refreshes clean content and keeps dirty text behind a conflict", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    bridge.workspaceReadDocument.mockResolvedValueOnce(disk("external", "external"));
    await checkExternalChange(key);
    expect(current(key).text).toBe("external");
    editDocument(key, "mine");
    bridge.workspaceReadDocument.mockResolvedValueOnce(disk("new external", "new"));
    await checkExternalChange(key);
    expect(current(key)).toMatchObject({ text: "mine", external: { content: "new external" } });
    resolveDocument(key, "disk");
    expect(current(key).text).toBe("new external");
    expect(isDocumentDirty(current(key))).toBe(false);
  });
  it("protects edits typed while an external read is pending", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    const pending = deferred<ReturnType<typeof disk>>();
    bridge.workspaceReadDocument.mockReturnValueOnce(pending.promise);
    const check = checkExternalChange(key);
    editDocument(key, "mine");
    pending.resolve(disk("external", "external"));
    await check;
    expect(current(key).text).toBe("mine");
    expect(current(key).external?.content).toBe("external");
  });
  it("exposes deletion when a watcher read reports document_missing", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "mine");
    bridge.workspaceReadDocument.mockRejectedValueOnce({
      code: "document_missing",
      message: "Deleted",
    });
    await checkExternalChange(key);
    expect(current(key).external).toBeNull();
  });
  it("offers a crash draft without silently restoring or saving it", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "unsaved");
    __resetDocumentBuffersForTests();
    await openDocument("/workspace", "src/a.ts");
    expect(current(key).text).toBe("const n = 1;");
    expect(current(key).recovery?.text).toBe("unsaved");
    expect(await saveDocument(key)).toBe(false);
    restoreDraft(key);
    expect(current(key).text).toBe("unsaved");
    expect(isDocumentDirty(current(key))).toBe(true);
    expect(await saveDocument(key)).toBe(true);
    expect(workspaceDraftPaths("/workspace")).toEqual([]);
  });
  it("restores a stale draft with its original baseline and requires conflict resolution", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "unsaved");
    __resetDocumentBuffersForTests();
    bridge.workspaceReadDocument.mockResolvedValueOnce(disk("new disk", "new disk"));
    await openDocument("/workspace", "src/a.ts");
    restoreDraft(key);
    expect(current(key)).toMatchObject({
      text: "unsaved",
      baselineHash: "base",
      external: { content: "new disk" },
    });
    expect(await saveDocument(key)).toBe(false);
    resolveDocument(key, "disk");
    expect(current(key).text).toBe("new disk");
    expect(workspaceDraftPaths("/workspace")).toEqual([]);
  });
  it("discards a draft only through an explicit action and scopes recovery to its workspace", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "unsaved");
    expect(workspaceDraftPaths("/other")).toEqual([]);
    expect(closeDocument(key)).toBe(false);
    expect(closeDocument(key, true)).toBe(true);
    expect(workspaceDraftPaths("/workspace")).toEqual([]);
  });
  it("warns when recovery persistence fails while retaining the live buffer", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    const fail = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Quota");
    });
    editDocument(key, "unsaved");
    expect(current(key).text).toBe("unsaved");
    expect(useDocumentBuffers.getState().recoveryError).toContain("could not be saved");
    fail.mockRestore();
  });
  it("preserves unreadable recovery data and warns instead of overwriting it", async () => {
    localStorage.setItem("zoc:editor-drafts:v1:/workspace", "corrupt original");
    const key = await openDocument("/workspace", "src/a.ts");
    editDocument(key, "live edits");
    expect(current(key).text).toBe("live edits");
    expect(localStorage.getItem("zoc:editor-drafts:v1:/workspace")).toBe("corrupt original");
    expect(useDocumentBuffers.getState().recoveryError).toContain("could not be read");
  });
  it("does not apply an external result from a tab generation that was closed", async () => {
    const key = await openDocument("/workspace", "src/a.ts");
    const pending = deferred<ReturnType<typeof disk>>();
    bridge.workspaceReadDocument.mockReturnValueOnce(pending.promise);
    const check = checkExternalChange(key);
    closeDocument(key);
    bridge.workspaceReadDocument.mockResolvedValueOnce(disk("reopened", "base"));
    await openDocument("/workspace", "src/a.ts");
    pending.resolve(disk("stale external", "stale"));
    await check;
    expect(current(key).text).toBe("reopened");
  });
});
