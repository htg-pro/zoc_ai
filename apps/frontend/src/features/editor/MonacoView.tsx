import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ErrorInfo, ReactNode } from "react";
import type { OnMount } from "@monaco-editor/react";
import type { OpenFile } from "@/lib/store";
import { useApp } from "@/lib/store";
import { useReducedMotion } from "@/lib/reduced-motion";
import {
  clearActiveEditor,
  setActiveEditor,
  setCursorPosition,
  revealPosition,
  takePendingReveal,
} from "@/lib/editor-actions";
import type { Severity } from "@/lib/problem-matchers";
import { workspaceRelative } from "@/lib/paths";
import { captureMonaco, ensureServicesInitialized, toMonacoModelUri } from "./lsp/monaco-services";
import { createInlineCompletionsProvider } from "./inline-completions";
import { describeProvenance } from "./provenance-lens";
import { streamCompletion } from "@/lib/completions-client";
import { toast } from "@/components/ui/toast";
import { InlineEditOverlay, type InlineEditOverlayContext } from "./InlineEditOverlay";
import {
  AgentEditAnimator,
  type AgentEditMeta,
  type AnimatorEditorHandle,
  type PlannedEdit,
} from "./AgentEditAnimator";
import { registerAgentEditTarget } from "./agent-edit-bridge";

const Editor = lazy(async () => {
  // `monaco-vscode-api` must initialize before the first editor is created.
  // Initialization failure is non-fatal for editing: the boundary still loads
  // Monaco, while the LSP lifecycle reports the server state as unavailable.
  await ensureServicesInitialized().catch(() => undefined);
  const module = await import("@monaco-editor/react");
  return { default: module.default };
});

// Loosely-typed Monaco handles — we only touch a small, stable surface so we
// avoid a hard dependency on monaco's types in the view layer.
type MonacoEditor = Parameters<OnMount>[0];
type MonacoNamespace = Parameters<OnMount>[1];
type DecorationsCollection = NonNullable<
  ReturnType<NonNullable<MonacoEditor["createDecorationsCollection"]>>
>;

/**
 * Advanced Monaco surface (R3.9, R3.10).
 *
 * While the agent is editing the active file we decorate a moving window of
 * "agent editing" lines (highlight + left accent + glyph) and render a blinking
 * caret that advances line by line to simulate live typing. All motion is gated
 * behind `prefers-reduced-motion`: when reduced, a single static highlighted
 * line and a non-blinking caret are shown instead.
 */
