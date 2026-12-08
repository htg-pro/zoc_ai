import type {
  KnowledgeCitation,
  KnowledgeCollectionRequest,
  KnowledgeDocument,
  KnowledgeImportRequest,
  KnowledgeNoteRequest,
  KnowledgeQueryRequest,
  KnowledgeRevisionRequest,
  KnowledgeSnapshot,
  KnowledgeUpdateRequest,
} from "@zoc-studio/shared-types";

import { capabilityById, type ServiceVerification } from "@/features/capabilities";
import {
  getWorkspaceServicesClient,
  WorkspaceServicesRequestError,
} from "./workspace-services-client";

export interface KnowledgeClient {
  capabilities(): Promise<ServiceVerification>;
  list(): Promise<KnowledgeSnapshot>;
  document(id: string): Promise<KnowledgeDocument>;
  importSource(request: KnowledgeImportRequest): Promise<KnowledgeSnapshot>;
  updateSource(id: string, request: KnowledgeUpdateRequest): Promise<KnowledgeSnapshot>;
  deleteSource(id: string, request: KnowledgeRevisionRequest): Promise<KnowledgeSnapshot>;
  reindexSource(id: string, request: KnowledgeRevisionRequest): Promise<KnowledgeSnapshot>;
  query(request: KnowledgeQueryRequest): Promise<KnowledgeCitation[]>;
  createCollection(request: KnowledgeCollectionRequest): Promise<KnowledgeSnapshot>;
  updateCollection(id: string, request: KnowledgeCollectionRequest): Promise<KnowledgeSnapshot>;
  deleteCollection(id: string, request: KnowledgeRevisionRequest): Promise<KnowledgeSnapshot>;
  createNote(request: KnowledgeNoteRequest): Promise<KnowledgeSnapshot>;
}

export function makeKnowledgeClient(baseUrl: string, sessionId: string): KnowledgeClient {
  const base = `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/knowledge`;
  const send = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error("The knowledge service returned an unreadable response.");
    }
    if (!response.ok) {
      const detail = (value as { detail?: { message?: string } })?.detail;
      throw new WorkspaceServicesRequestError(
        response.status,
        detail?.message ?? `Knowledge action failed (HTTP ${response.status}).`,
        value,
      );
    }
    return value as T;
  };
  return {
    capabilities: async () => {
      const value = await send<{ status: string; verifiedBy: string; supportedActions: string[] }>(
        "/capabilities",
      );
      if (
        value.status !== "ready" ||
        !value.verifiedBy?.trim() ||
        !Array.isArray(value.supportedActions)
      )
        throw new Error("Knowledge capabilities have not been verified.");
      return {
        status: "ready",
        verifiedBy: value.verifiedBy,
        supportedActions: value.supportedActions.flatMap((id) =>
          capabilityById(id) ? [capabilityById(id)!.id] : [],
        ),
      };
    },
    list: () => send("/sources"),
    document: (id) => send(`/sources/${encodeURIComponent(id)}`),
    importSource: (request) => send("/sources", "POST", request),
    updateSource: (id, request) => send(`/sources/${encodeURIComponent(id)}`, "PATCH", request),
    deleteSource: (id, request) => send(`/sources/${encodeURIComponent(id)}`, "DELETE", request),
    reindexSource: (id, request) =>
      send(`/sources/${encodeURIComponent(id)}/reindex`, "POST", request),
    query: (request) => send("/query", "POST", request),
    createCollection: (request) => send("/collections", "POST", request),
    updateCollection: (id, request) =>
      send(`/collections/${encodeURIComponent(id)}`, "PATCH", request),
    deleteCollection: (id, request) =>
      send(`/collections/${encodeURIComponent(id)}`, "DELETE", request),
    createNote: (request) => send("/notes", "POST", request),
  };
}

export async function getKnowledgeClient(sessionId: string): Promise<KnowledgeClient> {
  const client = await getWorkspaceServicesClient();
  return makeKnowledgeClient(client.baseUrl, sessionId);
}
