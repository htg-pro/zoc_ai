import { create } from "zustand";
import { workspaceReadDocument, workspaceSaveDocument } from "@/lib/tauri-bridge";
import { toMonacoModelUri } from "../lsp/monaco-services";

export type DocumentSnapshot = { path: string; content: string; hash: string };
export type DocumentLocation = {
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
};
type Draft = {
  path: string;
  text: string;
  baselineText: string;
  baselineHash: string;
  updatedAt: number;
};
export type DocumentBuffer = {
  key: string;
  workspaceRoot: string;
  path: string;
  uri: string;
  language: string;
  text: string;
  baselineText: string;
  baselineHash: string | null;
  status: "loading" | "ready" | "error";
  saving: boolean;
  error: string | null;
  external: DocumentSnapshot | null | undefined;
  recovery: Draft | null;
  version: number;
};
type BufferState = {
  documents: Record<string, DocumentBuffer>;
  tabs: string[];
  active: Record<string, string>;
  recoveryError: string | null;
};
export const useDocumentBuffers = create<BufferState>(() => ({
  documents: {},
  tabs: [],
  active: {},
  recoveryError: null,
}));
const loads = new Map<string, Promise<void>>();
const saves = new Map<string, Promise<boolean>>();
const generations = new Map<string, number>();
const STORAGE_PREFIX = "zoc:editor-drafts:v1:";
const unreadableDraftRoots = new Set<string>();

export function languageForPath(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return (
    (
      {
        ts: "typescript",
        tsx: "typescriptreact",
        js: "javascript",
        jsx: "javascriptreact",
        mjs: "javascript",
        cjs: "javascript",
        py: "python",
        rs: "rust",
        go: "go",
        json: "json",
        md: "markdown",
        css: "css",
        html: "html",
        toml: "toml",
        yml: "yaml",
        yaml: "yaml",
        sh: "shell",
        sql: "sql",
      } as Record<string, string>
    )[extension] ?? "plaintext"
  );
}

/** Lexical confinement is checked before IPC; native I/O also confines canonical paths. */
export function documentIdentity(
  workspaceRoot: string,
  path: string,
): { key: string; path: string; uri: string } {
  const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const input = path.replaceAll("\\", "/");
  const absolute = input.startsWith("/") || /^[a-z]:\//i.test(input);
  const candidate = absolute ? input : `${root}/${input}`;
  const segments: string[] = [];
  for (const segment of candidate.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment !== "." && segment !== "") segments.push(segment);
  }
  const prefix = candidate.startsWith("//") ? "//" : candidate.startsWith("/") ? "/" : "";
  const normalized = `${prefix}${segments.join("/")}`;
  if (!root || !normalized.startsWith(`${root}/`) || normalized.includes("\0")) {
    throw new Error("The file must be inside the selected workspace.");
  }
  const uri = toMonacoModelUri(normalized);
  return { key: `${root}\0${uri}`, path: normalized, uri };
}

export function isDocumentDirty(document: DocumentBuffer): boolean {
  return document.text !== document.baselineText;
}
function change(key: string, update: (document: DocumentBuffer) => DocumentBuffer): void {
  useDocumentBuffers.setState((state) => {
    const current = state.documents[key];
    return current ? { documents: { ...state.documents, [key]: update(current) } } : state;
  });
}
function message(cause: unknown): string {
  if (
    typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    typeof cause.message === "string"
  )
    return cause.message;
  return cause instanceof Error ? cause.message : String(cause);
}
function readDrafts(workspaceRoot: string): Draft[] {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + workspaceRoot);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("Invalid draft storage");
    return parsed.filter((draft): draft is Draft => {
      if (typeof draft !== "object" || draft === null) return false;
      const value = draft as Partial<Draft>;
      return (
        typeof value.path === "string" &&
        typeof value.text === "string" &&
        typeof value.baselineText === "string" &&
        typeof value.baselineHash === "string" &&
        typeof value.updatedAt === "number"
      );
    });
  } catch {
    unreadableDraftRoots.add(workspaceRoot);
    useDocumentBuffers.setState({
      recoveryError:
        "Editor crash recovery could not be read. Save your edits before closing the app.",
    });
    return [];
  }
}
export function workspaceDraftPaths(workspaceRoot: string): string[] {
  return readDrafts(workspaceRoot).map((draft) => draft.path);
}
function persistWorkspace(workspaceRoot: string): void {
  try {
    const state = useDocumentBuffers.getState();
    const drafts = new Map(readDrafts(workspaceRoot).map((draft) => [draft.path, draft]));
    if (unreadableDraftRoots.has(workspaceRoot)) return;
    for (const document of Object.values(state.documents)) {
      if (document.workspaceRoot !== workspaceRoot) continue;
      if (document.recovery) drafts.set(document.path, document.recovery);
      else if (isDocumentDirty(document) && document.baselineHash !== null) {
        drafts.set(document.path, {
          path: document.path,
          text: document.text,
          baselineText: document.baselineText,
          baselineHash: document.baselineHash,
          updatedAt: Date.now(),
        });
      } else if (document.status === "ready") drafts.delete(document.path);
    }
    localStorage.setItem(STORAGE_PREFIX + workspaceRoot, JSON.stringify([...drafts.values()]));
  } catch {
    useDocumentBuffers.setState({
      recoveryError:
        "Editor crash recovery could not be saved. Save your edits before closing the app.",
    });
  }
}