export function MonacoView({
  file,
  agentEditing = false,
}: {
  file: OpenFile;
  agentEditing?: boolean;
}) {
  const update = useApp((s) => s.updateFile);
  const breakpoints = useApp((s) => s.breakpoints[file.path]);
  const minimap = useApp((s) => s.editorSettings.minimap);
  const stickyScroll = useApp((s) => s.editorSettings.stickyScroll);
  const fontSize = useApp((s) => s.editorSettings.fontSize);
  const diagnostics = useApp((s) => s.diagnostics);
  const workspaceRoot = useApp((s) => s.workspaceRoot);
  const reducedMotion = useReducedMotion();
  const modelUri = useMemo(
    () => toMonacoModelUri(file.path, workspaceRoot),
    [file.path, workspaceRoot],
  );

  const editorRef = useRef<MonacoEditor | null>(null);
  const monacoRef = useRef<MonacoNamespace | null>(null);
  const decorationsRef = useRef<DecorationsCollection | null>(null);
  const breakpointDecorationsRef = useRef<DecorationsCollection | null>(null);
  const caretWidgetRef = useRef<{
    node: HTMLSpanElement;
    widget: unknown;
    position: { lineNumber: number; column: number };
  } | null>(null);
  const inlineCompletionsRef = useRef<{ dispose(): void } | null>(null);
  const agentAnimatorRef = useRef<AgentEditAnimator | null>(null);
  const [mountTick, setMountTick] = useState(0);
  const [inlineHintVisible, setInlineHintVisible] = useState(false);
  // Part 8.2: local ⌘K inline-edit overlay state (no store coupling).
  const [inlineEditCtx, setInlineEditCtx] = useState<InlineEditOverlayContext | null>(null);

  const editorOptions = useMemo(
    () => ({
      automaticLayout: true,
      fontFamily: "JetBrains Mono, ui-monospace, monospace",
      // UR4.8: the registry setting, not a literal. It was a literal 13 while `editor.fontSize`
      // sat in the registry with a control and no reader.
      fontSize,
      lineNumbers: "on" as const,
      glyphMargin: true,
      folding: true,
      lineDecorationsWidth: 12,
      minimap: { enabled: minimap },
      stickyScroll: { enabled: stickyScroll },
      scrollBeyondLastLine: false,
      renderLineHighlight: "gutter" as const,
      renderWhitespace: "selection" as const,
      smoothScrolling: true,
      cursorBlinking: "smooth" as const,
      cursorSmoothCaretAnimation: "on" as const,
      inlineSuggest: { enabled: true, showToolbar: "onHover" as const },
      padding: { top: 12 },
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
    }),
    [minimap, stickyScroll, fontSize],
  );

  const handleMount = useCallback<OnMount>((editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    // Capture the single Monaco instance @monaco-editor/react loaded so the LSP
    // service layer initializes against it (task 7.1). Idempotent.
    captureMonaco(monaco);
    // §3.3 R8.1: register the inline AI completions provider against the
    // captured Monaco instance. Streamed tokens grow the ghost text by
    // re-triggering the inline-suggest query (R10.2). Disposed on unmount.
    inlineCompletionsRef.current?.dispose();
    inlineCompletionsRef.current = createInlineCompletionsProvider(
      monaco as unknown as Parameters<typeof createInlineCompletionsProvider>[0],
      {
        streamCompletion,
        onGhostTextChange: (text) => setInlineHintVisible(text.length > 0),
      },
    );
    setActiveEditor(editor as never);
    editor.onDidFocusEditorText?.(() => setActiveEditor(editor as never));
    // Track caret position for the status bar (Phase 14).
    const pos = editor.getPosition?.();
    if (pos) setCursorPosition({ line: pos.lineNumber, column: pos.column });
    editor.onDidChangeCursorPosition?.((e) =>
      setCursorPosition({ line: e.position.lineNumber, column: e.position.column }),
    );
    decorationsRef.current = editor.createDecorationsCollection?.([]) ?? null;
    breakpointDecorationsRef.current = editor.createDecorationsCollection?.([]) ?? null;
    // Toggle a breakpoint when the glyph margin (left of line numbers) is clicked.
    editor.onMouseDown?.((e) => {
      const t = e.target as { type?: number; position?: { lineNumber?: number } | null };
      const GLYPH_MARGIN = monaco.editor.MouseTargetType?.GUTTER_GLYPH_MARGIN ?? 2;
      if (t?.type === GLYPH_MARGIN && t.position?.lineNumber) {
        const path = useApp.getState().activeFile;
        if (path) useApp.getState().toggleBreakpoint(path, t.position.lineNumber);
      }
    });
    // Cmd-K / Ctrl-K inline edit: capture the selection + surrounding context
    // and open the prompt. Reads store state lazily to avoid stale closures.
    editor.addAction?.({
      id: "zoc.inline-edit",
      label: "Zoc: Inline Edit",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK],
      contextMenuGroupId: "modification",
      contextMenuOrder: 0,
      run: (ed) => {
        const model = ed.getModel();
        const sel = ed.getSelection();
        if (!model || !sel) return;
        let startPosition: { lineNumber: number; column: number } = sel.getStartPosition();
        let start = model.getOffsetAt(startPosition);
        let end = model.getOffsetAt(sel.getEndPosition());
        let selection = model.getValueInRange(sel);

        // Cursor-style fallback: with no selection, edit the complete current
        // line (including an empty line, which permits an insertion).
        if (start === end) {
          const lineNumber = startPosition.lineNumber;
          startPosition = { lineNumber, column: 1 };
          start = model.getOffsetAt(startPosition);
          end = model.getOffsetAt({
            lineNumber,
            column: model.getLineMaxColumn(lineNumber),
          });
          selection = model.getLineContent(lineNumber);
        }

        const full = model.getValue();
        const WINDOW = 200;
        const state = useApp.getState();
        const path = state.activeFile ?? "";
        const language = state.openFiles.find((f) => f.path === path)?.language ?? "";
        const visiblePosition = ed.getScrolledVisiblePosition(startPosition);
        const anchorTop = Math.max(8, (visiblePosition?.top ?? 52) - 44);
        setInlineEditCtx({
          filePath: path,
          language,
          selection,
          prefix: full.slice(Math.max(0, start - WINDOW), start),
          suffix: full.slice(end, Math.min(full.length, end + WINDOW)),
          start,
          end,
          fullText: full,
          anchorTop,
        });
      },
    });
    // UR7.5: the ledger answers "which Run wrote this line, with which model" for the
    // selection. A read of a local file, so it is offered wherever a file is open rather
    // than only on a Run's own receipt card — the question outlives the transcript.
    editor.addAction?.({
      id: "zoc.provenance-for-selection",
      label: "Zoc: Which Run wrote this?",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.5,
      run: (ed) => {
        const sel = ed.getSelection();
        if (!sel) return;
        const state = useApp.getState();
        const path = workspaceRelative(state.activeFile ?? "", state.workspaceRoot);
        void describeProvenance(path, sel.startLineNumber, sel.endLineNumber);
      },
    });
    const layout = () => {
      if (editor.getDomNode()) editor.layout();
    };
    layout();
    window.requestAnimationFrame(layout);
    window.requestAnimationFrame(() => window.requestAnimationFrame(layout));
    setMountTick((n) => n + 1);
  }, []);

  // Mount one persistent animator for both approved Agent edits and Cmd+K.
  // Review diffs are dispatched here only after the gateway's post-commit
  // summary, so the live buffer never changes before user approval succeeds.
  useEffect(() => {
    if (mountTick === 0) return;
    const editor = editorRef.current as unknown as AnimatorEditorHandle | null;
    if (!editor?.createDecorationsCollection) return;

    const animator = new AgentEditAnimator({
      editor,
      cadenceMs: reducedMotion ? 0 : 50,
      holdMs: reducedMotion ? 200 : 1500,
      toast: {
        success: (message, options) => void toast.success(message, options),
        error: (message, options) => void toast.error(message, options),
      },
    });
    agentAnimatorRef.current = animator;
    const unregister = registerAgentEditTarget(file.path, async (application) => {
      const openFile = useApp.getState().openFiles.find((open) => open.path === file.path);
      if (openFile?.dirty) {
        toast.warning("Agent changes were applied on disk, but this buffer has unsaved edits", {
          description: file.path,
        });
        return;
      }
      const applied = await animator.applyEdits(application.edits, {
        filePath: file.path,
        adds: application.adds,
        dels: application.dels,
      });
      if (applied.length !== application.edits.length) return;
      const content = editor.getModel()?.getValue();
      if (content === undefined) return;
      useApp.setState((state) => ({
        openFiles: state.openFiles.map((open) =>
          open.path === file.path ? { ...open, content, dirty: false } : open,
        ),
      }));
    });

    return () => {
      unregister();
      animator.dispose();
      if (agentAnimatorRef.current === animator) agentAnimatorRef.current = null;
    };
  }, [file.path, mountTick, reducedMotion]);

  const applyAnimatedPlan = useCallback(
    (plan: PlannedEdit[], meta?: AgentEditMeta): Promise<PlannedEdit[]> => {
      const animator = agentAnimatorRef.current;
      return animator ? animator.applyPlan(plan, meta) : Promise.resolve([]);
    },
    [],
  );

  // Agent-editing decorations + caret driver.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const collection = decorationsRef.current;
    if (!editor || !monaco || !collection) return;

    const clearAll = () => {
      collection.set([]);
      const caret = caretWidgetRef.current;
      if (caret) {
        editor.removeContentWidget?.(caret.widget as never);
        caretWidgetRef.current = null;
      }
    };

    if (!agentEditing) {
      clearAll();
      return;
    }

    const model = editor.getModel?.();
    const lineCount: number = model?.getLineCount?.() ?? file.content.split("\n").length;
    if (lineCount <= 0) {
      clearAll();
      return;
    }

    // Ensure a caret content widget exists.
    if (!caretWidgetRef.current) {
      const node = document.createElement("span");
      node.className = `monaco-agent-caret ${reducedMotion ? "" : "motion-caret-blink"}`.trim();
      const position = { lineNumber: 1, column: 1 };
      const widget = {
        getId: () => "agent.editing.caret",
        getDomNode: () => node,
        getPosition: () => ({
          position,
          preference: [monaco.editor.ContentWidgetPositionPreference.EXACT],
        }),
      };
      editor.addContentWidget?.(widget as never);
      caretWidgetRef.current = { node, widget, position };
    }

    const WINDOW = 3;
    const applyAt = (caretLine: number) => {
      const start = Math.max(1, caretLine - WINDOW + 1);
      const decos: unknown[] = [];
      for (let ln = start; ln <= caretLine; ln++) {
        decos.push({
          range: new monaco.Range(ln, 1, ln, 1),
          options: {
            isWholeLine: true,
            className: "agent-edit-line",
            linesDecorationsClassName: "agent-edit-line-margin",
            glyphMarginClassName: ln === caretLine ? "agent-edit-glyph" : undefined,
          },
        });
      }
      collection.set(decos as never);

      const caret = caretWidgetRef.current;
      if (caret) {
        const col = (model?.getLineMaxColumn?.(caretLine) as number) ?? 1;
        caret.position.lineNumber = caretLine;
        caret.position.column = col;
        editor.layoutContentWidget?.(caret.widget as never);
        if (!reducedMotion) editor.revealLineInCenterIfOutsideViewport?.(caretLine);
      }
    };

    if (reducedMotion) {
      // Static: a single highlighted line + non-blinking caret, no advancing.
      applyAt(Math.min(lineCount, 1));
      return;
    }

    let caretLine = 1;
    applyAt(caretLine);
    const timer = window.setInterval(() => {
      caretLine = caretLine >= lineCount ? 1 : caretLine + 1;
      applyAt(caretLine);
    }, 900);

    return () => {
      window.clearInterval(timer);
      clearAll();
    };
  }, [agentEditing, reducedMotion, file.path, file.content, mountTick]);

  // Render breakpoint glyphs in the gutter for the active file.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const collection = breakpointDecorationsRef.current;
    if (!editor || !monaco || !collection) return;
    const lines = breakpoints ?? [];
    collection.set(
      lines.map((ln) => ({
        range: new monaco.Range(ln, 1, ln, 1),
        options: {
          glyphMarginClassName: "zoc-breakpoint-glyph",
          glyphMarginHoverMessage: { value: "Breakpoint" },
          stickiness: 1,
        },
      })) as never,
    );
  }, [breakpoints, mountTick]);

  // Push diagnostics (Phase 5) into Monaco as squiggle markers for this file.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current as unknown as {
      editor: {
        setModelMarkers: (m: unknown, owner: string, markers: unknown[]) => void;
        MarkerSeverity: Record<string, number>;
      };
    } | null;
    if (!editor || !monaco) return;
    const model = (editor as { getModel?: () => unknown }).getModel?.();
    if (!model) return;
    const sev = (s: Severity): number => {
      const M = monaco.editor.MarkerSeverity;
      return s === "error" ? M.Error : s === "warning" ? M.Warning : s === "info" ? M.Info : M.Hint;
    };
    const items = Object.entries(diagnostics)
      // §3.2 R2.6: native LSP markers (via the language client) own LSP
      // squiggles; skip `lsp:`-keyed store entries so they are not drawn twice.
      .filter(([key]) => !key.startsWith("lsp:"))
      .flatMap(([, list]) => list)
      .filter((d) => d.file === file.path || file.path.endsWith(d.file));
    monaco.editor.setModelMarkers(
      model,
      "zoc-diagnostics",
      items.map((d) => ({
        severity: sev(d.severity),
        message: `${d.message}${d.code ? ` (${d.code})` : ""}`,
        startLineNumber: d.line,
        startColumn: d.column,
        endLineNumber: d.line,
        endColumn: d.column + 1,
        source: d.source,
      })),
    );
  }, [diagnostics, file.path, mountTick]);

  // Drop the active-editor registration when this view unmounts.
  useEffect(
    () => () => {
      const e = editorRef.current;
      if (e) clearActiveEditor(e as never);
      setCursorPosition(null);
      inlineCompletionsRef.current?.dispose();
      inlineCompletionsRef.current = null;
    },
    [],
  );

  // R3.2/R3.3: flush a buffered reveal target once this file's editor is
  // mounted/active. A Problems-panel click that opened a not-yet-mounted file
  // buffers (line, column) via `requestReveal`; consume it here for this path
  // so the scroll + caret still land. `mountTick` ensures the active editor is
  // registered before we reveal.
  useEffect(() => {
    if (mountTick === 0) return;
    const target = takePendingReveal(file.path);
    if (target) revealPosition(target.line, target.column);
  }, [file.path, mountTick]);

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden bg-[#1e1e1e]">
      <EditorLoadBoundary file={file}>
        <Suspense fallback={<EditorFallback file={file} />}>
          <Editor
            className="h-full min-h-0 w-full min-w-0"
            wrapperProps={{
              className: "h-full min-h-0 w-full min-w-0 overflow-hidden",
            }}
            height="100%"
            width="100%"
            theme="vs-dark"
            language={file.language}
            path={modelUri}
            value={file.content}
            onChange={(v) => update(file.path, v ?? "")}
            onMount={handleMount}
            options={editorOptions}
            loading={<EditorFallback file={file} />}
          />
        </Suspense>
      </EditorLoadBoundary>
      {inlineHintVisible && !inlineEditCtx ? (
        <div
          role="status"
          className="pointer-events-none absolute bottom-3 right-3 z-10 rounded border border-white/10 bg-black/55 px-2 py-1 text-[10px] text-white/45 shadow-sm"
        >
          Tab to accept
        </div>
      ) : null}
      {/* Part 8.2: ⌘K inline-edit overlay — mounted inside the editor, local state. */}
      <InlineEditOverlay
        context={inlineEditCtx}
        getEditor={() => editorRef.current as unknown as AnimatorEditorHandle | null}
        applyPlan={applyAnimatedPlan}
        cancelApply={() => agentAnimatorRef.current?.cancel()}
        onClose={() => setInlineEditCtx(null)}
      />
    </div>
  );
}

