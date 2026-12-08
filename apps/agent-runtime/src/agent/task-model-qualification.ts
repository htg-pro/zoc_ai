/** Feature: zoc-agent-chat-rebuild, task 21, R5.1, R25.1. */
import type { TaskModel } from "@zoc-studio/shared-types";
import { assertLoopback, isLocalProvider, type ModelRef } from "../providers/registry.ts";
import { HttpError } from "../http/errors.ts";
import type { WorkspaceClient } from "../tools/workspace-client.ts";

export type ModelQualifier = (
  model: ModelRef,
  signal?: AbortSignal,
) => ModelRef | Promise<ModelRef>;

function endpoint(raw: string): string {
  const parsed = new URL(raw);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw new Error("invalid endpoint");
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`;
}

type ResidentIdentity = {
  state?: unknown;
  running?: unknown;
  inference_verified?: unknown;
  model_id?: unknown;
  loaded_model_id?: unknown;
  base_url?: unknown;
};

/** Native identities qualify and pin a selection; an arbitrary healthy port is insufficient. */
export function qualifyLocalModelStatus(
  model: ModelRef,
  status: unknown,
  purpose: "chat" | "task" = "chat",
): ModelRef {
  if (!isLocalProvider(model.provider)) return model;
  if (model.baseUrl != null) assertLoopback(model.baseUrl);
  const published = status as (ResidentIdentity & { resident_models?: unknown }) | null;
  try {
    if (Array.isArray(published?.resident_models) && published.resident_models.length > 64)
      throw new Error("invalid resident pool");
    const residents = Array.isArray(published?.resident_models)
      ? (published.resident_models as ResidentIdentity[])
      : published === null
        ? []
        : [published];
    const matching = residents.filter(
      (candidate) =>
        (candidate?.model_id ?? candidate?.loaded_model_id) === model.modelId &&
        candidate?.state === "ready" &&
        candidate?.running === true &&
        candidate?.inference_verified === true &&
        typeof candidate?.base_url === "string" &&
        (model.baseUrl == null || endpoint(model.baseUrl) === endpoint(candidate.base_url)),
    );
    const row = matching[0];
    if (matching.length !== 1 || typeof row?.base_url !== "string")
      throw new Error("not uniquely resident");
    return { ...model, baseUrl: endpoint(row.base_url) };
  } catch {
    throw HttpError.conflict(
      purpose === "task" ? "task_model_unavailable" : "local_model_unavailable",
      "The selected local model is no longer qualified at this endpoint. Load this model before sending or resuming.",
    );
  }
}

export async function qualifyCurrentLocalModel(
  model: ModelRef,
  workspace: Pick<WorkspaceClient, "readyLocalModels">,
  purpose: "chat" | "task" = "chat",
  signal?: AbortSignal,
): Promise<ModelRef> {
  if (!isLocalProvider(model.provider)) return model;
  if (model.baseUrl != null) assertLoopback(model.baseUrl);
  signal?.throwIfAborted();
  const live = await workspace.readyLocalModels(signal);
  signal?.throwIfAborted();
  if (
    !live.ok ||
    !Array.isArray((live.value as { resident_models?: unknown } | null)?.resident_models)
  )
    throw HttpError.conflict(
      "local_model_supervisor_unavailable",
      "The desktop could not verify the running local model. Reconnect the runtime and retry.",
    );
  return qualifyLocalModelStatus(model, live.value, purpose);
}

export function assertLocalTaskStatus(model: TaskModel, status: unknown): void {
  qualifyLocalModelStatus(model, status, "task");
}

/** A saved task names weights. Each new attempt pins its currently qualified native endpoint. */
export async function qualifySavedTaskModel(
  model: TaskModel,
  qualify: ModelQualifier,
): Promise<ModelRef> {
  if (!isLocalProvider(model.provider)) return qualify(model);
  if (model.baseUrl != null) {
    assertLoopback(model.baseUrl);
    endpoint(model.baseUrl);
  }
  return qualify({ ...model, baseUrl: null });
}

/** Recheck the same pinned candidate before every provider or managed-child dispatch. */
export function modelFetchThrough(
  model: ModelRef,
  providerFetch: typeof fetch,
  qualify: ModelQualifier,
): typeof fetch {
  return async (input, init) => {
    if (!isLocalProvider(model.provider)) return providerFetch(input, init);
    const request = input instanceof Request ? input : null;
    const signal = init?.signal ?? request?.signal;
    const selected = await qualify(model, signal);
    signal?.throwIfAborted();
    const destination = new URL(request?.url ?? String(input));
    const base = selected.baseUrl == null ? null : new URL(selected.baseUrl);
    if (
      !base ||
      destination.origin !== base.origin ||
      !destination.pathname.startsWith(base.pathname.replace(/\/+$/, "") + "/")
    )
      throw HttpError.conflict(
        "local_model_unavailable",
        "The request no longer targets the selected local model.",
      );
    return providerFetch(input, { ...init, redirect: "error" });
  };
}
