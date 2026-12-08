// Feature: zoc-agent-chat-rebuild.
import type { Session } from "@zoc-studio/shared-types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  listSessions: vi.fn(),
  updateSession: vi.fn(),
  exportSession: vi.fn(),
  migrateLegacyDiary: vi.fn(),
}));
const runtimeState = vi.hoisted(() => vi.fn(() => "idle"));
vi.mock("@/lib/canonical-run-client", () => ({ runtimeSessionState: runtimeState }));
vi.mock("@/lib/workspace-services-client", () => ({
  getWorkspaceServicesClient: async () => client,
}));

import {
  archiveConversation,
  exportConversation,
  loadSessions,
  pinConversation,
  readSessions,
  refreshSessionRuntimeStates,
  renameConversation,
  resetSessions,
} from "../sessions-store";

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    title: id,
    status: "active",
    pinned: false,
    workspace_root: "/work",
    created_at: "2026-11-22T08:00:00",
    updated_at: "2026-11-22T09:00:00",
    messages: [],
    tool_calls: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSessions();
  runtimeState.mockReturnValue("idle");
  client.migrateLegacyDiary.mockResolvedValue({
    schemaVersion: 1,
    sessions: [],
    conflictingRuns: [],
    skippedRecords: 0,
  });
});

describe("durable sidebar sessions", () => {
  it("lists saved sessions during migration and refreshes with inert historical copies", async () => {
    let finish!: (value: unknown) => void;
    client.migrateLegacyDiary.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    client.listSessions
      .mockResolvedValueOnce([session("saved")])
      .mockResolvedValueOnce([session("saved"), session("migrated")]);
    const loading = loadSessions("/work");
    await vi.waitFor(() =>
      expect(readSessions().sessions?.map((row) => row.id)).toEqual(["saved"]),
    );
    expect(client.migrateLegacyDiary).toHaveBeenCalledWith("/work");
    finish({
      schemaVersion: 1,
      sessions: [{ sessionId: "migrated", outcome: "created" }],
      conflictingRuns: [],
      skippedRecords: 0,
    });
    await loading;
    expect(readSessions().sessions).toEqual([
      expect.objectContaining({ id: "saved", state: "idle", kind: "session" }),
      expect.objectContaining({ id: "migrated", state: "idle", kind: "session" }),
    ]);
    expect(client.listSessions).toHaveBeenCalledTimes(2);
  });

  it("retains canonical sessions when legacy migration fails or finds ambiguous records", async () => {
    client.listSessions.mockResolvedValue([session("saved")]);
    client.migrateLegacyDiary.mockRejectedValueOnce(new Error("Ambiguous legacy identity."));
    await loadSessions("/work");
    expect(readSessions().sessions?.[0]?.id).toBe("saved");
    expect(readSessions().error).toContain("Ambiguous legacy identity");
    client.migrateLegacyDiary.mockResolvedValueOnce({
      schemaVersion: 1,
      sessions: [],
      conflictingRuns: ["legacy"],
      skippedRecords: 0,
    });
    await loadSessions("/work");
    expect(readSessions().sessions?.[0]?.id).toBe("saved");
    expect(readSessions().error).toContain("original diary records were preserved");
  });

  it("does not refresh or publish a delayed migration after changing workspace", async () => {
    let finish!: (value: unknown) => void;
    client.migrateLegacyDiary.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    client.listSessions.mockResolvedValue([session("new", { workspace_root: "/new" })]);
    const previous = loadSessions("/work");
    await Promise.resolve();
    await loadSessions("/new");
    finish({
      schemaVersion: 1,
      sessions: [{ sessionId: "previous-workspace", outcome: "created" }],
      conflictingRuns: [],
      skippedRecords: 1,
    });
    await previous;
    expect(client.listSessions).toHaveBeenCalledTimes(2);
    expect(readSessions().sessions?.map((row) => row.id)).toEqual(["new"]);
    expect(readSessions().error).toBeNull();
  });

  it("does not overwrite a saved rename with a delayed migration refresh", async () => {
    let staleList!: (value: Session[]) => void;
    client.migrateLegacyDiary.mockResolvedValueOnce({
      schemaVersion: 1,
      sessions: [{ sessionId: "imported", outcome: "created" }],
      conflictingRuns: [],
      skippedRecords: 0,
    });
    client.listSessions
      .mockResolvedValueOnce([session("saved")])
      .mockReturnValueOnce(
        new Promise((resolve) => {
          staleList = resolve;
        }),
      )
      .mockResolvedValueOnce([session("saved", { title: "Renamed" }), session("imported")]);
    const loading = loadSessions("/work");
    await vi.waitFor(() => expect(client.listSessions).toHaveBeenCalledTimes(2));
    client.updateSession.mockResolvedValueOnce(session("saved", { title: "Renamed" }));
    await renameConversation("saved", "Renamed");
    staleList([session("saved"), session("imported")]);
    await loading;
    expect(readSessions().sessions?.map((row) => row.title)).toEqual(["Renamed", "imported"]);
  });

  it("lists sessions in the current workspace with pinned first and truthful run dots", async () => {
    client.listSessions.mockResolvedValue([
      session("recent"),
      session("pinned", { pinned: true }),
      session("other", { workspace_root: "/other" }),
      session("archive", { status: "closed" }),
    ]);
    await loadSessions("/work/");
    expect(readSessions().sessions?.map((row) => row.id)).toEqual(["pinned", "recent", "archive"]);
    expect(
      readSessions().sessions?.every((row) => row.kind === "session" && row.state === "idle"),
    ).toBe(true);
    expect(readSessions().sessions?.find((row) => row.id === "archive")?.archived).toBe(true);
    expect(readSessions().moreWorkspaces).toBe(1);
    runtimeState.mockReturnValue("running");
    refreshSessionRuntimeStates();
    expect(readSessions().sessions?.every((row) => row.state === "running")).toBe(true);
  });

  it("keeps known rows and exposes refresh failures without claiming an empty workspace", async () => {
    client.listSessions
      .mockResolvedValueOnce([session("saved")])
      .mockRejectedValueOnce(new Error("Storage is unavailable."));
    await loadSessions("/work");
    await loadSessions("/work");
    expect(readSessions().sessions?.[0]?.id).toBe("saved");
    expect(readSessions().error).toBe("Storage is unavailable.");
  });

  it("publishes rename/pin/archive only after durable success", async () => {
    client.listSessions.mockResolvedValue([session("s1")]);
    await loadSessions("/work");
    client.updateSession.mockRejectedValueOnce(new Error("disk full"));
    await expect(renameConversation("s1", "  Renamed  ")).rejects.toThrow("disk full");
    expect(readSessions().sessions?.[0]?.title).toBe("s1");
    client.updateSession.mockResolvedValueOnce(session("s1", { title: "Renamed" }));
    await renameConversation("s1", "  Renamed  ");
    expect(client.updateSession).toHaveBeenLastCalledWith("s1", { title: "Renamed" });
    client.updateSession.mockResolvedValueOnce(session("s1", { title: "Renamed", pinned: true }));
    await pinConversation("s1", true);
    expect(readSessions().sessions?.[0]?.pinned).toBe(true);
    client.updateSession.mockResolvedValueOnce(session("s1", { pinned: true, status: "closed" }));
    await archiveConversation("s1", true);
    expect(readSessions().sessions?.[0]?.archived).toBe(true);
  });

  it("does not publish an old action response after the workspace changes", async () => {
    client.listSessions
      .mockResolvedValueOnce([session("s1")])
      .mockResolvedValueOnce([session("s2", { workspace_root: "/new" })]);
    await loadSessions("/work");
    let resolve!: (record: Session) => void;
    client.updateSession.mockReturnValue(
      new Promise<Session>((done) => {
        resolve = done;
      }),
    );
    const pending = pinConversation("s1", true);
    await Promise.resolve();
    await loadSessions("/new");
    resolve(session("s1", { pinned: true }));
    await pending;
    expect(readSessions().sessions?.map((row) => row.id)).toEqual(["s2"]);
  });

  it("exports the service snapshot without dropping opaque receipts or drafts", async () => {
    client.listSessions.mockResolvedValue([session("s1", { title: "My session" })]);
    await loadSessions("/work");
    const snapshot = {
      exportVersion: 1,
      session: session("s1"),
      transcript: { draft: { text: "next" }, runJournal: [{ receipt: "saved" }] },
    };
    client.exportSession.mockResolvedValue(snapshot);
    const exported = await exportConversation("s1");
    expect(exported.filename).toBe("My-session.json");
    expect(JSON.parse(exported.text)).toEqual(snapshot);
  });
});