type EditorLoadBoundaryProps = {
  children: ReactNode;
  file: OpenFile;
};

class EditorLoadBoundary extends Component<EditorLoadBoundaryProps, { hasError: boolean }> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, errorInfo: ErrorInfo) {
    console.warn("Monaco editor failed to load; using code preview fallback.", error, errorInfo);
  }

  componentDidUpdate(prevProps: EditorLoadBoundaryProps) {
    if (this.state.hasError && prevProps.file.path !== this.props.file.path) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return <EditorFallback file={this.props.file} />;
    }
    return this.props.children;
  }
}

function EditorFallback({ file }: { file: OpenFile }) {
  const lines = file.content.split("\n");

  return (
    <div
      data-testid="editor-fallback"
      className="h-full w-full min-w-full overflow-auto bg-[#1e1e1e] font-mono text-[12.5px] leading-relaxed text-[#d4d4d4]"
    >
      <div className="min-w-max py-3">
        {lines.map((line, index) => (
          <div
            key={`${file.path}-${index}`}
            className="grid min-h-[1.5rem] grid-cols-[3.5rem_minmax(0,1fr)]"
          >
            <span className="select-none border-r border-[#2a2a2a] pr-3 text-right text-[#858585]">
              {index + 1}
            </span>
            <code className="whitespace-pre px-4 text-[#d4d4d4]">
              {highlightLine(line, file.language)}
            </code>
          </div>
        ))}
      </div>
    </div>
  );
}

