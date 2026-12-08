/** Shared file workbench and diff dialog frame. File buffers survive popup dismissal. */
import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, FileCode, ListTree, LoaderCircle, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { extractOutline, filterOutline, type OutlineSymbol } from "@/lib/outline";
import { basename, workspaceRelative } from "@/lib/paths";
import { onFsChanged } from "@/lib/tauri-bridge";
import { cn } from "@/lib/utils";
import { useApp } from "@/lib/store";
import { subscribeTrust } from "@/lib/trust";
import { languageServerTrustIssue, serverForLanguage } from "@/features/editor/lsp/lsp-registry";
import { MonacoWorkbench } from "@/features/editor/document-buffers/MonacoWorkbench";
import {
  activateDocument,
  checkExternalChange,
  documentIdentity,
  closeDocument,
  isDocumentDirty,
  loadDocument,
  openDocument,
  resolveDocument,
  restoreDraft,
  saveDocument,
  useDocumentBuffers,
  workspaceDraftPaths,
  type DocumentLocation,
} from "@/features/editor/document-buffers/store";
import type { TreeRow } from "@/shell/RightPanel";

type SharedProps = { open: boolean; onOpenChange: (open: boolean) => void };
export type CodePopupProps =
  | (SharedProps & {
      mode: "file";
      workspaceRoot: string;
      file: TreeRow;
      files: readonly TreeRow[];
      onSelectFile: (file: TreeRow) => void;
      location?: DocumentLocation;
      locationNonce?: number;
      readOnly?: boolean;
    })
  | (SharedProps & { mode: "diff"; maximized?: boolean; title: string; children: ReactNode });

export function CodePopup(props: CodePopupProps) {
  if (props.mode === "file") return <FileCodePopup {...props} />;
  return (
    <PopupFrame
      open={props.open}
      onOpenChange={props.onOpenChange}
      maximized={props.maximized}
      mode="diff"
      title={props.title}
    >
      {props.children}
    </PopupFrame>
  );
}

