import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { OnMount, EditorProps } from "@monaco-editor/react";
import type { ComponentType } from "react";
import { getSetting, subscribeSettings, WORD_WRAP_KEY } from "@/lib/settings";
import { editorKeybinding } from "@/keyboard/editor-keybindings";
import { loadOverrides, subscribeKeybindings } from "@/lib/keybinding-overrides";
import { bindCommands } from "@/keyboard/command-registry";
import { clearActiveEditor, setActiveEditor } from "@/lib/editor-actions";
import { requestOpenFile } from "@/shell/open-file";
import { captureMonaco, ensureServicesInitialized } from "../lsp/monaco-services";
import { useLspLifecycle } from "../useLspLifecycle";
import {
  editDocument,
  isDocumentDirty,
  saveDocument,
  useDocumentBuffers,
  type DocumentBuffer,
  type DocumentLocation,
} from "./store";
import { setEditorSelection } from "./selection";

type Monaco = Parameters<OnMount>[1];
type Editor = Parameters<OnMount>[0];
type Model = NonNullable<ReturnType<Editor["getModel"]>>;
const models = new Map<string, Model>();
const viewStates = new Map<string, ReturnType<Editor["saveViewState"]>>();
// Closing a tab releases its model. Hiding the popup preserves tab undo history.
useDocumentBuffers.subscribe((state) => {
  for (const [key, model] of models) {
    if (!state.documents[key]) {
      model.dispose();
      models.delete(key);
      viewStates.delete(key);
    }
  }
});

