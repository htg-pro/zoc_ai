import { create } from "zustand";

export interface KnowledgeSelection {
  sessionId: string | null;
  sourceIds: readonly string[];
  query: string;
}
const empty: KnowledgeSelection = { sessionId: null, sourceIds: [], query: "" };
export const useKnowledgeSelection = create<KnowledgeSelection>(() => empty);
export function readKnowledgeSelection(sessionId: string): KnowledgeSelection {
  const state = useKnowledgeSelection.getState();
  return state.sessionId === sessionId ? state : empty;
}
export function selectKnowledgeSource(
  sessionId: string,
  sourceId: string,
  selected: boolean,
  query = "",
): void {
  const current = readKnowledgeSelection(sessionId);
  const ids = current.sourceIds.filter((id) => id !== sourceId);
  useKnowledgeSelection.setState({
    sessionId,
    sourceIds: selected ? [...ids, sourceId] : ids,
    query,
  });
}
export function clearKnowledgeSelection(): void {
  useKnowledgeSelection.setState(empty, true);
}
