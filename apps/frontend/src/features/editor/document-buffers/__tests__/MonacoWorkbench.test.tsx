import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OnMount } from "@monaco-editor/react";
import { useEffect, useRef } from "react";
import {
  __resetDocumentBuffersForTests,
  activateDocument,
  closeDocument,
  editDocument,
  openDocument,
  saveDocument,
  useDocumentBuffers,
  type DocumentLocation,
} from "../store";
import { MonacoWorkbench } from "../MonacoWorkbench";
import { getActiveText, hasActiveEditor, setActiveText } from "@/lib/editor-actions";
import { executeCommand } from "@/keyboard/command-registry";
import { readEditorSelection } from "../selection";
import { resetSetting, setSetting, WORD_WRAP_KEY } from "@/lib/settings";
import { resetOverride, setOverride } from "@/lib/keybinding-overrides";
import { clearOpenFileRequest, useOpenFileRequest } from "@/shell/open-file";

type Range = {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
};
class FakeRange {
  constructor(
    readonly startLineNumber = 1,
    readonly startColumn = 1,
    readonly endLineNumber = 1,
    readonly endColumn = 1,
  ) {}
  isEmpty() {
    return this.startLineNumber === this.endLineNumber && this.startColumn === this.endColumn;
  }
}
class FakeModel {
  listeners = new Set<() => void>();
  undoStack: string[] = [];
  disposed = false;
  constructor(
    private text: string,
    readonly uri: string,
  ) {}
  getValue() {
    return this.text;
  }
  getFullModelRange() {
    const lines = this.text.split("\n");
    return new FakeRange(1, 1, lines.length, lines[lines.length - 1].length + 1);
  }
  setValue(text: string) {
    this.undoStack = [];
    this.text = text;
    this.notify();
  }
  type(text: string) {
    this.undoStack.push(this.text);
    this.text = text;
    this.notify();
  }
  undo() {
    const previous = this.undoStack.pop();
    if (previous !== undefined) {
      this.text = previous;
      this.notify();
    }
  }
  notify() {
    this.listeners.forEach((listener) => listener());
  }
  onDidChangeContent(listener: () => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  getValueInRange(range: Range) {
    const lines = this.text.split("\n");
    const offset = (line: number, column: number) =>
      lines.slice(0, line - 1).reduce((total, text) => total + text.length + 1, 0) + column - 1;
    return this.text.slice(
      offset(range.startLineNumber, range.startColumn),
      offset(range.endLineNumber, range.endColumn),
    );
  }
  validateRange(range: Range) {
    const lines = this.text.split("\n");
    const startLine = Math.min(Math.max(1, range.startLineNumber), lines.length);
    const endLine = Math.min(Math.max(startLine, range.endLineNumber), lines.length);
    return new FakeRange(
      startLine,
      Math.min(Math.max(1, range.startColumn), lines[startLine - 1].length + 1),
      endLine,
      Math.min(Math.max(1, range.endColumn), lines[endLine - 1].length + 1),
    );
  }
  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }
}
class FakeEditor {
  actions = new Map<string, { run: () => unknown; keybindings?: number[] }>();
  addAction(action: { id: string; run: () => unknown; keybindings?: number[] }) {
    this.actions.set(action.id, action);
    return { dispose: () => this.actions.delete(action.id) };
  }
  model: FakeModel | null = new FakeModel("", "temporary");
  range = new FakeRange();
  cursorListeners = new Set<() => void>();
  options: Record<string, unknown> = {};
  getModel() {
    return this.model;
  }
  getRawOptions() {
    return this.options;
  }
  executeEdits(_source: string, edits: { text: string }[]) {
    if (!this.model) return false;
    this.model.type(edits[0].text);
    return true;
  }
  pushUndoStop() {
    return true;
  }
  setModel(model: FakeModel) {
    this.model = model;
  }
  saveViewState() {
    return { range: this.range };
  }
  restoreViewState(view: { range: FakeRange }) {
    this.range = view.range;
  }
  getPosition() {
    return { lineNumber: this.range.endLineNumber, column: this.range.endColumn };
  }
  getSelection() {
    return this.range;
  }
  setSelection(range: Range) {
    this.range = new FakeRange(
      range.startLineNumber,
      range.startColumn,
      range.endLineNumber,
      range.endColumn,
    );
    this.cursorListeners.forEach((listener) => listener());
  }
  onDidChangeCursorSelection(listener: () => void) {
    this.cursorListeners.add(listener);
    return { dispose: () => this.cursorListeners.delete(listener) };
  }
  revealRangeInCenter = vi.fn();
  focus = vi.fn();
  updateOptions(options: Record<string, unknown>) {
    this.options = { ...this.options, ...options };
  }
}
const fixture = vi.hoisted(() => ({
  editor: null as FakeEditor | null,
  namespace: null as unknown as Parameters<OnMount>[1],
  created: [] as FakeModel[],
  opener: null as null | { openCodeEditor: (...args: unknown[]) => Promise<boolean> },
}));
const bridge = vi.hoisted(() => ({
  workspaceReadDocument: vi.fn(),
  workspaceSaveDocument: vi.fn(),
  isTauri: () => false,
}));
vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("../../useLspLifecycle", () => ({ useLspLifecycle: vi.fn() }));
vi.mock("../../lsp/monaco-services", async (original) => ({
  ...(await original<typeof import("../../lsp/monaco-services")>()),
  ensureServicesInitialized: async () => {},
  captureMonaco: vi.fn(),
}));
function FakeMonacoEditor({
  onMount,
  options,
}: {
  onMount: OnMount;
  options: Record<string, unknown>;
}) {
  const initialMount = useRef(onMount);
  useEffect(() => {
    initialMount.current(fixture.editor as unknown as Parameters<OnMount>[0], fixture.namespace);
  }, []);
  return <div data-testid="monaco" data-wrap={String(options.wordWrap)} />;
}
vi.mock("@monaco-editor/react", () => ({ default: FakeMonacoEditor }));
function ActiveEditor({ location, nonce = 0 }: { location?: DocumentLocation; nonce?: number }) {
  const state = useDocumentBuffers();
  const key = state.active["/workspace"];
  const document = state.documents[key];
  return document ? (
    <MonacoWorkbench
      document={document}
      location={location}
      locationNonce={nonce}
      onPosition={onPosition}
    />
  ) : null;
}
const onPosition = vi.fn();
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  __resetDocumentBuffersForTests();
  clearOpenFileRequest();
  vi.clearAllMocks();
  fixture.created = [];
  fixture.editor = new FakeEditor();
  fixture.namespace = {
    KeyMod: { CtrlCmd: 1 },
    KeyCode: { KeyS: 2, KeyP: 4 },
    Uri: { parse: (uri: string) => ({ toString: () => uri }) },
    editor: {
      createModel: (text: string, _language: string, uri: { toString: () => string }) => {
        const model = new FakeModel(text, uri.toString());
        fixture.created.push(model);
        return model;
      },
      registerEditorOpener: (opener: typeof fixture.opener) => {
        fixture.opener = opener;
        return {
          dispose: () => {
            fixture.opener = null;
          },
        };
      },
    },
  } as unknown as Parameters<OnMount>[1];
  bridge.workspaceReadDocument.mockImplementation(async (path: string) => ({
    path,
    content: "line one\nline two\nline three",
    hash: "disk-hash",
  }));
  bridge.workspaceSaveDocument.mockImplementation(async (path: string, content: string) => ({
    status: "saved",
    document: { path, content, hash: "new-hash" },
  }));
  resetSetting("user", WORD_WRAP_KEY);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("retains one model and its undo history and cursor when switching tabs", async () => {
  const a = await openDocument("/workspace", "a.ts");
  render(<ActiveEditor />);
  await waitFor(() => expect(fixture.editor!.getModel()?.uri).toBe("file:///workspace/a.ts"));
  const first = fixture.editor!.getModel()!;
  act(() => {
    first.type("edited a");
    fixture.editor!.setSelection(new FakeRange(1, 4, 1, 4));
  });
  let b!: string;
  await act(async () => {
    b = await openDocument("/workspace", "b.py");
  });
  await waitFor(() => expect(fixture.editor!.getModel()?.uri).toBe("file:///workspace/b.py"));
  act(() => activateDocument(a));
  expect(fixture.editor!.getModel()).toBe(first);
  expect(first.getValue()).toBe("edited a");
  expect(fixture.editor!.getPosition()).toEqual({ lineNumber: 1, column: 4 });
  act(() => first.undo());
  expect(useDocumentBuffers.getState().documents[a].text).toBe("line one\nline two\nline three");
  expect(fixture.created).toHaveLength(2);
  act(() => closeDocument(b));
  expect(fixture.created[1].disposed).toBe(true);
});