const KEYWORDS = new Set([
  "async",
  "await",
  "catch",
  "class",
  "const",
  "else",
  "export",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "interface",
  "let",
  "new",
  "null",
  "return",
  "throw",
  "true",
  "try",
  "type",
  "var",
  "while",
]);
const HASH_COMMENT_LANGUAGES = new Set(["bash", "python", "shell", "sh", "yaml", "yml"]);
const TOKEN_RE =
  /(\/\/.*$|#.*$|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b[A-Za-z_$][\w$]*\b|\b\d+(?:\.\d+)?\b|[{}()[\].,;:])/g;

function highlightLine(line: string, language: string) {
  const normalized = language.toLowerCase();
  const tokens = line.split(TOKEN_RE).filter(Boolean);

  if (tokens.length === 0) return null;

  return tokens.map((token, index) => (
    <span key={`${index}-${token}`} className={tokenClassName(token, normalized)}>
      {token}
    </span>
  ));
}

function tokenClassName(token: string, language: string) {
  if (token.startsWith("//") || (token.startsWith("#") && HASH_COMMENT_LANGUAGES.has(language))) {
    return "text-[#6a9955]";
  }
  if (/^["'`]/.test(token)) {
    return "text-[#ce9178]";
  }
  if (/^\d/.test(token)) {
    return "text-[#b5cea8]";
  }
  if (KEYWORDS.has(token)) {
    return "text-[#569cd6]";
  }
  if (/^[{}()[\].,;:]$/.test(token)) {
    return "text-[#808080]";
  }
  if (/^[A-Z][A-Za-z0-9_$]*$/.test(token)) {
    return "text-[#4ec9b0]";
  }
  return "";
}
