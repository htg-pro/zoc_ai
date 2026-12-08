import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { KnowledgeDocument, KnowledgeSnapshot } from "@zoc-studio/shared-types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  list: vi.fn(),
  capabilities: vi.fn(),
  query: vi.fn(),
  createNote: vi.fn(),
  importSource: vi.fn(),
  document: vi.fn(),
  updateSource: vi.fn(),
  deleteSource: vi.fn(),
  reindexSource: vi.fn(),
  createCollection: vi.fn(),
  updateCollection: vi.fn(),
  deleteCollection: vi.fn(),
}));
const connect = vi.hoisted(() => vi.fn());
const workspace = vi.hoisted(() => ({ createSession: vi.fn() }));
vi.mock("@/lib/knowledge-client", () => ({ getKnowledgeClient: connect }));
vi.mock("@/lib/workspace-services-client", () => ({
  getWorkspaceServicesClient: async () => workspace,
}));
vi.mock("@/shell/sessions-store", () => ({ loadSessions: vi.fn() }));
import { KnowledgePanel } from "../KnowledgePanel";
import { patchWorkingPage, readWorkingPage, resetWorkingPage } from "@/screens/working-page-store";
import { clearKnowledgeSelection, readKnowledgeSelection } from "../selection";

const source: KnowledgeSnapshot["sources"][number] = {
  id: "src1",
  title: "Retry guide",
  kind: "markdown",
  origin: "pasted",
  contentHash: "a".repeat(64),
  revision: 1,
  status: "indexed",
  collectionId: null,
  approvedForMemory: false,
  updatedAt: "2026-11-22T00:00:00Z",
  characters: 30,
};
const snapshot: KnowledgeSnapshot = {
  workspaceRoot: "/work",
  schemaVersion: 1,
  revision: 1,
  sources: [source],
  collections: [],
  searchMode: "lexical",
  embeddingsAvailable: false,
  embeddingsState: "disabled",
  embeddingsReason: "Local keyword search is available.",
  pdfAvailable: false,
  pdfReason: "PDF extraction is unavailable.",
};
const doc: KnowledgeDocument = { source, text: "Bounded retries preserve state." };

beforeEach(() => {
  vi.clearAllMocks();
  clearKnowledgeSelection();
  resetWorkingPage();
  patchWorkingPage({ workspaceRoot: "/work" });
  connect.mockResolvedValue(client);
  client.list.mockResolvedValue(snapshot);
  client.capabilities.mockResolvedValue({
    status: "ready",
    verifiedBy: "knowledge/v1",
    supportedActions: [
      "knowledge.search",
      "knowledge.index",
      "knowledge.import",
      "knowledge.edit",
      "knowledge.delete",
      "knowledge.collection",
      "knowledge.note",
      "knowledge.memory",
    ],
  });
  client.document.mockResolvedValue(doc);
  client.updateSource.mockResolvedValue({ ...snapshot, revision: 2 });
  client.createNote.mockResolvedValue({ ...snapshot, revision: 2 });
});