export async function openDocument(
  workspaceRoot: string,
  path: string,
  activate = true,
): Promise<string> {
  const identity = documentIdentity(workspaceRoot, path);
  const state = useDocumentBuffers.getState();
  if (activate)
    useDocumentBuffers.setState({ active: { ...state.active, [workspaceRoot]: identity.key } });
  if (!state.documents[identity.key]) {
    useDocumentBuffers.setState((current) => ({
      tabs: [...current.tabs, identity.key],
      documents: {
        ...current.documents,
        [identity.key]: {
          ...identity,
          workspaceRoot,
          language: languageForPath(identity.path),
          text: "",
          baselineText: "",
          baselineHash: null,
          status: "loading",
          saving: false,
          error: null,
          external: undefined,
          recovery: null,
          version: 0,
        },
      },
    }));
    await loadDocument(identity.key);
  } else await loads.get(identity.key);
  return identity.key;
}

export function activateDocument(key: string): void {
  const document = useDocumentBuffers.getState().documents[key];
  if (document)
    useDocumentBuffers.setState((state) => ({
      active: { ...state.active, [document.workspaceRoot]: key },
    }));
}

export function loadDocument(key: string): Promise<void> {
  const pending = loads.get(key);
  if (pending) return pending;
  const document = useDocumentBuffers.getState().documents[key];
  if (!document || isDocumentDirty(document) || document.saving) return Promise.resolve();
  const generation = (generations.get(key) ?? 0) + 1;
  generations.set(key, generation);
  change(key, (current) => ({ ...current, status: "loading", error: null }));
  const promise = (async () => {
    try {
      const disk = await workspaceReadDocument(document.path, document.workspaceRoot);
      if (generations.get(key) !== generation) return;
      const draft =
        readDrafts(document.workspaceRoot).find((candidate) => candidate.path === document.path) ??
        null;
      change(key, (current) => ({
        ...current,
        text: disk.content,
        baselineText: disk.content,
        baselineHash: disk.hash,
        status: "ready",
        recovery: draft,
        external: undefined,
        error: null,
        version: current.version + 1,
      }));
    } catch (cause) {
      if (generations.get(key) === generation)
        change(key, (current) => ({ ...current, status: "error", error: message(cause) }));
    }
  })().finally(() => {
    if (loads.get(key) === promise) loads.delete(key);
  });
  loads.set(key, promise);
  return promise;
}

export function editDocument(key: string, text: string): void {
  change(key, (document) =>
    document.status !== "ready" || document.recovery || document.text === text
      ? document
      : { ...document, text, error: null, version: document.version + 1 },
  );
  const document = useDocumentBuffers.getState().documents[key];
  if (document) persistWorkspace(document.workspaceRoot);
}

/** Save a snapshot, retaining edits made while native I/O is in flight. */
export function saveDocument(key: string): Promise<boolean> {
  const pending = saves.get(key);
  if (pending) return pending;
  const document = useDocumentBuffers.getState().documents[key];
  if (
    !document ||
    document.status !== "ready" ||
    document.baselineHash === null ||
    document.external !== undefined ||
    document.recovery
  )
    return Promise.resolve(false);
  if (!isDocumentDirty(document)) return Promise.resolve(true);
  change(key, (current) => ({ ...current, saving: true, error: null }));
  const promise = (async () => {
    try {
      const result = await workspaceSaveDocument(
        document.path,
        document.text,
        document.baselineHash!,
        document.workspaceRoot,
      );
      if (result.status === "conflict") {
        change(key, (current) => ({
          ...current,
          external: result.document,
          error: "The file changed on disk. Compare your edits before saving.",
        }));
        return false;
      }
      change(key, (current) => ({
        ...current,
        baselineText: result.document.content,
        baselineHash: result.document.hash,
        error: null,
      }));
      return !isDocumentDirty(useDocumentBuffers.getState().documents[key]);
    } catch (cause) {
      change(key, (current) => ({ ...current, error: message(cause) }));
      return false;
    } finally {
      change(key, (current) => ({ ...current, saving: false }));
      persistWorkspace(document.workspaceRoot);
    }
  })().finally(() => saves.delete(key));
  saves.set(key, promise);
  return promise;
}

