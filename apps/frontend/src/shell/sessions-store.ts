/** Durable session rows. Run diaries remain available through Activity. */
import type { Session, UpdateSessionRequest } from "@zoc-studio/shared-types";
import { create } from "zustand";

import { runtimeSessionState } from "@/lib/canonical-run-client";
import { relativeAge } from "@/lib/format-elapsed";
import { basename } from "@/lib/paths";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import type { SidebarSession } from "@/shell/Sidebar";

interface SessionsState {
  sessions: readonly SidebarSession[] | null;
  group: string | null;
  moreWorkspaces: number;
  root: string | null;
  error: string | null;
}

const EMPTY: SessionsState = {
  sessions: null,
  group: null,
  moreWorkspaces: 0,
  root: null,
  error: null,
};
const useSessionsStore = create<SessionsState>(() => EMPTY);
let loadGeneration = 0;
let sessionMetadataRevision = 0;

export function useSessions(): SessionsState {
  return useSessionsStore((state) => state);
}
export function readSessions(): SessionsState {
  return useSessionsStore.getState();
}

function normaliseRoot(path: string): string {
  return path.replace(/\\/gu, "/").replace(/\/+$/u, "") || "/";
}
function label(root: string | null): string | null {
  return root === null ? null : basename(root) || root;
}
function timestamp(value: string): number {
  // Historical gateway timestamps are UTC without an offset; browsers otherwise parse them locally.
  const parsed = Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ? value : `${value}Z`);
  return Number.isFinite(parsed) ? parsed : 0;
}
function rowFor(session: Session, now: number): SidebarSession {
  return {
    id: session.id,
    kind: "session",
    title: session.title,
    state: runtimeSessionState(session.id),
    pinned: session.pinned,
    archived: session.status === "closed",
    updatedAt: timestamp(session.updated_at),
    meta: `${label(session.workspace_root) ?? "this machine"} · ${relativeAge(new Date(timestamp(session.updated_at)).toISOString(), now)}`,
  };
}

/** A metadata 'active' status is not evidence of a running agent. */
export async function loadSessions(workspaceRoot: string | null, now = Date.now()): Promise<void> {
  const generation = ++loadGeneration;
  const previous = readSessions();
  useSessionsStore.setState({
    root: workspaceRoot,
    group: label(workspaceRoot),
    error: null,
    ...(previous.root !== workspaceRoot ? { sessions: null, moreWorkspaces: 0 } : {}),
  });
  try {
    const client = await getWorkspaceServicesClient();
    if (generation !== loadGeneration) return;

    let listError: string | null = null;
    let migrationError: string | null = null;

    const publishError = () => {
      if (generation !== loadGeneration) return;
      useSessionsStore.setState({
        error: [listError, migrationError].filter(Boolean).join(" ") || null,
      });
    };
    const loadList = async () => {
      try {
        let records: Session[];
        let revision: number;
        do {
          revision = sessionMetadataRevision;
          records = await client.listSessions();
          if (generation !== loadGeneration) return;
        } while (revision !== sessionMetadataRevision);
        const open = workspaceRoot === null ? null : normaliseRoot(workspaceRoot);
        const otherRoots = new Set<string>();
        const visible = records.filter((session) => {
          const root = normaliseRoot(session.workspace_root);
          if (root !== open) otherRoots.add(root);
          return open === null || root === open;
        });
        visible.sort(
          (left, right) =>
            Number(right.pinned) - Number(left.pinned) ||
            timestamp(right.updated_at) - timestamp(left.updated_at),
        );
        listError = null;
        useSessionsStore.setState({
          sessions: visible.map((session) => rowFor(session, now)),
          moreWorkspaces: open === null ? 0 : otherRoots.size,
        });
      } catch (cause) {
        listError =
          cause instanceof Error ? cause.message : "Session service has not answered yet.";
      }
      publishError();
    };
    const existing = loadList();
    if (workspaceRoot === null || !client.migrateLegacyDiary) return existing;

    let refresh = true;
    try {
      const migration = await client.migrateLegacyDiary(workspaceRoot);
      refresh = migration.sessions.length > 0;
      if (
        migration.conflictingRuns.length > 0 ||
        migration.skippedRecords > 0 ||
        migration.sessions.some(
          (session) =>
            session.outcome === "source-changed" || session.outcome === "identity-conflict",
        )
      )
        migrationError =
          "Some legacy history could not be imported safely. Its original diary records were preserved.";
    } catch (cause) {
      migrationError = `Legacy history could not be imported. ${cause instanceof Error ? cause.message : "Retry after checking the diary."}`;
    }
    publishError();
    await existing;
    // A failed migration may have created some sessions before receipt publication failed.
    if (generation === loadGeneration && refresh) await loadList();
  } catch (error) {
    if (generation !== loadGeneration) return;
    useSessionsStore.setState({
      error: error instanceof Error ? error.message : "Session service has not answered yet.",
    });
  }
}

/** Runtime events can refresh dots without polling storage or inventing state from metadata. */
export function refreshSessionRuntimeStates(): void {
  useSessionsStore.setState((state) => ({
    sessions:
      state.sessions?.map((row) =>
        row.kind === "session" ? { ...row, state: runtimeSessionState(row.id) } : row,
      ) ?? null,
  }));
}

async function updateConversation(id: string, patch: UpdateSessionRequest): Promise<void> {
  const generation = loadGeneration;
  const row = readSessions().sessions?.find((entry) => entry.id === id);
  if (row?.kind !== "session")
    throw new Error("This session is no longer in the current workspace.");
  const client = await getWorkspaceServicesClient();
  if (generation !== loadGeneration)
    throw new Error("The workspace changed before the action could start.");
  const updated = await client.updateSession(id, patch);
  sessionMetadataRevision += 1;
  if (generation !== loadGeneration) return;
  useSessionsStore.setState((state) => ({
    sessions:
      state.sessions
        ?.map((entry) => (entry.id === id ? rowFor(updated, Date.now()) : entry))
        .sort(
          (left, right) =>
            Number(right.pinned ?? false) - Number(left.pinned ?? false) ||
            (right.updatedAt ?? 0) - (left.updatedAt ?? 0),
        ) ?? null,
  }));
}

export function renameConversation(id: string, title: string): Promise<void> {
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed.length > 200)
    return Promise.reject(new Error("Use a title between 1 and 200 characters."));
  return updateConversation(id, { title: trimmed });
}
export function pinConversation(id: string, pinned: boolean): Promise<void> {
  return updateConversation(id, { pinned });
}
export function archiveConversation(id: string, archived: boolean): Promise<void> {
  return updateConversation(id, { status: archived ? "closed" : "idle" });
}
export async function exportConversation(id: string): Promise<{ filename: string; text: string }> {
  const generation = loadGeneration;
  const row = readSessions().sessions?.find((entry) => entry.id === id);
  if (row?.kind !== "session")
    throw new Error("This session is no longer in the current workspace.");
  const client = await getWorkspaceServicesClient();
  if (generation !== loadGeneration)
    throw new Error("The workspace changed before the export could start.");
  const exported = await client.exportSession(id);
  return {
    filename: `${row.title.replace(/[^a-z\d._-]+/giu, "-").slice(0, 80) || "session"}.json`,
    text: JSON.stringify(exported, null, 2),
  };
}
export function resetSessions(): void {
  loadGeneration += 1;
  useSessionsStore.setState(EMPTY, true);
}