describe("workspace knowledge", () => {
  it("creates a durable knowledge session before a provider or chat run exists", async () => {
    workspace.createSession.mockResolvedValue({ id: "knowledge-session", workspace_root: "/work" });
    render(<KnowledgePanel sessionId={null} workspaceRoot="/work" />);
    fireEvent.click(screen.getByRole("button", { name: "Create knowledge session" }));
    await waitFor(() => expect(readWorkingPage().startedSessionId).toBe("knowledge-session"));
    expect(readWorkingPage().startedSessionWorkspaceRoot).toBe("/work");
    expect(readWorkingPage().model).toBeNull();
    expect(workspace.createSession).toHaveBeenCalledWith({
      title: "Workspace knowledge",
      workspace_root: "/work",
    });
  });
  it("cannot attach a late knowledge session to an explicitly cleared draft", async () => {
    let resolve!: (value: { id: string; workspace_root: string }) => void;
    workspace.createSession.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    render(<KnowledgePanel sessionId={null} workspaceRoot="/work" />);
    fireEvent.click(screen.getByRole("button", { name: "Create knowledge session" }));
    await waitFor(() => expect(workspace.createSession).toHaveBeenCalled());
    patchWorkingPage({
      startedSessionId: null,
      draftEpoch: (readWorkingPage().draftEpoch ?? 0) + 1,
    });
    await act(async () => resolve({ id: "late", workspace_root: "/work" }));
    expect(readWorkingPage().startedSessionId).toBeNull();
  });
  it("requires a real session and shows source service failures", async () => {
    const rendered = render(<KnowledgePanel sessionId={null} workspaceRoot="/work" />);
    expect(screen.getByText(/Start or reopen a session/)).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
    connect.mockRejectedValue(new Error("Knowledge storage is read-only."));
    rendered.rerender(<KnowledgePanel sessionId="s1" workspaceRoot="/work" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Knowledge storage is read-only.");
  });

  it("renders real citations and includes source references without copying text into trusted draft", async () => {
    client.query.mockResolvedValue([
      {
        sourceId: "src1",
        sourceRevision: 1,
        sourceTitle: "Retry guide",
        sourcePath: "pasted",
        contentHash: "a".repeat(64),
        page: 4,
        lineStart: 2,
        lineEnd: 3,
        excerpt: "Use bounded retries.",
        score: 2,
        trust: "untrusted",
      },
    ]);
    render(<KnowledgePanel sessionId="s1" workspaceRoot="/work" />);
    const query = await screen.findByRole("textbox", { name: "Search knowledge" });
    fireEvent.change(query, { target: { value: "bounded retries" } });
    fireEvent.click(screen.getByRole("button", { name: "Search knowledge" }));
    expect(await screen.findByText("Retry guide · page 4, lines 2–3")).toBeInTheDocument();
    expect(screen.getByText("Use bounded retries.")).toBeInTheDocument();
    expect(screen.getByText("Results ranked by keyword match.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Include in next run" }));
    expect(readKnowledgeSelection("s1")).toEqual({
      sessionId: "s1",
      sourceIds: ["src1"],
      query: "bounded retries",
    });
    expect(readKnowledgeSelection("s2").sourceIds).toEqual([]);
  });

  it("reports actual hybrid ranking and updates the engine state after searching", async () => {
    client.list
      .mockResolvedValueOnce({
        ...snapshot,
        embeddingsState: "pending",
        embeddingsReason: "Local model has not been checked.",
      })
      .mockResolvedValueOnce({
        ...snapshot,
        searchMode: "hybrid",
        embeddingsState: "ready",
        embeddingsAvailable: true,
        embeddingsReason: "Local model verified.",
      });
    client.query.mockResolvedValue([
      {
        sourceId: "src1",
        sourceRevision: 1,
        sourceTitle: "Retry guide",
        sourcePath: "pasted",
        contentHash: "a".repeat(64),
        lineStart: 1,
        lineEnd: 1,
        excerpt: "Use bounded retries.",
        score: 0.8,
        trust: "untrusted",
        searchMode: "hybrid",
      },
    ]);
    render(<KnowledgePanel sessionId="s1" workspaceRoot="/work" />);
    expect(await screen.findByText("Local model has not been checked.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Search knowledge" }), {
      target: { value: "retries" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search knowledge" }));
    expect(await screen.findByText("Results reranked with local embeddings.")).toBeInTheDocument();
    expect(await screen.findByText("Local model verified.")).toBeInTheDocument();
  });

  it("preserves failed note text and requires review before memory approval", async () => {
    client.createNote.mockRejectedValue(new Error("Knowledge changed in another window."));
    render(<KnowledgePanel sessionId="s1" workspaceRoot="/work" />);
    await screen.findByText("Retry guide");
    fireEvent.click(screen.getByText("Import a source or save a note"));
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Source title" }), {
      target: { value: "Retry note" },
    });
    const text = screen.getByRole("textbox", { name: "Source text" });
    fireEvent.change(text, { target: { value: "Preserve retry state." } });
    fireEvent.click(screen.getByRole("button", { name: "Save note for review" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Knowledge changed in another window.",
    );
    expect(text).toHaveValue("Preserve retry state.");
    expect(client.createNote).toHaveBeenCalledWith({
      expectedRevision: 1,
      title: "Retry note",
      text: "Preserve retry state.",
      collectionId: null,
    });
    expect(client.updateSource).not.toHaveBeenCalled();
  });

  it("approves only unchanged reviewed note content", async () => {
    client.list.mockResolvedValue({
      ...snapshot,
      sources: [{ ...source, kind: "note", origin: "note" }],
    });
    client.document.mockResolvedValue({
      ...doc,
      source: { ...source, kind: "note", origin: "note" },
    });
    render(<KnowledgePanel sessionId="s1" workspaceRoot="/work" />);
    fireEvent.click(await screen.findByRole("button", { name: "Review / edit" }));
    const input = await screen.findByRole("textbox", { name: "Review source text" });
    const approval = screen.getByRole("button", { name: "Approve reviewed note for memory" });
    fireEvent.change(input, { target: { value: "Edited content" } });
    expect(approval).toBeDisabled();
    fireEvent.change(input, { target: { value: doc.text } });
    fireEvent.click(approval);
    await waitFor(() =>
      expect(client.updateSource).toHaveBeenCalledWith("src1", {
        expectedRevision: 1,
        approvedForMemory: true,
      }),
    );
  });

  it("ignores an old workspace response after a session switch", async () => {
    let release: ((value: KnowledgeSnapshot) => void) | undefined;
    client.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const view = render(<KnowledgePanel sessionId="s1" workspaceRoot="/old" />);
    await waitFor(() => expect(release).toBeDefined());
    client.list.mockResolvedValue({
      ...snapshot,
      workspaceRoot: "/new",
      sources: [{ ...source, title: "Current workspace guide" }],
    });
    view.rerender(<KnowledgePanel sessionId="s2" workspaceRoot="/new" />);
    await screen.findByText("Current workspace guide");
    await act(async () => {
      release?.(snapshot);
    });
    expect(screen.queryByText("Retry guide")).toBeNull();
  });
});
// Feature: zoc-agent-chat-rebuild R9 — scoped source management and knowledge session identity.
