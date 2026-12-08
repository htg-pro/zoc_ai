import type {
  KnowledgeCitation,
  KnowledgeDocument,
  KnowledgeSnapshot,
} from "@zoc-studio/shared-types";
import { useEffect, useRef, useState } from "react";

import { Menu, MenuItem } from "@/components/ui";
import {
  capabilityAvailability,
  runCapability,
  type CapabilityActionId,
  type ServiceVerification,
} from "@/features/capabilities";
import { getKnowledgeClient, type KnowledgeClient } from "@/lib/knowledge-client";
import { evaluatePermission } from "@/lib/permissions-engine";
import { getTrustConfig } from "@/lib/trust";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import { patchWorkingPage, readWorkingPage } from "@/screens/working-page-store";
import { loadSessions } from "@/shell/sessions-store";
import { selectKnowledgeSource, useKnowledgeSelection } from "./selection";

const INPUT =
  "w-full rounded-chip border border-border-2 bg-bg-3 p-2 font-ui text-[11.5px] text-text-1 outline-none focus:border-accent";
const BUTTON =
  "rounded-chip border border-border-2 bg-bg-3 px-2 py-1 font-ui text-[11px] text-text-1 disabled:opacity-50";

function CollectionPicker({
  snapshot,
  value,
  onChange,
}: {
  snapshot: KnowledgeSnapshot;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  return (
    <Menu
      label="Choose a knowledge collection"
      trigger={
        <button type="button" className={BUTTON}>
          {snapshot.collections.find((row) => row.id === value)?.title ?? "All sources"}
        </button>
      }
    >
      <MenuItem selected={value === null} onPick={() => onChange(null)}>
        All sources
      </MenuItem>
      {snapshot.collections.map((row) => (
        <MenuItem key={row.id} selected={row.id === value} onPick={() => onChange(row.id)}>
          {row.title}
        </MenuItem>
      ))}
    </Menu>
  );
}

async function fileBase64(file: File): Promise<string> {
  if (file.size > 20_000_000) throw new Error("The source exceeds the 20 MB import limit.");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("The selected source could not be read."));
    reader.onload = () => {
      if (typeof reader.result !== "string") reject(new Error("The source upload was unreadable."));
      else resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

export function KnowledgePanel({
  sessionId,
  workspaceRoot,
}: {
  sessionId: string | null;
  workspaceRoot: string | null;
}) {
  const [snapshot, setSnapshot] = useState<KnowledgeSnapshot | null>(null);
  const [service, setService] = useState<ServiceVerification>({
    status: "unverified",
    reason: "Knowledge service has not answered yet.",
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<KnowledgeCitation[] | null>(null);
  const [importKind, setImportKind] = useState<"path" | "text" | "note">("path");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [collectionId, setCollectionId] = useState<string | null>(null);
  const [collectionTitle, setCollectionTitle] = useState("");
  const [editingCollection, setEditingCollection] = useState<string | null>(null);
  const [document, setDocument] = useState<KnowledgeDocument | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editText, setEditText] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const operation = useRef(false);
  const client = useRef<KnowledgeClient | null>(null);
  const scope = useRef({ sessionId, workspaceRoot });
  const selection = useKnowledgeSelection();

  useEffect(() => {
    if (scope.current.sessionId !== sessionId || scope.current.workspaceRoot !== workspaceRoot) {
      setTitle("");
      setBody("");
      setQuery("");
      setCollectionId(null);
      setCollectionTitle("");
      setEditingCollection(null);
      setRemoving(null);
      scope.current = { sessionId, workspaceRoot };
    }
    const current = ++generation.current;
    client.current = null;
    operation.current = false;
    setBusy(false);
    setSnapshot(null);
    setResults(null);
    setDocument(null);
    setError(null);
    setService({ status: "unverified", reason: "Knowledge service has not answered yet." });
    if (!sessionId || !workspaceRoot) return;
    void getKnowledgeClient(sessionId)
      .then(async (connected) => {
        const [next, verified] = await Promise.all([connected.list(), connected.capabilities()]);
        if (generation.current !== current) return;
        if (next.workspaceRoot !== workspaceRoot)
          throw new Error("The knowledge session belongs to a different workspace.");
        client.current = connected;
        setSnapshot(next);
        setService(verified);
      })
      .catch((cause: unknown) => {
        if (generation.current !== current) return;
        const message =
          cause instanceof Error ? cause.message : "Knowledge service did not answer.";
        setError(message);
        setService({ status: "unavailable", reason: message });
      });
    return () => {
      generation.current += 1;
    };
  }, [sessionId, workspaceRoot, refresh]);

  const environment = (id: CapabilityActionId, action: () => Promise<void>) => ({
    handlers: { [id]: action },
    snapshot: {
      services: { workspace: service },
      blockers: {
        ...(snapshot && sessionId && workspaceRoot
          ? {}
          : { [id]: "Start or reopen a session in this workspace first." }),
      },
      permissionRequests: {
        "knowledge.index": {
          kind: "fs" as const,
          name: "knowledge.index",
          target: workspaceRoot ?? "",
          readOnly: true,
        },
      },
      evaluatePermission: (request: Parameters<typeof evaluatePermission>[1]) =>
        evaluatePermission(getTrustConfig(workspaceRoot), request, workspaceRoot),
    },
  });
  const unavailable = (id: CapabilityActionId, action: () => Promise<void>): string | undefined => {
    const available = capabilityAvailability(id, environment(id, action));
    return available.available ? undefined : available.reason;
  };
  async function perform(
    id: CapabilityActionId,
    action: (connected: KnowledgeClient, revision: number, current: number) => Promise<void>,
  ): Promise<boolean> {
    if (operation.current || !client.current || !snapshot) return false;
    const connected = client.current;
    const current = generation.current;
    operation.current = true;
    setBusy(true);
    setError(null);
    const result = await runCapability(id, () =>
      environment(id, () => action(connected, snapshot.revision, current)),
    );
    if (current !== generation.current) return false;
    operation.current = false;
    setBusy(false);
    if (result.status !== "executed") {
      setError(result.status === "failed" ? result.reason : result.availability.reason);
      return false;
    }
    return true;
  }
  function accept(next: KnowledgeSnapshot, current: number): void {
    if (current !== generation.current) return;
    if (next.workspaceRoot !== workspaceRoot)
      throw new Error("The knowledge session belongs to a different workspace.");
    setSnapshot(next);
    setResults(null);
  }
  const importAction = async (connected: KnowledgeClient, revision: number, current: number) => {
    const next =
      importKind === "note"
        ? await connected.createNote({
            expectedRevision: revision,
            title: title.trim(),
            text: body,
            collectionId,
          })
        : await connected.importSource({
            expectedRevision: revision,
            ...(title.trim() ? { title: title.trim() } : {}),
            ...(importKind === "path"
              ? { path: body.trim() }
              : { text: body, filename: "source.txt" }),
            collectionId,
          });
    accept(next, current);
    if (current === generation.current) {
      setTitle("");
      setBody("");
    }
  };
  const searchAction = async (connected: KnowledgeClient, _revision: number, current: number) => {
    const found = await connected.query({
      query: query.trim(),
      limit: 8,
      sourceIds: [],
      collectionId,
    });
    if (current !== generation.current) return;
    setResults(found);
    if (snapshot?.embeddingsState && snapshot.embeddingsState !== "disabled") {
      // The search may be the first model probe or may fall back mid-request.
      const next = await connected.list().catch(() => null);
      if (current !== generation.current || next?.workspaceRoot !== workspaceRoot) return;
      setSnapshot(next);
    }
  };
  const supported = (id: CapabilityActionId): boolean =>
    service.status === "ready" && service.supportedActions.includes(id);

  return (
    <section
      aria-label="Workspace knowledge"
      className="flex flex-col gap-2 border-t border-border pt-3 font-ui text-[11.5px] text-text-2"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-text-1">Knowledge</h3>
        <button
          type="button"
          className={BUTTON}
          disabled={busy || !sessionId}
          onClick={() => setRefresh((value) => value + 1)}
        >
          Refresh knowledge
        </button>
      </div>
      {!sessionId || !workspaceRoot ? (
        <div className="flex flex-col gap-2">
          <p>Start or reopen a session to manage this workspace's sources.</p>
          {workspaceRoot ? (
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => {
                if (operation.current) return;
                const current = generation.current;
                const draftEpoch = readWorkingPage().draftEpoch;
                operation.current = true;
                setBusy(true);
                setError(null);
                void getWorkspaceServicesClient()
                  .then((connected) =>
                    connected.createSession({
                      title: "Workspace knowledge",
                      workspace_root: workspaceRoot,
                    }),
                  )
                  .then((created) => {
                    if (current !== generation.current) return;
                    const page = readWorkingPage();
                    if (page.draftEpoch !== draftEpoch) return;
                    if (created.workspace_root !== workspaceRoot)
                      throw new Error("The created session belongs to a different workspace.");
                    if (page.workspaceRoot !== workspaceRoot || page.startedRunId !== null)
                      throw new Error(
                        "The workspace changed before the knowledge session was ready.",
                      );
                    patchWorkingPage({
                      startedSessionId: created.id,
                      startedSessionWorkspaceRoot: workspaceRoot,
                    });
                    void loadSessions(workspaceRoot);
                  })
                  .catch((cause: unknown) => {
                    if (current === generation.current)
                      setError(
                        cause instanceof Error
                          ? cause.message
                          : "The knowledge session could not be created.",
                      );
                  })
                  .finally(() => {
                    if (current === generation.current) {
                      operation.current = false;
                      setBusy(false);
                    }
                  });
              }}
            >
              Create knowledge session
            </button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-warn">
          {error}
        </p>
      ) : null}
      {snapshot === null ? null : (
        <>
          <p>Local keyword search · {snapshot.sources.length} sources</p>
          <p className="text-[10.5px] text-text-3">{snapshot.embeddingsReason}</p>
          {!snapshot.pdfAvailable ? (
            <p className="text-[10.5px] text-text-3">{snapshot.pdfReason}</p>
          ) : null}
          <CollectionPicker snapshot={snapshot} value={collectionId} onChange={setCollectionId} />
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void perform("knowledge.search", searchAction);
            }}
          >
            <input
              aria-label="Search knowledge"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className={INPUT}
              placeholder="Find cited source text"
            />
            <button
              className={BUTTON}
              disabled={
                busy ||
                !query.trim() ||
                !!unavailable("knowledge.search", () =>
                  searchAction(client.current!, snapshot.revision, generation.current),
                )
              }
            >
              Search knowledge
            </button>
          </form>
          {results?.length ? (
            <p className="text-[10.5px] text-text-3">
              {results.every((result) => result.searchMode === "hybrid")
                ? "Results reranked with local embeddings."
                : "Results ranked by keyword match."}
            </p>
          ) : null}
          {results?.length === 0 ? (
            <p>
              No indexed source matches these words. Unapproved notes and stale files are excluded.
            </p>
          ) : null}
          {results?.map((result) => (
            <article
              key={`${result.sourceId}:${result.page ?? 0}:${result.lineStart}`}
              className="rounded-chip border border-border bg-bg-1 p-2"
            >
              <p className="font-semibold text-text-1">
                {result.sourceTitle} · {result.page != null && `page ${result.page}, `}
                lines {result.lineStart}–{result.lineEnd}
              </p>
              <pre className="mt-1 max-h-[140px] overflow-auto whitespace-pre-wrap font-mono text-[10.5px]">
                {result.excerpt}
              </pre>
              <p className="mt-1 truncate text-[10px] text-text-3" title={result.contentHash}>
                Revision {result.sourceRevision} · {result.contentHash.slice(0, 12)} · untrusted
                source text
              </p>
            </article>
          ))}
          <details>
            <summary className="cursor-pointer text-text-1">Import a source or save a note</summary>
            <div className="mt-2 flex gap-1" aria-label="Source input type">
              {(["path", "text", "note"] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className={BUTTON}
                  aria-pressed={importKind === kind}
                  onClick={() => setImportKind(kind)}
                >
                  {kind === "path" ? "Workspace file" : kind === "text" ? "Paste text" : "Note"}
                </button>
              ))}
            </div>
            <form
              className="mt-2 flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(
                  importKind === "note" ? "knowledge.note" : "knowledge.import",
                  importAction,
                );
              }}
            >
              <input
                aria-label="Source title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={200}
                className={INPUT}
                placeholder={importKind === "note" ? "Note title" : "Title (optional)"}
              />
              <textarea
                aria-label={importKind === "path" ? "Workspace source path" : "Source text"}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                className={INPUT}
                rows={importKind === "path" ? 2 : 5}
                placeholder={
                  importKind === "path"
                    ? "Path inside the workspace"
                    : "Text, Markdown, code or CSV"
                }
              />
              <button
                className={BUTTON}
                disabled={
                  busy ||
                  !body.trim() ||
                  (importKind === "note" && !title.trim()) ||
                  !supported(importKind === "note" ? "knowledge.note" : "knowledge.import")
                }
              >
                {importKind === "note" ? "Save note for review" : "Import source"}
              </button>
            </form>
            <label className="mt-2 block">
              Upload text, Markdown, code, CSV{snapshot.pdfAvailable ? " or a text PDF" : ""}
              <input
                type="file"
                aria-label="Upload knowledge source"
                className="mt-1 w-full text-[10.5px]"
                disabled={busy || !supported("knowledge.import")}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  const input = event.target;
                  if (!file) return;
                  void perform("knowledge.import", async (connected, revision, current) => {
                    const dataBase64 = await fileBase64(file);
                    if (current !== generation.current) return;
                    accept(
                      await connected.importSource({
                        expectedRevision: revision,
                        filename: file.name,
                        dataBase64,
                        collectionId,
                      }),
                      current,
                    );
                    if (current === generation.current) input.value = "";
                  });
                }}
              />
            </label>
          </details>
          <details>
            <summary className="cursor-pointer text-text-1">Collections</summary>
            <form
              className="mt-2 flex gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                void perform("knowledge.collection", async (connected, revision, current) => {
                  accept(
                    await (editingCollection
                      ? connected.updateCollection(editingCollection, {
                          title: collectionTitle,
                          expectedRevision: revision,
                        })
                      : connected.createCollection({
                          title: collectionTitle,
                          expectedRevision: revision,
                        })),
                    current,
                  );
                  if (current === generation.current) {
                    setCollectionTitle("");
                    setEditingCollection(null);
                  }
                });
              }}
            >
              <input
                aria-label="Collection title"
                className={INPUT}
                value={collectionTitle}
                onChange={(event) => setCollectionTitle(event.target.value)}
                maxLength={200}
              />
              <button
                className={BUTTON}
                disabled={busy || !collectionTitle.trim() || !supported("knowledge.collection")}
              >
                {editingCollection ? "Save" : "Add"}
              </button>
            </form>
            {snapshot.collections.map((row) => (
              <div key={row.id} className="mt-1 flex items-center gap-1">
                <span className="flex-1">{row.title}</span>
                <button
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => {
                    setEditingCollection(row.id);
                    setCollectionTitle(row.title);
                  }}
                >
                  Rename
                </button>
                <button
                  className={BUTTON}
                  disabled={busy || !supported("knowledge.collection")}
                  onClick={() => {
                    void perform("knowledge.collection", async (connected, revision, current) => {
                      accept(
                        await connected.deleteCollection(row.id, { expectedRevision: revision }),
                        current,
                      );
                      if (current === generation.current && collectionId === row.id)
                        setCollectionId(null);
                    });
                  }}
                >
                  Remove collection
                </button>
              </div>
            ))}
          </details>
          <ul className="flex flex-col gap-2">
            {snapshot.sources
              .filter((source) => !collectionId || source.collectionId === collectionId)
              .map((source) => {
                const selected =
                  selection.sessionId === sessionId && selection.sourceIds.includes(source.id);
                const ready =
                  source.status === "indexed" &&
                  (source.kind !== "note" || source.approvedForMemory);
                return (
                  <li key={source.id} className="rounded-chip border border-border bg-bg-1 p-2">
                    <p className="font-semibold text-text-1">{source.title}</p>
                    <p className="text-[10.5px]">
                      {source.kind} · {source.status} · revision {source.revision}
                      {source.kind === "note"
                        ? source.approvedForMemory
                          ? " · approved memory"
                          : " · awaiting review"
                        : ""}
                    </p>
                    {source.reason ? (
                      <p className="text-[10.5px] text-warn">{source.reason}</p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap gap-1">
                      <button
                        className={BUTTON}
                        disabled={busy}
                        onClick={() => {
                          void perform(
                            "knowledge.search",
                            async (connected, _revision, current) => {
                              const doc = await connected.document(source.id);
                              if (current === generation.current) {
                                setDocument(doc);
                                setEditTitle(doc.source.title);
                                setEditText(doc.text);
                              }
                            },
                          );
                        }}
                      >
                        Review / edit
                      </button>
                      <button
                        className={BUTTON}
                        disabled={busy || !ready}
                        aria-pressed={selected}
                        onClick={() => {
                          if (sessionId)
                            selectKnowledgeSource(sessionId, source.id, !selected, query.trim());
                        }}
                      >
                        {selected ? "Remove from next run" : "Include in next run"}
                      </button>
                      {source.origin !== "pasted" &&
                      source.origin !== "uploaded" &&
                      source.origin !== "note" ? (
                        <button
                          className={BUTTON}
                          disabled={busy || !supported("knowledge.index")}
                          onClick={() => {
                            void perform("knowledge.index", async (connected, revision, current) =>
                              accept(
                                await connected.reindexSource(source.id, {
                                  expectedRevision: revision,
                                }),
                                current,
                              ),
                            );
                          }}
                        >
                          Reindex source
                        </button>
                      ) : null}
                      <button
                        className={BUTTON}
                        disabled={busy}
                        onClick={() => setRemoving(source.id)}
                      >
                        Remove source
                      </button>
                    </div>
                    {removing === source.id ? (
                      <div className="mt-2" role="group" aria-label="Confirm source removal">
                        <p>Remove this saved source from knowledge?</p>
                        <button
                          className={BUTTON}
                          disabled={busy || !supported("knowledge.delete")}
                          onClick={() => {
                            void perform(
                              "knowledge.delete",
                              async (connected, revision, current) => {
                                accept(
                                  await connected.deleteSource(source.id, {
                                    expectedRevision: revision,
                                  }),
                                  current,
                                );
                                if (current === generation.current) {
                                  setRemoving(null);
                                  if (sessionId) selectKnowledgeSource(sessionId, source.id, false);
                                  if (document?.source.id === source.id) setDocument(null);
                                }
                              },
                            );
                          }}
                        >
                          Confirm removal
                        </button>
                        <button
                          className={BUTTON}
                          disabled={busy}
                          onClick={() => setRemoving(null)}
                        >
                          Cancel removal
                        </button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
          </ul>
          {document ? (
            <form
              className="flex flex-col gap-2 rounded-chip border border-border-2 bg-bg-1 p-2"
              aria-label="Review knowledge source"
              onSubmit={(event) => {
                event.preventDefault();
                void perform("knowledge.edit", async (connected, revision, current) => {
                  const editable =
                    ["pasted", "uploaded", "note"].includes(document.source.origin) &&
                    document.source.kind !== "pdf";
                  accept(
                    await connected.updateSource(document.source.id, {
                      expectedRevision: revision,
                      title: editTitle,
                      ...(editable && editText !== document.text ? { text: editText } : {}),
                    }),
                    current,
                  );
                  if (current === generation.current) setDocument(null);
                });
              }}
            >
              <input
                aria-label="Edit source title"
                value={editTitle}
                onChange={(event) => setEditTitle(event.target.value)}
                maxLength={200}
                className={INPUT}
              />
              <textarea
                aria-label="Review source text"
                value={editText}
                onChange={(event) => setEditText(event.target.value)}
                readOnly={
                  !["pasted", "uploaded", "note"].includes(document.source.origin) ||
                  document.source.kind === "pdf"
                }
                rows={8}
                className={INPUT}
              />
              <p className="text-[10.5px] text-text-3">
                Source text is untrusted context. Edited notes need a fresh memory review.
              </p>
              <button
                className={BUTTON}
                disabled={busy || !editTitle.trim() || !supported("knowledge.edit")}
              >
                Save source changes
              </button>
              {document.source.kind === "note" ? (
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy || editText !== document.text || !supported("knowledge.memory")}
                  onClick={() => {
                    void perform("knowledge.memory", async (connected, revision, current) => {
                      accept(
                        await connected.updateSource(document.source.id, {
                          expectedRevision: revision,
                          approvedForMemory: !document.source.approvedForMemory,
                        }),
                        current,
                      );
                      if (current === generation.current) setDocument(null);
                    });
                  }}
                >
                  {document.source.approvedForMemory
                    ? "Revoke memory approval"
                    : "Approve reviewed note for memory"}
                </button>
              ) : null}
              <button
                type="button"
                className={BUTTON}
                disabled={busy}
                onClick={() => setDocument(null)}
              >
                Close source review
              </button>
            </form>
          ) : null}
          {selection.sessionId === sessionId && selection.sourceIds.length > 0 ? (
            <p role="status">{selection.sourceIds.length} sources selected for the next run.</p>
          ) : null}
        </>
      )}
    </section>
  );
}