it("applies exact ranges and clamps out-of-bounds navigation", async () => {
  await openDocument("/workspace", "a.ts");
  const view = render(
    <ActiveEditor location={{ line: 2, column: 2, endLine: 2, endColumn: 6 }} nonce={1} />,
  );
  await waitFor(() => expect(fixture.editor!.getSelection()).toEqual(new FakeRange(2, 2, 2, 6)));
  expect(readEditorSelection()?.text).toBe("ine ");
  view.rerender(<ActiveEditor location={{ line: 999, column: 999 }} nonce={2} />);
  expect(fixture.editor!.getPosition()).toEqual({ lineNumber: 3, column: 11 });
  expect(fixture.editor!.revealRangeInCenter).toHaveBeenCalled();
});

it("exports exact selected text and distinguishes unsaved bytes; refreshes the hash after save", async () => {
  const key = await openDocument("/workspace", "a.ts");
  render(<ActiveEditor />);
  await screen.findByTestId("monaco");
  await waitFor(() => expect(fixture.created).toHaveLength(1));
  act(() => fixture.editor!.setSelection(new FakeRange(2, 1, 2, 5)));
  expect(readEditorSelection()).toMatchObject({
    text: "line",
    hash: "disk-hash",
    dirty: false,
    range: { line: 2, column: 1, endLine: 2, endColumn: 5 },
  });
  act(() => fixture.editor!.getModel()!.type("line one\nnew text\nline three"));
  expect(readEditorSelection()).toMatchObject({ text: "new ", hash: "disk-hash", dirty: true });
  await act(async () => {
    await saveDocument(key);
  });
  expect(readEditorSelection()).toMatchObject({ text: "new ", hash: "new-hash", dirty: false });
});