export function MonacoWorkbench({
  document,
  location,
  locationNonce = 0,
  onPosition,
  readOnly = false,
  onOpenFilePicker,
}: {
  document: DocumentBuffer;
  location?: DocumentLocation;
  locationNonce?: number;
  onPosition: (line: number, column: number) => void;
  readOnly?: boolean;
  onOpenFilePicker?: () => void;
}) {
  const [EditorComponent, setEditorComponent] = useState<ComponentType<EditorProps> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const [mounted, setMounted] = useState(0);
  const keybindingsRevision = useSyncExternalStore(subscribeKeybindings, () =>
    JSON.stringify(loadOverrides()),
  );
  const wrap = useSyncExternalStore(subscribeSettings, () => getSetting(WORD_WRAP_KEY) === true);
  useLspLifecycle(document.workspaceRoot);

  useEffect(() => {
    let live = true;
    void ensureServicesInitialized()
      .then(() => import("@monaco-editor/react"))
      .then((module) => {
        if (live) setEditorComponent(() => module.default);
      })
      .catch((cause: unknown) => {
        if (live)
          setError(cause instanceof Error ? cause.message : "The editor could not be initialized.");
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    // A file URI has one model in Monaco. Release inactive workspace models before reusing a URI.
    for (const [key, model] of models) {
      if (useDocumentBuffers.getState().documents[key]?.workspaceRoot !== document.workspaceRoot) {
        model.dispose();
        models.delete(key);
        viewStates.delete(key);
      }
    }
    let model = models.get(document.key);
    if (!model) {
      model = monaco.editor.createModel(
        useDocumentBuffers.getState().documents[document.key]?.text ?? "",
        document.language,
        monaco.Uri.parse(document.uri),
      );
      models.set(document.key, model);
    }
    const initial = editor.getModel();
    editor.setModel(model);
    if (initial && ![...models.values()].includes(initial)) initial.dispose();
    const viewState = viewStates.get(document.key);
    if (viewState) editor.restoreViewState(viewState);
    editor.focus();
    setActiveEditor(editor);
    const contentListener = model.onDidChangeContent(() => {
      editDocument(document.key, model!.getValue());
      publishSelection(editor, document.key);
    });
    const selectionListener = editor.onDidChangeCursorSelection(() => {
      const position = editor.getPosition();
      if (position) onPosition(position.lineNumber, position.column);
      publishSelection(editor, document.key);
    });
    const position = editor.getPosition();
    if (position) onPosition(position.lineNumber, position.column);
    return () => {
      if (useDocumentBuffers.getState().documents[document.key])
        viewStates.set(document.key, editor.saveViewState());
      else viewStates.delete(document.key);
      contentListener.dispose();
      selectionListener.dispose();
      setEditorSelection(null);
      clearActiveEditor(editor);
    };
  }, [document.key, document.language, document.uri, document.workspaceRoot, mounted, onPosition]);

  useEffect(() => {
    const model = models.get(document.key);
    if (model && model.getValue() !== document.text) model.setValue(document.text);
    editorRef.current?.updateOptions({ readOnly: readOnly || document.recovery !== null });
    if (editorRef.current) publishSelection(editorRef.current, document.key);
  }, [document.key, document.text, document.baselineHash, document.recovery, mounted, readOnly]);

  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || !location) return;
    const range = model.validateRange({
      startLineNumber: location.line,
      startColumn: location.column ?? 1,
      endLineNumber: location.endLine ?? location.line,
      endColumn: location.endColumn ?? location.column ?? 1,
    });
    editor.setSelection(range);
    editor.revealRangeInCenter(range);
    editor.focus();
  }, [document.key, location, locationNonce, mounted]);

  useEffect(() => {
    if (!mounted) return;
    const monaco = monacoRef.current!;
    const opener = monaco.editor.registerEditorOpener({
      openCodeEditor: async (_source, resource, selection) => {
        if (resource.scheme !== "file") return false;
        const range =
          selection && "startLineNumber" in selection
            ? {
                line: selection.startLineNumber,
                column: selection.startColumn,
                endLine: selection.endLineNumber,
                endColumn: selection.endColumn,
              }
            : selection
              ? { line: selection.lineNumber, column: selection.column }
              : undefined;
        requestOpenFile(resource.fsPath, range);
        return true;
      },
    });
    return () => opener.dispose();
  }, [mounted]);

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const unavailable = () => {
      const current = useDocumentBuffers.getState().documents[document.key];
      return !current || current.status !== "ready"
        ? "The editor document is unavailable."
        : readOnly || current.recovery
          ? "Resolve recovery or enable editing first."
          : null;
    };
    const saveDocumentCommand = async () => {
      const reason = unavailable();
      if (reason) throw new Error(reason);
      if (!(await saveDocument(document.key)))
        throw new Error("Save failed. Resolve the editor's error or disk conflict.");
    };
    const actionUnavailable = (id: string, navigation = false) => {
      const current = useDocumentBuffers.getState().documents[document.key];
      const reason = navigation
        ? !current || current.status !== "ready"
          ? "The editor document is unavailable."
          : null
        : unavailable();
      if (reason) return reason;
      const action = editor.getAction(id);
      return !action || !action.isSupported()
        ? "This editor action has no available language provider."
        : null;
    };
    const editorAction = async (id: string, navigation = false) => {
      const reason = actionUnavailable(id, navigation);
      if (reason) throw new Error(reason);
      await editor.getAction(id)!.run();
    };
    const commands = [
      { id: "editor.save", label: "Save the current file", run: saveDocumentCommand, unavailable },
      {
        id: "editor.undo",
        label: "Undo editor change",
        run: () => editorAction("undo"),
        unavailable,
      },
      {
        id: "editor.redo",
        label: "Redo editor change",
        run: () => editorAction("redo"),
        unavailable,
      },
      {
        id: "editor.format",
        label: "Format the current file",
        run: () => editorAction("editor.action.formatDocument"),
        unavailable: () =>
          unavailable() ??
          (editor.getAction("editor.action.formatDocument")?.isSupported()
            ? null
            : "No formatting provider is available for this document."),
      },
      {
        id: "editor.gotoLine",
        label: "Go to line",
        run: () => editorAction("editor.action.gotoLine", true),
        unavailable: () => actionUnavailable("editor.action.gotoLine", true),
      },
      {
        id: "editor.gotoSymbol",
        label: "Go to symbol in file",
        run: () => editorAction("editor.action.quickOutline", true),
        unavailable: () => actionUnavailable("editor.action.quickOutline", true),
      },
      ...(onOpenFilePicker
        ? [
            {
              id: "editor.open",
              label: "Open workspace file",
              run: onOpenFilePicker,
              unavailable: () => null,
            },
          ]
        : []),
    ];
    const unbind = bindCommands(commands);
    const overrides = loadOverrides();
    const keys = (id: string) => {
      const key = editorKeybinding(id, overrides, monaco);
      return key === null ? [] : [key];
    };
    const otherActions = commands
      .filter((command) => command.id !== "editor.save" && command.id !== "editor.open")
      .map((command) =>
        editor.addAction({
          id: `zoc.command.${command.id}`,
          label: command.label,
          keybindings: keys(command.id),
          run: command.run,
        }),
      );
    const save = editor.addAction({
      id: "zoc.document.save",
      label: "Save document",
      keybindings: keys("editor.save"),
      run: saveDocumentCommand,
    });
    const picker = onOpenFilePicker
      ? editor.addAction({
          id: "zoc.document.open",
          label: "Open workspace file",
          keybindings: keys("editor.open"),
          run: onOpenFilePicker,
        })
      : undefined;
    return () => {
      unbind();
      otherActions.forEach((action) => action.dispose());
      save.dispose();
      picker?.dispose();
    };
  }, [
    mounted,
    document.key,
    document.workspaceRoot,
    readOnly,
    onOpenFilePicker,
    keybindingsRevision,
  ]);

  if (error)
    return (
      <p role="alert" className="p-6 text-warn">
        Editor unavailable: {error}
      </p>
    );
  if (!EditorComponent)
    return (
      <p role="status" className="p-6 text-text-3">
        Starting editor…
      </p>
    );
  return (
    <EditorComponent
      height="100%"
      theme="vs-dark"
      keepCurrentModel
      options={{
        automaticLayout: true,
        fontSize: 12,
        minimap: { enabled: false },
        wordWrap: wrap ? "on" : "off",
        scrollBeyondLastLine: false,
        readOnly: readOnly || document.recovery !== null,
        ariaLabel: `${readOnly ? "Preview" : "Edit"} ${document.path}`,
      }}
      onMount={(editor, monaco) => {
        captureMonaco(monaco);
        editorRef.current = editor;
        monacoRef.current = monaco;
        setMounted((value) => value + 1);
      }}
    />
  );
}

function publishSelection(editor: Editor, key: string): void {
  const document = useDocumentBuffers.getState().documents[key];
  const range = editor.getSelection();
  const model = editor.getModel();
  if (!document || !range || !model || range.isEmpty() || document.baselineHash === null) {
    setEditorSelection(null);
    return;
  }
  setEditorSelection({
    path: document.path,
    workspaceRoot: document.workspaceRoot,
    text: model.getValueInRange(range),
    range: {
      line: range.startLineNumber,
      column: range.startColumn,
      endLine: range.endLineNumber,
      endColumn: range.endColumn,
    },
    hash: document.baselineHash,
    dirty: isDocumentDirty(document),
  });
}
