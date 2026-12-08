/**
 * The commit-message client — ui-rebuild UR10.2, UR10.3, task 11.8.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.3, R6.2).
 *
 * `POST /v1/commit-message` on the Agent_Runtime, which is where inference lives and
 * where the credential lives with it (R6.2, R7.8). Only the model *selection* travels,
 * for the same reason `completions-client.ts` names its fields one by one: the runtime's
 * body schema is closed, so a stray `apiKey` would present as the button quietly never
 * working.
 *
 * **This one does not fail quiet.** `completions-client.ts` swallows everything because
 * Monaco calls it on every keystroke; here the user pressed a button, and a control that
 * does nothing without saying why is worse than an error. So the outcome is a union and
 * the panel decides the copy.
 *
 * **The diff is assembled here, per staged path.** `git_diff` is per-file, so the whole
 * staged diff is the concatenation — with each file's own header line, because the model
 * is being asked which change this is and the paths are most of that answer. Truncation
 * is the client's job too (the route's header says so): the surface knows which files it
 * dropped, and the runtime would not.
 */

import { gitDiff } from "./tauri-bridge";
import { activeSessionModelPin, resolveActiveModelRequestContext } from "./active-model-context";
import { resolveRuntimeEndpoint, runtimeAuthHeaders } from "./runtime-endpoint";

/**
 * Kept under the route's 1 MB body limit with room for the JSON envelope.
 *
 * A commit this large is a commit whose message the first few hundred lines already
 * explain; sending more spends tokens on a subject line that will not change.
 */
export const MAX_DIFF_CHARS = 400_000;

export interface CommitMessageSuggestion {
  readonly message: string;
  /** The model the policy routed the work to (UR10.3). */
  readonly model: string;
  readonly durationMs: number;
}

export type CommitMessageOutcome =
  | { readonly ok: true; readonly value: CommitMessageSuggestion }
  | { readonly ok: false; readonly reason: string };

/**
 * The staged diff, oldest-listed path first, with a header per file.
 *
 * An empty string when nothing readable came back — which covers both "nothing staged"
 * and "the diff command failed", because `gitDiff` renders a failure as `""` and this
 * module cannot tell the two apart. The caller's copy therefore says what is true of
 * both: there is nothing here to describe.
 */
export async function stagedDiffText(paths: readonly string[]): Promise<string> {
  const chunks: string[] = [];
  let total = 0;
  for (const path of paths) {
    const diff = await gitDiff(path, true);
    if (diff.trim().length === 0) continue;
    const chunk = `--- ${path}\n${diff}`;
    if (total + chunk.length > MAX_DIFF_CHARS) {
      // Named in the prompt rather than dropped silently: a message that describes half a
      // commit is worse than one that says it only saw half.
      chunks.push(`[diff truncated: ${String(paths.length - chunks.length)} more file(s) omitted]`);
      break;
    }
    chunks.push(chunk);
    total += chunk.length;
  }
  return chunks.join("\n\n");
}

export async function generateCommitMessage(input: {
  readonly stagedPaths: readonly string[];
  readonly branch: string | null;
  readonly signal?: AbortSignal;
}): Promise<CommitMessageOutcome> {
  const diff = await stagedDiffText(input.stagedPaths);
  if (diff.trim().length === 0) {
    return { ok: false, reason: "There are no staged changes to describe." };
  }

  const modelContext = await resolveActiveModelRequestContext();
  if (!modelContext.provider || !modelContext.model) {
    return { ok: false, reason: "Choose a model first." };
  }
  const pin = activeSessionModelPin();

  let runtime: Awaited<ReturnType<typeof resolveRuntimeEndpoint>>;
  try {
    runtime = await resolveRuntimeEndpoint(input.signal);
  } catch {
    return { ok: false, reason: "The agent runtime is not available." };
  }

  let response: Response;
  try {
    response = await fetch(`${runtime.baseUrl}/v1/commit-message`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...runtimeAuthHeaders(runtime),
      },
      // Field by field: the runtime's schema is closed and no credential travels (R7.8).
      body: JSON.stringify({
        diff,
        branch: input.branch,
        provider: modelContext.provider,
        model: modelContext.model,
        ...(modelContext.baseUrl == null ? {} : { baseUrl: modelContext.baseUrl }),
        // The Session's override of the routing policy (UR10.4), omitted when it has none.
        ...(pin === null ? {} : { pin }),
      }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch {
    return { ok: false, reason: "The agent runtime could not be reached." };
  }

  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    // The runtime's own copy when it has any: `no_key_configured` says to add a key in
    // Settings, which is more use than a generic failure.
    const reason =
      typeof (body as { message?: unknown } | null)?.message === "string"
        ? (body as { message: string }).message
        : "The commit message could not be generated.";
    return { ok: false, reason };
  }

  const parsed = body as { message?: unknown; model?: unknown; durationMs?: unknown } | null;
  if (typeof parsed?.message !== "string" || parsed.message.trim().length === 0) {
    return { ok: false, reason: "The model returned no usable message." };
  }
  return {
    ok: true,
    value: {
      message: parsed.message,
      model: typeof parsed.model === "string" ? parsed.model : (modelContext.model ?? ""),
      durationMs: typeof parsed.durationMs === "number" ? parsed.durationMs : 0,
    },
  };
}