it("preserves undo when external store notifications carry the same text", async () => {
  const key = await openDocument("/workspace", "a.ts");
  render(<ActiveEditor />);
  await waitFor(() => expect(fixture.created).toHaveLength(1));
  const model = fixture.editor!.getModel()!;
  act(() => model.type("edited"));
  act(() => editDocument(key, "edited"));
  expect(model.undoStack).toHaveLength(1);
});

it("keeps models while hidden but clears stale AI selection", async () => {
  await openDocument("/workspace", "a.ts");
  const view = render(<ActiveEditor />);
  await waitFor(() => expect(fixture.created).toHaveLength(1));
  act(() => fixture.editor!.setSelection(new FakeRange(1, 1, 1, 5)));
  expect(readEditorSelection()).not.toBeNull();
  view.unmount();
  expect(fixture.created[0].disposed).toBe(false);
  expect(readEditorSelection()).toBeNull();
});

it("honors editor.wordWrap through actual editor options", async () => {
  await openDocument("/workspace", "a.ts");
  render(<ActiveEditor />);
  expect(await screen.findByTestId("monaco")).toHaveAttribute("data-wrap", "off");
  act(() => setSetting("user", WORD_WRAP_KEY, true));
  expect(screen.getByTestId("monaco")).toHaveAttribute("data-wrap", "on");
});

it("routes LSP definitions with their exact location", async () => {
  await openDocument("/workspace", "a.ts");
  render(<ActiveEditor />);
  await waitFor(() => expect(fixture.opener).not.toBeNull());
  await act(async () => {
    await fixture.opener!.openCodeEditor(
      null,
      { scheme: "file", fsPath: "/workspace/b.ts" },
      { startLineNumber: 7, startColumn: 3, endLineNumber: 7, endColumn: 8 },
    );
  });
  let request: ReturnType<typeof useOpenFileRequest> = null;
  function RequestReader() {
    request = useOpenFileRequest();
    return null;
  }
  render(<RequestReader />);
  expect(request).toMatchObject({
    path: "/workspace/b.ts",
    location: { line: 7, column: 3, endLine: 7, endColumn: 8 },
  });
});

it("registers the Monaco save shortcut against the current tab", async () => {
  const key = await openDocument("/workspace", "a.ts");
  render(<ActiveEditor />);
  await waitFor(() => expect(fixture.editor!.actions.has("zoc.document.save")).toBe(true));
  act(() => fixture.editor!.getModel()!.type("save through Monaco"));
  await act(async () => {
    await fixture.editor!.actions.get("zoc.document.save")!.run();
  });
  expect(bridge.workspaceSaveDocument).toHaveBeenCalledWith(
    "/workspace/a.ts",
    "save through Monaco",
    "disk-hash",
    "/workspace",
  );
  expect(useDocumentBuffers.getState().documents[key].baselineHash).toBe("new-hash");
});

it("publishes the mounted editor for registry saves and undoable extension replacements", async () => {
  await openDocument("/workspace", "a.ts");
  const view = render(<ActiveEditor />);
  await waitFor(() => expect(hasActiveEditor()).toBe(true));
  const original = getActiveText();
  act(() => setActiveText("extension edit"));
  expect(getActiveText()).toBe("extension edit");
  act(() => fixture.editor!.getModel()!.undo());
  expect(getActiveText()).toBe(original);
  act(() => fixture.editor!.getModel()!.type("save from canonical registry"));
  await act(async () => {
    expect(await executeCommand("editor.save", () => ({ handlers: {}, snapshot: {} }))).toEqual({
      status: "executed",
    });
  });
  expect(bridge.workspaceSaveDocument).toHaveBeenCalledWith(
    "/workspace/a.ts",
    "save from canonical registry",
    "disk-hash",
    "/workspace",
  );
  view.unmount();
  expect(hasActiveEditor()).toBe(false);
  expect((await executeCommand("editor.save", () => ({ handlers: {}, snapshot: {} }))).status).toBe(
    "blocked",
  );
});

it("honors a live disabled save shortcut without disabling palette saves", async () => {
  await openDocument("/workspace", "a.ts");
  render(<ActiveEditor />);
  await waitFor(() => expect(fixture.editor!.actions.has("zoc.document.save")).toBe(true));
  act(() => setOverride("editor.save", null));
  await waitFor(() =>
    expect(fixture.editor!.actions.get("zoc.document.save")!.keybindings).toEqual([]),
  );
  act(() => fixture.editor!.getModel()!.type("save remains explicit"));
  await act(async () => {
    expect(
      (await executeCommand("editor.save", () => ({ handlers: {}, snapshot: {} }))).status,
    ).toBe("executed");
  });
  act(() => resetOverride("editor.save"));
});
