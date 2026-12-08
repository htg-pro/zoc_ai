/**
 * The workspace file tree, once, for the three surfaces that need it.
 *
 * `AppShell` used to hold the tree in `useState` and flatten it with every folder forced
 * `expanded: true` — which is why the right panel's chevrons did nothing: there was no collapsed state
 * for them to write to. Two more consumers arrived with the composer (an `@`-mention needs the file
 * list) and the Search view, and three copies of one `fs_list_dir` walk is three chances to disagree
 * about what is on disk.
 *
 * So: one store, one read per workspace root, and the panel's flat row list is a derivation of it
 * rather than a second projection.
 *
 * `fs_list_dir` returns the tree already walked to `DEPTH` levels, so expanding a folder is pure
 * client state — no second call, no loading row. A folder deeper than that has no children in the
 * snapshot and reads as a leaf, which is the same limit the panel had before.
 */

import { create } from "zustand";

import { sortNodes } from "@/features/files/file-tree-rows";
import { fsListDir, type FileNode } from "@/lib/tauri-bridge";
import type { TreeRow } from "@/shell/RightPanel";

/** How deep the one walk goes. The panel's previous call used the same 8. */
const DEPTH = 8;

interface TreeState {
  root: string | null;
  nodes: readonly FileNode[];
  loading: boolean;
  error: string | null;
  /** Folder paths the user has opened. Absent is closed — a fresh tree shows its top level. */
  expanded: Readonly<Record<string, boolean>>;
}

const EMPTY_TREE: TreeState = { root: null, nodes: [], expanded: {}, loading: false, error: null };
const useTreeStore = create<TreeState>(() => EMPTY_TREE);

export function useTree(): TreeState {
  return useTreeStore();
}

export function readTree(): TreeState {
  return useTreeStore.getState();
}

/** A workspace change drops the previous tree before requesting the next one. */
export async function loadTree(root: string | null): Promise<void> {
  resetTree();
  if (!root?.trim()) return;
  useTreeStore.setState({ root });
  await refreshTree();
}

let treeGeneration = 0;

/** Refresh an open folder while retaining its rows and expansion state. */
export async function refreshTree(): Promise<void> {
  const { root } = readTree();
  if (root === null) return;
  const generation = ++treeGeneration;
  useTreeStore.setState({ loading: true, error: null });
  try {
    const nodes = await fsListDir(root, DEPTH);
    if (generation !== treeGeneration) return;
    useTreeStore.setState({ nodes, loading: false });
  } catch {
    if (generation !== treeGeneration) return;
    useTreeStore.setState({ loading: false, error: "Could not list the workspace files." });
  }
}

/** A folder row was clicked. */
export function toggleFolder(path: string): void {
  const { expanded } = readTree();
  useTreeStore.setState({ expanded: { ...expanded, [path]: !expanded[path] } });
}

/** Open every folder on the way to `path`, so a revealed file is visible. */
export function revealPath(path: string): void {
  const { expanded, nodes } = readTree();
  const next = { ...expanded };
  for (const dir of ancestorDirs(nodes, path)) next[dir] = true;
  useTreeStore.setState({ expanded: next });
}

function ancestorDirs(nodes: readonly FileNode[], target: string): string[] {
  const out: string[] = [];
  const walk = (list: readonly FileNode[], trail: string[]): boolean => {
    for (const node of list) {
      if (node.path === target) {
        out.push(...trail);
        return true;
      }
      if (node.kind === "dir" && walk(node.children ?? [], [...trail, node.path])) return true;
    }
    return false;
  };
  walk(nodes, []);
  return out;
}

/**
 * The right panel's rows: one per *visible* line, honouring `expanded`.
 *
 * Directories before files, each group by name — `sortNodes` is the explorer's own ordering rule and
 * the reason it lives in `features/files` rather than here.
 */
export function panelRows(state: TreeState = readTree()): TreeRow[] {
  const walk = (nodes: readonly FileNode[], depth: number): TreeRow[] =>
    sortNodes([...nodes]).flatMap((node) => {
      if (node.kind !== "dir") {
        return [{ id: node.path, name: node.name, depth, kind: "file" as const }];
      }
      const open = state.expanded[node.path] === true;
      const row: TreeRow = {
        id: node.path,
        name: node.name,
        depth,
        kind: "folder",
        expanded: open,
      };
      return open ? [row, ...walk(node.children ?? [], depth + 1)] : [row];
    });
  return walk(state.nodes, 0);
}

/** Every file in the snapshot, expanded or not — the mention index's file candidates. */
export function filePaths(state: TreeState = readTree()): string[] {
  const out: string[] = [];
  const walk = (nodes: readonly FileNode[]): void => {
    for (const node of nodes) {
      if (node.kind === "dir") walk(node.children ?? []);
      else out.push(node.path);
    }
  };
  walk(state.nodes);
  return out;
}

/** Test seam. */
export function resetTree(): void {
  treeGeneration += 1;
  useTreeStore.setState(EMPTY_TREE, true);
}