export async function checkExternalChange(key: string): Promise<void> {
  const before = useDocumentBuffers.getState().documents[key];
  if (!before || before.status !== "ready" || before.saving) return;
  const generation = generations.get(key);
  try {
    const disk = await workspaceReadDocument(before.path, before.workspaceRoot);
    if (generations.get(key) !== generation) return;
    change(key, (current) => {
      if (
        current.saving ||
        current.baselineHash !== before.baselineHash ||
        disk.hash === current.baselineHash
      )
        return current;
      if (isDocumentDirty(current) || current.recovery) return { ...current, external: disk };
      return {
        ...current,
        text: disk.content,
        baselineText: disk.content,
        baselineHash: disk.hash,
        external: undefined,
        version: current.version + 1,
      };
    });
    persistWorkspace(before.workspaceRoot);
  } catch (cause) {
    if (generations.get(key) !== generation) return;
    change(key, (current) => ({
      ...current,
      external:
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        cause.code === "document_missing"
          ? null
          : current.external,
      error: `Could not check the disk file: ${message(cause)}`,
    }));
  }
}

export function restoreDraft(key: string): void {
  change(key, (document) => {
    const draft = document.recovery;
    if (!draft) return document;
    const external =
      document.external !== undefined
        ? document.external
        : draft.baselineHash === document.baselineHash
          ? undefined
          : { path: document.path, content: document.baselineText, hash: document.baselineHash! };
    return {
      ...document,
      text: draft.text,
      baselineText: draft.baselineText,
      baselineHash: draft.baselineHash,
      recovery: null,
      external,
      version: document.version + 1,
    };
  });
  const document = useDocumentBuffers.getState().documents[key];
  if (document) persistWorkspace(document.workspaceRoot);
}

/** Explicit conflict resolution: accept disk, or retain edits against the displayed disk baseline. */
export function resolveDocument(key: string, resolution: "disk" | "keep-edits"): void {
  change(key, (document) => {
    const disk = document.external;
    if (disk === null)
      return {
        ...document,
        error: "The file was deleted. Copy your edits to a new file before closing this tab.",
      };
    if (disk)
      return {
        ...document,
        text: resolution === "disk" ? disk.content : document.text,
        baselineText: disk.content,
        baselineHash: disk.hash,
        external: undefined,
        recovery: null,
        error: null,
        version: document.version + 1,
      };
    return resolution === "disk"
      ? {
          ...document,
          recovery: null,
          text: document.baselineText,
          error: null,
          version: document.version + 1,
        }
      : document;
  });
  const document = useDocumentBuffers.getState().documents[key];
  if (document) persistWorkspace(document.workspaceRoot);
}

export function closeDocument(key: string, discard = false): boolean {
  const state = useDocumentBuffers.getState();
  const document = state.documents[key];
  if (
    !document ||
    document.saving ||
    (!discard && (isDocumentDirty(document) || document.recovery))
  )
    return false;
  if (discard) {
    change(key, (current) => ({ ...current, text: current.baselineText, recovery: null }));
    persistWorkspace(document.workspaceRoot);
  }
  generations.set(key, (generations.get(key) ?? 0) + 1);
  loads.delete(key);
  const documents = { ...useDocumentBuffers.getState().documents };
  delete documents[key];
  const tabs = state.tabs.filter((candidate) => candidate !== key);
  const active = { ...state.active };
  if (active[document.workspaceRoot] === key) {
    const next = tabs.findLast(
      (candidate) => documents[candidate]?.workspaceRoot === document.workspaceRoot,
    );
    if (next) active[document.workspaceRoot] = next;
    else delete active[document.workspaceRoot];
  }
  useDocumentBuffers.setState({ documents, tabs, active });
  return true;
}

export function __resetDocumentBuffersForTests(): void {
  for (const key of generations.keys()) generations.set(key, (generations.get(key) ?? 0) + 1);
  useDocumentBuffers.setState({ documents: {}, tabs: [], active: {}, recoveryError: null });
  loads.clear();
  saves.clear();
  unreadableDraftRoots.clear();
}
