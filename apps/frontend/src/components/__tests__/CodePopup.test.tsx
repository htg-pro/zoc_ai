import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentBuffer, DocumentLocation } from "@/features/editor/document-buffers/store";

const bridge = vi.hoisted(() => ({
  workspaceReadDocument: vi.fn(),
  workspaceSaveDocument: vi.fn(),
  onFsChanged: vi.fn(async () => () => {}),
  isTauri: () => false,
}));
vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("@/features/editor/document-buffers/MonacoWorkbench", async () => {
  const { editDocument } = await import("@/features/editor/document-buffers/store");
  return {
    MonacoWorkbench: ({
      document,
      location,
      readOnly,
    }: {
      document: DocumentBuffer;
      location?: DocumentLocation;
      readOnly?: boolean;
    }) => (
      <textarea
        aria-label="Edit source"
        value={document.text}
        readOnly={readOnly || !!document.recovery}
        data-location={JSON.stringify(location)}
        onChange={(event) => editDocument(document.key, event.target.value)}
      />
    ),
  };
});
const { CodePopup } = await import("@/components/CodePopup");
const { __resetDocumentBuffersForTests, useDocumentBuffers } =
  await import("@/features/editor/document-buffers/store");
const files = [
  { id: "src/alpha.ts", name: "alpha.ts", depth: 1, kind: "file" as const },
  { id: "src/beta.ts", name: "beta.ts", depth: 1, kind: "file" as const },
];
const baseProps = {
  mode: "file" as const,
  open: true,
  workspaceRoot: "/workspace",
  file: files[0],
  files,
  onSelectFile: vi.fn(),
  onOpenChange: vi.fn(),
};
function mount(
  props: Partial<typeof baseProps> & {
    location?: DocumentLocation;
    locationNonce?: number;
    readOnly?: boolean;
  } = {},
) {
  return render(<CodePopup {...baseProps} {...props} />);
}
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  __resetDocumentBuffersForTests();
  vi.clearAllMocks();
  bridge.workspaceReadDocument.mockImplementation(async (path: string) => ({
    path,
    content: "export function alpha() {\n  return 1;\n}",
    hash: "base",
  }));
  bridge.workspaceSaveDocument.mockImplementation(async (path: string, content: string) => ({
    status: "saved",
    document: { path, content, hash: "saved" },
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("shows the active file's language-service readiness and failure reason", async () => {
  const { useApp } = await import("@/lib/store");
  const { setTrustWorkspace, setTrust } = await import("@/lib/trust");
  const server = "typescript-language-server";
  setTrustWorkspace(baseProps.workspaceRoot);
  setTrust("restricted");
  mount();
  await screen.findByRole("textbox", { name: "Edit source" });
  expect(screen.getByRole("status")).toHaveTextContent("Trust this workspace in Settings");
  act(() => setTrust("trusted"));
  act(() => useApp.getState().setServerState(server, "starting"));
  expect(screen.getByRole("status")).toHaveTextContent("typescript-language-server · starting");
  act(() =>
    useApp.getState().setServerState(server, "error", "Install the server and reopen the editor."),
  );
  expect(screen.getByRole("status")).toHaveTextContent("Install the server");
  act(() => useApp.getState().setServerState(server, "connected"));
  expect(screen.getByRole("status")).toHaveTextContent("typescript-language-server · ready");
  act(() => {
    useApp.getState().removeServer(server);
    setTrust("restricted");
    setTrustWorkspace(null);
  });
});

it("loads a real guarded document and enables saving only after an edit", async () => {
  mount();
  const editor = await screen.findByRole("textbox", { name: "Edit source" });
  expect(bridge.workspaceReadDocument).toHaveBeenCalledWith(
    "/workspace/src/alpha.ts",
    "/workspace",
  );
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  fireEvent.change(editor, { target: { value: "const edited = true;" } });
  expect(screen.getByText("Unsaved")).toBeInTheDocument();
  fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
  await waitFor(() =>
    expect(bridge.workspaceSaveDocument).toHaveBeenCalledWith(
      "/workspace/src/alpha.ts",
      "const edited = true;",
      "base",
      "/workspace",
    ),
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeDisabled());
});

it("keeps edits across tab changes and warns before discarding a dirty tab", async () => {
  const view = mount();
  const editor = await screen.findByRole("textbox", { name: "Edit source" });
  fireEvent.change(editor, { target: { value: "unsaved alpha" } });
  view.rerender(<CodePopup {...baseProps} file={files[1]} />);
  await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));
  fireEvent.click(screen.getByRole("tab", { name: "alpha.ts •" }));
  expect(screen.getByRole("textbox", { name: "Edit source" })).toHaveValue("unsaved alpha");
  fireEvent.click(screen.getByRole("button", { name: "Close alpha.ts" }));
  expect(screen.getByRole("alertdialog", { name: "Unsaved changes" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getAllByRole("tab")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Close alpha.ts" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(screen.getAllByRole("tab")).toHaveLength(1);
});

it("keeps file identity on native failure and retries", async () => {
  bridge.workspaceReadDocument.mockRejectedValueOnce({
    code: "document_io",
    message: "Permission denied",
  });
  mount();
  expect(await screen.findByRole("alert")).toHaveTextContent("Permission denied");
  expect(screen.getByRole("tab", { name: "alpha.ts" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("textbox", { name: "Edit source" });
  expect(bridge.workspaceReadDocument).toHaveBeenCalledTimes(2);
});

it("retains failed saves and exposes conflict comparison before another save", async () => {
  bridge.workspaceSaveDocument.mockResolvedValueOnce({
    status: "conflict",
    document: { path: "/workspace/src/alpha.ts", content: "disk changed", hash: "new" },
  });
  mount();
  fireEvent.change(await screen.findByRole("textbox", { name: "Edit source" }), {
    target: { value: "my edits" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("The disk file changed while you were editing.");
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Compare changes" }));
  expect(screen.getByText("my edits")).toBeInTheDocument();
  expect(screen.getByText("disk changed")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Keep my edits" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(bridge.workspaceSaveDocument).toHaveBeenLastCalledWith(
      "/workspace/src/alpha.ts",
      "my edits",
      "new",
      "/workspace",
    ),
  );
});

it("offers recovered drafts and prevents saving until restore or discard", async () => {
  localStorage.setItem(
    "zoc:editor-drafts:v1:/workspace",
    JSON.stringify([
      {
        path: "/workspace/src/alpha.ts",
        text: "old draft",
        baselineText: "old disk",
        baselineHash: "old",
        updatedAt: 1,
      },
    ]),
  );
  mount();
  await screen.findByText("An unsaved draft from the previous app session is available.");
  expect(screen.getByRole("textbox", { name: "Edit source" })).toHaveAttribute("readonly");
  fireEvent.click(screen.getByRole("button", { name: "Restore draft" }));
  expect(screen.getByRole("textbox", { name: "Edit source" })).toHaveValue("old draft");
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  expect(screen.getByText("The disk file changed while you were editing.")).toBeInTheDocument();
});

it("opens the picker and selects a file with Enter; Escape dismisses only the picker", async () => {
  const onSelectFile = vi.fn();
  const onOpenChange = vi.fn();
  mount({ onSelectFile, onOpenChange });
  await screen.findByRole("textbox", { name: "Edit source" });
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "p", ctrlKey: true });
  const search = screen.getByRole("textbox", { name: "Jump to file" });
  fireEvent.keyDown(search, { key: "Escape" });
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "p", ctrlKey: true });
  fireEvent.change(screen.getByRole("textbox", { name: "Jump to file" }), {
    target: { value: "beta" },
  });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Jump to file" }), { key: "Enter" });
  expect(onSelectFile).toHaveBeenCalledWith(files[1]);
});

it("filters declarations and navigates the editor to the exact symbol line", async () => {
  bridge.workspaceReadDocument.mockResolvedValueOnce({
    path: "/workspace/src/alpha.ts",
    content: "const x = 1;\nexport function alpha() {}\nexport class Beta {}",
    hash: "base",
  });
  mount();
  await screen.findByRole("textbox", { name: "Edit source" });
  fireEvent.click(screen.getByRole("button", { name: "Show the outline" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Filter the outline" }), {
    target: { value: "bet" },
  });
  expect(screen.queryByRole("button", { name: /alpha function/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Beta/ }));
  expect(screen.getByRole("textbox", { name: "Edit source" })).toHaveAttribute(
    "data-location",
    JSON.stringify({ line: 3, column: 1 }),
  );
});

it("passes explicit ranges through and keeps the shared viewer read only", async () => {
  const location = { line: 2, column: 4, endLine: 3, endColumn: 1 };
  mount({ location, locationNonce: 9, readOnly: true });
  const editor = await screen.findByRole("textbox", { name: "Edit source" });
  expect(editor).toHaveAttribute("data-location", JSON.stringify(location));
  expect(editor).toHaveAttribute("readonly");
  fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
  expect(bridge.workspaceSaveDocument).not.toHaveBeenCalled();
});

it("dismisses the popup without losing dirty buffers", async () => {
  const onOpenChange = vi.fn();
  const view = mount({ onOpenChange });
  fireEvent.change(await screen.findByRole("textbox", { name: "Edit source" }), {
    target: { value: "unsaved" },
  });
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  view.unmount();
  expect(Object.values(useDocumentBuffers.getState().documents)[0].text).toBe("unsaved");
});

it("stops late watch subscriptions after the popup closes", async () => {
  let resolve!: (stop: () => void) => void;
  bridge.onFsChanged.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const view = mount();
  await screen.findByRole("textbox", { name: "Edit source" });
  view.unmount();
  const stop = vi.fn();
  await act(async () => resolve(stop));
  expect(stop).toHaveBeenCalledTimes(1);
});

describe("diff mode", () => {
  it("retains the caller-owned body and shared accessible frame", () => {
    render(
      <CodePopup mode="diff" open title="Diff: alpha.ts" onOpenChange={vi.fn()}>
        <p>real diff body</p>
      </CodePopup>,
    );
    expect(screen.getByRole("dialog", { name: "Diff: alpha.ts" })).toBeInTheDocument();
    expect(screen.getByText("real diff body")).toBeInTheDocument();
  });
});
