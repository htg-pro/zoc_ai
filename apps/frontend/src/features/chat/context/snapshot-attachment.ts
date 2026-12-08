/** Feature: zoc-agent-chat-rebuild, R12.1, R12.3, R15.6. */
/** Captured and reviewed in the workspace, then kept with the unsent draft. */
export interface WorkspaceContextSnapshot {
  kind: "diagnostics" | "terminal";
  path: string;
  workspaceRoot: string;
  destinationModel: string;
  excerpt: string;
  truncated: boolean;
}

export const SNAPSHOT_CHARACTERS = 4096;
export const SNAPSHOT_LIMIT = 4;

export function isWorkspaceContextSnapshot(value: unknown): value is WorkspaceContextSnapshot {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Partial<WorkspaceContextSnapshot>;
  return (
    (entry.kind === "terminal" || entry.kind === "diagnostics") &&
    typeof entry.path === "string" &&
    entry.path.length > 0 &&
    typeof entry.workspaceRoot === "string" &&
    entry.workspaceRoot.length > 0 &&
    typeof entry.destinationModel === "string" &&
    entry.destinationModel.length > 0 &&
    typeof entry.excerpt === "string" &&
    entry.excerpt.length <= SNAPSHOT_CHARACTERS &&
    !!entry.excerpt.trim() &&
    typeof entry.truncated === "boolean"
  );
}
