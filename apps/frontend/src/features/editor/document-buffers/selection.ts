import { create } from "zustand";
import type { DocumentLocation } from "./store";

export type EditorSelection = {
  path: string;
  workspaceRoot: string;
  text: string;
  range: DocumentLocation & { column: number; endLine: number; endColumn: number };
  /** Full saved document SHA256. Dirty text must be supplied explicitly as unsaved context. */
  hash: string;
  dirty: boolean;
};
const useSelectionStore = create<{ selection: EditorSelection | null }>(() => ({
  selection: null,
}));
export function setEditorSelection(selection: EditorSelection | null): void {
  useSelectionStore.setState({ selection });
}
export function readEditorSelection(): EditorSelection | null {
  return useSelectionStore.getState().selection;
}
export function useEditorSelection(): EditorSelection | null {
  return useSelectionStore((state) => state.selection);
}