function PopupFrame({
  open,
  onOpenChange,
  maximized = false,
  title,
  children,
  onEscapeKeyDown,
  onKeyDown,
  mode,
}: SharedProps & {
  maximized?: boolean;
  title: string;
  children: ReactNode;
  onEscapeKeyDown?: (event: Event) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  mode: "file" | "diff";
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-backdrop backdrop-blur-[8px]" />
        <Dialog.Content
          aria-describedby={undefined}
          onEscapeKeyDown={onEscapeKeyDown}
          onKeyDown={onKeyDown}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 flex -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-popover border border-border-2 bg-bg-1",
            maximized
              ? "h-[calc(100vh-24px)] w-[calc(100vw-24px)]"
              : mode === "diff"
                ? "h-[var(--h-diff-popup)] max-h-[calc(100vh-24px)] w-[var(--w-diff-popup)] max-w-[calc(100vw-24px)]"
                : "h-[var(--h-code-popup)] max-h-[calc(100vh-24px)] w-[var(--w-code-popup)] max-w-[calc(100vw-24px)]",
          )}
        >
          {/* `sr-only` in file mode: the visible name is the header's own, and Radix needs a title
              for the dialog's accessible name either way. Diff mode passes its own visible one. */}
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function FileCodePopup(props: Extract<CodePopupProps, { mode: "file" }>) {
  const buffers = useDocumentBuffers();
  const activeKey = buffers.active[props.workspaceRoot];
  const document = activeKey ? buffers.documents[activeKey] : undefined;
  const server = document?.status === "ready" ? serverForLanguage(document.language) : undefined;
  const languageStatus = useApp((s) => server && s.serverStates.get(server));
  const trustIssue = useSyncExternalStore(subscribeTrust, () =>
    languageServerTrustIssue(props.workspaceRoot),
  );
  const statusText =
    trustIssue ??
    languageStatus?.detail ??
    (languageStatus?.state === "connected"
      ? "ready"
      : languageStatus?.state === "starting"
        ? "starting…"
        : "unavailable");
  const requestKey = useMemo(() => {
    try {
      return documentIdentity(props.workspaceRoot, props.file.id).key;
    } catch {
      return null;
    }
  }, [props.workspaceRoot, props.file.id]);
  const tabs = buffers.tabs
    .map((key) => buffers.documents[key])
    .filter((tab) => tab.workspaceRoot === props.workspaceRoot);
  const [openingError, setOpeningError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pickerIndex, setPickerIndex] = useState(0);
  const openPicker = useCallback(() => {
    setPickerOpen(true);
    setPickerIndex(0);
  }, []);
  const inputRef = useRef<HTMLInputElement>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineQuery, setOutlineQuery] = useState("");
  const [localLocation, setLocalLocation] = useState<DocumentLocation | undefined>();
  const [localNonce, setLocalNonce] = useState(0);
  const [position, setPosition] = useState({ line: 1, column: 1 });
  const onPosition = useCallback(
    (line: number, column: number) => setPosition({ line, column }),
    [],
  );
  const [pendingClose, setPendingClose] = useState<string | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);

  useEffect(() => {
    let live = true;
    setOpeningError(null);
    setLocalLocation(undefined);
    setOutlineQuery("");
    for (const path of workspaceDraftPaths(props.workspaceRoot)) {
      void openDocument(props.workspaceRoot, path, false).catch(() => {});
    }
    void openDocument(props.workspaceRoot, props.file.id).catch((cause: unknown) => {
      if (live)
        setOpeningError(cause instanceof Error ? cause.message : "The file could not be opened.");
    });
    return () => {
      live = false;
    };
  }, [props.workspaceRoot, props.file.id]);

  useEffect(() => {
    let live = true;
    let unsubscribe: (() => void) | undefined;
    const refresh = (paths?: string[]) => {
      for (const tab of Object.values(useDocumentBuffers.getState().documents)) {
        if (
          tab.workspaceRoot === props.workspaceRoot &&
          (!paths || paths.some((path) => path.replaceAll("\\", "/") === tab.path))
        )
          void checkExternalChange(tab.key);
      }
    };
    void onFsChanged((paths) => refresh(paths))
      .then((stop) => {
        if (live) unsubscribe = stop;
        else stop();
      })
      .catch(() => {
        /* Focusing the window also checks disk state; save always validates the hash. */
      });
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      live = false;
      unsubscribe?.();
      window.removeEventListener("focus", onFocus);
    };
  }, [props.workspaceRoot]);

  useEffect(() => {
    if (pickerOpen) queueMicrotask(() => inputRef.current?.focus());
  }, [pickerOpen]);
  const candidates = useMemo(
    () =>
      props.files.filter(
        (row) =>
          row.kind === "file" &&
          `${row.name} ${row.id}`.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    [props.files, query],
  );
  const choose = (row: TreeRow | undefined) => {
    if (!row) return;
    props.onSelectFile(row);
    setPickerOpen(false);
    setQuery("");
  };
  const selectTab = (key: string) => {
    setLocalLocation(undefined);
    activateDocument(key);
    const tab = useDocumentBuffers.getState().documents[key];
    choose(
      props.files.find((row) => row.id === tab.path) ?? {
        id: tab.path,
        name: basename(tab.path),
        kind: "file",
        depth: 0,
      },
    );
  };
  const finishClose = (key: string, discard = false) => {
    if (!closeDocument(key, discard)) return;
    setPendingClose(null);
    const next = useDocumentBuffers.getState().active[props.workspaceRoot];
    if (next) selectTab(next);
    else props.onOpenChange(false);
  };
  const askClose = (key: string) => {
    const tab = useDocumentBuffers.getState().documents[key];
    if (isDocumentDirty(tab) || tab.recovery) setPendingClose(key);
    else finishClose(key);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (activeKey && !props.readOnly) void saveDocument(activeKey);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "p") {
      event.preventDefault();
      setPickerOpen(true);
      setPickerIndex(0);
      return;
    }
    if (!pickerOpen) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setPickerIndex((value) => Math.min(value + 1, Math.max(0, candidates.length - 1)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setPickerIndex((value) => Math.max(value - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(candidates[pickerIndex]);
    }
  };
  const relativePath = workspaceRelative(document?.path ?? props.file.id, props.workspaceRoot);
  const outline = useMemo(
    () => (document ? extractOutline(document.text, relativePath.split(".").pop() ?? "") : []),
    [document, relativePath],
  );
  const shownSymbols = useMemo(() => filterOutline(outline, outlineQuery), [outline, outlineQuery]);
  const dirty = document ? isDocumentDirty(document) : false;
  const pendingTab = pendingClose ? buffers.documents[pendingClose] : undefined;
  const canSave =
    document?.status === "ready" &&
    dirty &&
    !document.saving &&
    document.external === undefined &&
    !document.recovery &&
    !props.readOnly;

  return (
    <PopupFrame
      open={props.open}
      onOpenChange={props.onOpenChange}
      mode="file"
      title={`${props.readOnly ? "Preview" : "Edit"}: ${basename(relativePath)}`}
      onKeyDown={onKeyDown}
      onEscapeKeyDown={(event) => {
        if (pickerOpen || pendingClose || compareOpen) {
          event.preventDefault();
          setPickerOpen(false);
          setPendingClose(null);
          setCompareOpen(false);
        }
      }}
    >
      <header className="flex h-[44px] shrink-0 items-center gap-3 border-b border-border px-3">
        <FileCode className="size-4 text-accent" aria-hidden />
        <span className="truncate font-mono text-[11px] text-text-2">{relativePath}</span>
        <span className="font-ui text-[11px] text-text-3">
          {document?.saving
            ? "Saving…"
            : document?.status === "ready"
              ? document.recovery
                ? "Draft available"
                : dirty
                  ? "Unsaved"
                  : "Saved"
              : document?.status === "error"
                ? "Unavailable"
                : "Loading…"}
        </span>
        {props.readOnly ? (
          <span className="text-text-3">Read only</span>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={!canSave}
            onClick={() => {
              if (activeKey) void saveDocument(activeKey);
            }}
          >
            Save
          </Button>
        )}
        <IconButton
          className="ml-auto"
          icon={ListTree}
          label={outlineOpen ? "Hide the outline" : "Show the outline"}
          active={outlineOpen}
          disabled={outline.length === 0}
          title={
            outline.length === 0
              ? "No declarations were found in this file."
              : `${outline.length} declarations`
          }
          onClick={() => setOutlineOpen((open) => !open)}
        />
        <Dialog.Close asChild>
          <IconButton icon={X} label="Hide file workbench" />
        </Dialog.Close>
      </header>
      <div
        role="tablist"
        aria-label="Open documents"
        className="flex shrink-0 overflow-x-auto border-b border-border bg-bg-2"
      >
        {tabs.map((tab) => (
          <div
            key={tab.key}
            className={cn(
              "flex shrink-0 items-center border-r border-border",
              tab.key === activeKey && "bg-bg-0",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab.key === activeKey}
              title={tab.path}
              className="px-3 py-2 font-ui text-[12px] text-text-1"
              onClick={() => selectTab(tab.key)}
            >
              {basename(tab.path)}
              {isDocumentDirty(tab) || tab.recovery ? " •" : ""}
            </button>
            <button
              type="button"
              aria-label={`Close ${basename(tab.path)}`}
              disabled={tab.saving}
              className="p-2 text-text-3"
              onClick={() => askClose(tab.key)}
            >
              <X className="size-3" aria-hidden />
            </button>
          </div>
        ))}
      </div>
      {buffers.recoveryError ? (
        <p role="alert" className="p-2 text-[12px] text-warn">
          {buffers.recoveryError}
        </p>
      ) : null}
      {pendingTab ? (
        <div
          role="alertdialog"
          aria-label="Unsaved changes"
          className="flex flex-wrap items-center gap-2 border-b border-border p-3 text-[12px] text-text-1"
        >
          <span>Save changes to {basename(pendingTab.path)} before closing?</span>
          <Button
            size="sm"
            disabled={
              pendingTab.saving ||
              !!pendingTab.recovery ||
              pendingTab.external !== undefined ||
              props.readOnly
            }
            onClick={() => {
              void saveDocument(pendingTab.key).then((saved) => {
                if (saved) finishClose(pendingTab.key);
              });
            }}
          >
            Save and close
          </Button>
          <Button size="sm" variant="secondary" onClick={() => finishClose(pendingTab.key, true)}>
            Discard changes
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setPendingClose(null)}>
            Cancel
          </Button>
        </div>
      ) : null}
      {document?.recovery ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 border-b border-border p-3 text-[12px] text-text-1"
        >
          <span>An unsaved draft from the previous app session is available.</span>
          <Button size="sm" onClick={() => restoreDraft(document.key)}>
            Restore draft
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => resolveDocument(document.key, "disk")}
          >
            Discard draft
          </Button>
        </div>
      ) : null}
      {document?.external !== undefined ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 border-b border-border p-3 text-[12px] text-warn"
        >
          <span>
            {document.external === null
              ? "The file was deleted on disk. Copy your edits before closing."
              : "The disk file changed while you were editing."}
          </span>
          {document.external ? (
            <>
              <Button size="sm" variant="secondary" onClick={() => setCompareOpen((open) => !open)}>
                Compare changes
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  resolveDocument(document.key, "disk");
                  setCompareOpen(false);
                }}
              >
                Use disk version
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  resolveDocument(document.key, "keep-edits");
                  setCompareOpen(false);
                }}
              >
                Keep my edits
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {document?.error && document.status === "ready" ? (
        <p role="alert" className="p-2 text-[12px] text-warn">
          {document.error}
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1 bg-bg-0">
        {pickerOpen ? (
          <div className="absolute left-1/2 top-3 z-20 w-[560px] max-w-full -translate-x-1/2 rounded-popover border border-border-2 bg-bg-1 shadow-2xl">
            <div className="flex items-center gap-2 border-b border-border p-3">
              <Search className="size-3 text-text-3" aria-hidden />
              <input
                ref={inputRef}
                aria-label="Jump to file"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setPickerIndex(0);
                }}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-text-1 outline-none"
                placeholder="Search workspace files"
              />
            </div>
            <div className="max-h-[264px] overflow-y-auto">
              {candidates.length === 0 ? (
                <p className="p-4 text-[12px] text-text-3">No matching workspace files</p>
              ) : (
                candidates.map((row, index) => (
                  <button
                    key={row.id}
                    type="button"
                    onMouseEnter={() => setPickerIndex(index)}
                    onClick={() => choose(row)}
                    className={cn(
                      "flex w-full gap-2 px-3 py-2 text-left text-[12px] text-text-1",
                      index === pickerIndex && "bg-bg-3",
                    )}
                  >
                    <span>{row.name}</span>
                    <span className="truncate text-text-3">{row.id}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        ) : null}
        {openingError || document?.status === "error" ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-text-1">
            <AlertTriangle className="size-5 text-warn" aria-hidden />
            <p>Could not open {props.file.name}</p>
            <p role="alert">{openingError ?? document?.error}</p>
            {document ? (
              <Button
                size="sm"
                onClick={() => {
                  void loadDocument(document.key);
                }}
              >
                Retry
              </Button>
            ) : null}
          </div>
        ) : !document || document.status === "loading" ? (
          <div
            role="status"
            className="flex h-full items-center justify-center gap-2 text-[12px] text-text-3"
          >
            <LoaderCircle className="size-4 animate-spin" aria-hidden />
            Loading file
          </div>
        ) : compareOpen && document.external ? (
          <div className="grid h-full grid-cols-2 divide-x divide-border">
            <div className="flex min-h-0 flex-col">
              <p className="p-2 text-[12px] text-text-2">Your edits</p>
              <pre className="overflow-auto p-3 text-[12px] text-text-1">{document.text}</pre>
            </div>
            <div className="flex min-h-0 flex-col">
              <p className="p-2 text-[12px] text-text-2">Current disk version</p>
              <pre className="overflow-auto p-3 text-[12px] text-text-1">
                {document.external.content}
              </pre>
            </div>
          </div>
        ) : (
          <div className="flex h-full min-h-0">
            <div className="min-w-0 flex-1">
              <MonacoWorkbench
                document={document}
                location={
                  localLocation ?? (document.key === requestKey ? props.location : undefined)
                }
                locationNonce={localLocation ? localNonce : props.locationNonce}
                onPosition={onPosition}
                readOnly={props.readOnly}
                onOpenFilePicker={openPicker}
              />
            </div>
            {outlineOpen && outline.length > 0 ? (
              <OutlineRail
                symbols={shownSymbols}
                total={outline.length}
                query={outlineQuery}
                onQuery={setOutlineQuery}
                activeLine={position.line}
                onPick={(line) => {
                  setLocalLocation({ line, column: 1 });
                  setLocalNonce((value) => value + 1);
                }}
              />
            ) : null}
          </div>
        )}
      </div>
      <footer className="flex h-[27px] shrink-0 items-center gap-3 border-t border-border bg-bg-2 px-3 font-mono text-[10.5px] text-text-3">
        <span>{document?.language ?? "—"}</span>
        {server && (trustIssue || languageStatus) && (
          <span
            role="status"
            className={cn(
              "truncate",
              (trustIssue || languageStatus?.state === "error") && "text-warn",
            )}
            title={`${server} · ${statusText}`}
          >
            {server} · {statusText}
          </span>
        )}
        <span>
          Ln {position.line}, Col {position.column}
        </span>
        <span className="ml-auto">
          {props.readOnly ? "Read-only preview" : dirty ? "Unsaved edits retained in this workbench" : "Ctrl/Cmd+S to save"}
        </span>
      </footer>
    </PopupFrame>
  );
}

function OutlineRail({
  symbols,
  total,
  query,
  onQuery,
  activeLine,
  onPick,
}: {
  symbols: readonly OutlineSymbol[];
  total: number;
  query: string;
  onQuery: (next: string) => void;
  activeLine: number | null;
  onPick: (line: number) => void;
}) {
  return (
    <nav
      aria-label="Outline"
      className="flex h-full w-[212px] shrink-0 flex-col border-l border-border bg-bg-1"
    >
      <div className="shrink-0 border-b border-border p-[6px_8px]">
        <input
          value={query}
          onChange={(event) => {
            onQuery(event.target.value);
          }}
          aria-label="Filter the outline"
          placeholder={`Filter ${String(total)} symbol${total === 1 ? "" : "s"}`}
          className="w-full rounded-chip border border-border bg-bg-2 p-[4px_7px] font-ui text-[11px] text-text-1 outline-none placeholder:text-text-3 focus:border-accent"
        />
      </div>
      <div className="zoc-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-[4px]">
        {symbols.length === 0 ? (
          <p className="p-[6px_6px] font-ui text-[10.5px] leading-[1.5] text-text-3">
            Nothing matches that.
          </p>
        ) : (
          symbols.map((symbol) => (
            <button
              key={`${symbol.name}:${String(symbol.line)}`}
              type="button"
              aria-current={symbol.line === activeLine ? "location" : undefined}
              onClick={() => {
                onPick(symbol.line);
              }}
              className={cn(
                "flex w-full flex-row items-baseline gap-[6px] rounded-[5px] p-[3px_6px] text-left transition-colors duration-fast",
                symbol.line === activeLine ? "bg-bg-3" : "hover:bg-bg-2",
              )}
            >
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-1">
                {symbol.name}
              </span>
              <span className="shrink-0 font-ui text-[9.5px] uppercase tracking-[0.05em] text-text-3">
                {symbol.kind}
              </span>
              <span className="w-[26px] shrink-0 text-right font-mono text-[9.5px] text-text-3">
                {symbol.line}
              </span>
            </button>
          ))
        )}
      </div>
    </nav>
  );
}
