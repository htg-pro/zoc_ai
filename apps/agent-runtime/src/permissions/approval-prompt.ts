/** Feature: zoc-agent-chat-rebuild, R11.8 — inspectable approval identity. */
import { createHash } from "node:crypto";
import type { PermissionRequestPart, ToolKind } from "@zoc-studio/shared-types";

import type { PartPayload, RunWriter } from "../agent/writer.ts";
import { hunksOf } from "../tools/diff-parts.ts";
import type { ActionRequest } from "./engine.ts";
import type { ApprovalOutcome, GateWriter } from "./gate.ts";

export const APPROVAL_PROMPT_MAX_CHARS = 6000;

function visible(value: string): string {
  return value.replace(
    /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function json(value: unknown): string {
  return visible(JSON.stringify(value) ?? "null");
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/** Display only: neither this summary nor its fingerprint can grant permission. */
export function approvalPrompt(input: {
  readonly toolName: string;
  readonly kind: ToolKind;
  readonly args: unknown;
  readonly request: ActionRequest & { readonly paths: readonly string[] };
  readonly workspaceRoot: string | null;
  readonly proposalId?: string;
}): string {
  const args = (input.args ?? {}) as Record<string, unknown>;
  const raw = JSON.stringify(input.args) ?? "null";
  const lines = [`Allow ${visible(input.toolName)}?`];
  if (input.workspaceRoot !== null) lines.push(`Workspace: ${json(input.workspaceRoot)}`);
  if (input.kind === "execute") {
    lines.push(`Executable: ${json(args.command ?? input.toolName)}`);
    lines.push(
      `Working directory: ${json(args.cwd ?? ".")} (relative paths use the run workspace root)`,
    );
    if (typeof args.timeoutMs === "number") lines.push(`Timeout: ${String(args.timeoutMs)} ms`);
    lines.push(`Arguments (JSON array): ${json(args.args ?? [])}`);
  } else if (input.kind === "write") {
    if (input.proposalId !== undefined) lines.push(`Proposal: ${input.proposalId}`);
    if (Array.isArray(args.files)) {
      lines.push(`Files: ${String(args.files.length)}`);
      for (const value of args.files.slice(0, 20)) {
        const file = (value ?? {}) as Record<string, unknown>;
        const path = typeof file.path === "string" ? file.path : "(unspecified)";
        const patch = typeof file.unifiedDiff === "string" ? file.unifiedDiff : "";
        lines.push(
          `${String(file.action ?? "write")} ${json(path)}${typeof file.sourcePath === "string" ? ` from ${json(file.sourcePath)}` : ""}`,
        );
        if (typeof file.baseDigest === "string") lines.push(`Base: ${visible(file.baseDigest)}`);
        const hunks = hunksOf(path, patch);
        lines.push(
          `Hunks: ${
            hunks
              .slice(0, 20)
              .map((hunk) => hunk.hunkId)
              .join(", ") || "none (file-level action)"
          }${hunks.length > 20 ? ` (${String(hunks.length - 20)} more in proposal review)` : ""}; patch ${digest(patch)}`,
        );
      }
      if (args.files.length > 20)
        lines.push(
          `[${String(args.files.length - 20)} additional files; review the full proposal before approving.]`,
        );
    } else {
      lines.push(`Paths: ${json(input.request.paths)}`);
      lines.push(`Input (JSON): ${visible(raw)}`);
    }
  } else {
    const target = input.request.target ?? args.url ?? args.endpoint;
    let host = input.request.host;
    let url: URL | undefined;
    if (typeof target === "string") {
      try {
        url = new URL(target);
        host ??= url.hostname;
      } catch {
        // Some external tools expose a query or server name, rather than a URL.
      }
    }
    if (input.kind === "network" || input.kind === "mcp" || input.request.network) {
      lines.push(
        `Domain: ${host ? json(host) : "not supplied by this tool; destinations may be selected by its provider"}`,
      );
    }
    if (url !== undefined) lines.push(`URL: ${json(`${url.origin}${url.pathname}`)}`);
    if (input.request.paths.length > 0) lines.push(`Paths: ${json(input.request.paths)}`);
    lines.push(`Input (JSON): ${visible(raw)}`);
  }
  const identity = `Input identity: ${digest(raw)}`;
  const omitted = "\n[Details truncated. Review the full input in Tool activity before approving.]";
  const budget = APPROVAL_PROMPT_MAX_CHARS - identity.length - 1;
  const body = lines.join("\n");
  return `${body.length > budget ? `${body.slice(0, budget - omitted.length)}${omitted}` : body}\n${identity}`;
}

/** Keep the request and its resolved decision under one canonical permission identity. */
export function writePermissionRequest(
  writer: Pick<RunWriter, "permission">,
  request: Parameters<GateWriter["approvalRequest"]>[0],
): (outcome: ApprovalOutcome) => void {
  const payload: PartPayload<PermissionRequestPart> = {
    requestId: request.requestId,
    ...(request.proposalId ? { proposalId: request.proposalId } : {}),
    toolCallId: request.requestId,
    toolName: request.toolName,
    kind: request.kind,
    prompt: request.prompt,
    paths: [...request.paths],
    reason: request.reason,
    offeredScopes: [...request.offeredScopes],
    expiresAt: request.expiresAt,
    decision: null,
    decidedScope: null,
  };
  writer.permission(payload);
  return (outcome) => {
    const scope =
      outcome.selection !== undefined || !request.offeredScopes.includes(outcome.scope)
        ? "call"
        : outcome.scope;
    writer.permission({
      ...payload,
      decision: outcome.decision,
      decidedScope: outcome.decision === "approve" ? scope : null,
    });
  };
}
