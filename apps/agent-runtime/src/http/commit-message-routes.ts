/**
 * The commit-message route — ui-rebuild UR10.2, UR10.3, task 11.8.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.3, R6.2).
 *
 * ```
 * POST /v1/commit-message
 *   { diff, branch?, provider, model, pin? }
 *   → 200 { message, model, durationMs }
 *   → 400 { code: "invalid_request" }        nothing staged to describe
 *   → 400 { code: "no_key_configured" }      raised by the model resolver
 *   → 502 { code: "commit_message_failed", retryable: true }
 * ```
 *
 * **It is on the runtime for the same reason the title route is (R6.2):** writing a
 * commit message from a diff is inference, and inference happens in this process
 * where the credential lives. Desktop_Core stays the only thing that can read a
 * repository, so the *diff* comes in on the request — this module has no git client
 * and cannot acquire one.
 *
 * **The diff is the whole input, and the request carries it rather than a path.**
 * That keeps the two halves honest: the surface already has the staged diff on
 * screen (`gitDiff`), so sending it costs one existing call, whereas a `path` field
 * would mean the runtime reaching into a workspace it is not allowed to read.
 *
 * **Failure is a 502 with the user's own text untouched.** The generator is an
 * offer — the message box keeps whatever was typed, and R14.1's "never silently
 * replace what the user wrote" applies here as much as to a completion.
 */

import { z } from "zod";

import { ErrorCode, HttpError } from "./errors.ts";
import { json, type Router } from "./routes.ts";
import { readJsonBody, validate } from "./validate.ts";

/**
 * A staged diff is the largest body this runtime accepts on a non-Run route.
 *
 * 1 MB rather than the editor's 256 kB: a real commit touching twenty files clears
 * that, and a truncated diff produces a message describing half the change. The
 * *client* truncates instead, and says so in the prompt, because the surface knows
 * which files it dropped and this module would not.
 */
const COMMIT_BODY_LIMIT = 1024 * 1024;

const modelRefSchema = z.strictObject({
  provider: z.string().min(1).max(128),
  modelId: z.string().min(1).max(256),
  baseUrl: z.string().max(2048).nullish(),
});

const commitMessageBodySchema = z.strictObject({
  diff: z.string().max(COMMIT_BODY_LIMIT),
  branch: z.string().max(256).nullish(),
  provider: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  baseUrl: z.string().max(2048).nullish(),
  /**
   * The Session's pin for this class, if it has one — ui-rebuild UR10.4.
   *
   * A whole `ModelRef` rather than a model id, because a pin may name a provider the
   * selection is not on and the policy needs both to decide whether that widens
   * egress. One field rather than a `pins` map: this route runs exactly one class.
   */
  pin: modelRefSchema.optional(),
});

export interface CommitMessageRequest {
  readonly diff: string;
  readonly branch: string | null;
  /** The Session's selected model — the routing *input*, not the model to ask. */
  readonly provider: string;
  readonly modelId: string;
  readonly baseUrl?: string | null;
  /** The Session's pin for this class (UR10.4), or absent to let the policy decide. */
  readonly pin?: { readonly provider: string; readonly modelId: string; readonly baseUrl?: string | null };
  readonly signal: AbortSignal;
}

export interface CommitMessageResult {
  readonly message: string;
  /** The model the policy actually routed to, for UR10.3's line on the panel. */
  readonly model: string;
  readonly durationMs: number;
}

export interface CommitMessageRouteDeps {
  /**
   * Generate one commit message.
   *
   * Throws rather than returning an outcome union, unlike `generateTitle`: there is
   * only one failure here and it is always the model call, so a union would be one
   * shape for one case. `HttpError`s thrown by the model resolver — a missing key,
   * an unknown provider — travel through unchanged, because "add a key in Settings"
   * is a more useful answer than "generation failed".
   */
  generate(request: CommitMessageRequest): Promise<CommitMessageResult>;
}

export function registerCommitMessageRoutes(router: Router, deps: CommitMessageRouteDeps): void {
  router.post("/v1/commit-message", async ({ req, res }) => {
    const body = validate(
      commitMessageBodySchema,
      await readJsonBody(req, COMMIT_BODY_LIMIT),
      "commit message request",
    );
    if (body.diff.trim().length === 0) {
      throw HttpError.badRequest(
        ErrorCode.INVALID_REQUEST,
        "There are no staged changes to describe.",
      );
    }

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    req.on("close", abort);

    let result: CommitMessageResult;
    try {
      result = await deps.generate({
        diff: body.diff,
        branch: body.branch ?? null,
        provider: body.provider,
        modelId: body.model,
        ...(body.baseUrl == null ? {} : { baseUrl: body.baseUrl }),
        ...(body.pin === undefined ? {} : { pin: body.pin }),
        signal: controller.signal,
      });
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      throw HttpError.badGateway(
        ErrorCode.COMMIT_MESSAGE_FAILED,
        "The commit message could not be generated, so what you typed is unchanged.",
        cause instanceof Error ? cause.message : undefined,
      );
    } finally {
      req.off("close", abort);
    }

    if (result.message.length === 0) {
      // An empty answer is a failed one: filling the box with `""` would read as a
      // successful generation that erased the user's own text.
      throw HttpError.badGateway(
        ErrorCode.COMMIT_MESSAGE_FAILED,
        "The commit message could not be generated, so what you typed is unchanged.",
        "the model returned no usable text",
      );
    }

    json(res, 200, {
      message: result.message,
      model: result.model,
      durationMs: result.durationMs,
    });
  });
}
