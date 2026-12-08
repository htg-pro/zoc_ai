/**
 * The three Run routes — zoc-agent-chat-rebuild R5.1, R16.1, R16.3, R16.4, 9.7.
 *
 * Feature: zoc-agent-chat-rebuild, task 9.7 (R5.1, R16.1, R16.3, R16.4).
 *
 * ```
 * POST /v1/runs                        → 200 { runId, streamUrl, queuePosition }
 *                                      → 422 { code: "invalid_request" }
 *                                      → 429 { code: "slot_queue_full" }
 * GET  /v1/runs/:id/stream?fromSeq=n   → 200 text/event-stream, replay then live
 *                                      → 404 { code: "run_not_found" }
 *                                      → 409 { code: "resume_window_expired" }
 * POST /v1/runs/:id/cancel             → 202 { accepted: true }
 *                                      → 404 { code: "run_not_found" }
 * ```
 *
 * **No `api_key` field on the submit body, by construction (R7.8).** The schema is
 * closed, so a client that sends one is rejected rather than quietly obeyed — which
 * is the difference between a credential that cannot travel this path and one that
 * merely usually does not.
 *
 * **Two seams, and the reason there are two.** {@link RunRoutesDeps.plan} resolves
 * the request's model reference and can fail; the {@link OpenRunStream} it returns
 * opens the stream and cannot be reached until the Run is admitted. The split is
 * where the difference between "this request is wrong" and "this Run has not
 * started yet" lives: a missing key or an unknown provider is a 4xx the caller must
 * read *now*, whereas reading history and dispatching to the provider must not
 * happen for a Run sitting fourth in the queue.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { RuntimeRunOptions, RuntimeRunInferenceResponse } from "@zoc-studio/shared-types";

import type { RunManager, OpenRunStream } from "../agent/run-driver.ts";
import type { ZocUIChunk } from "../agent/build-agent.ts";
import { SlotQueueFullError } from "../agent/run-store.ts";
import { SSE_HEADERS, encodeSseFrame } from "../agent/writer.ts";
import { MAX_HOOK_TIMEOUT_MS } from "../hooks/runner.ts";
import { ErrorCode, HttpError, envelope } from "./errors.ts";
import { resolve } from "node:path";
import { json, type Router } from "./routes.ts";
import { readJsonBody, validate } from "./validate.ts";
import { RunAdmissionRegistry } from "./run-admission.ts";

/** How often an idle stream is nudged so an intermediary does not reap it. */
export const KEEPALIVE_MS = 15_000;

/**
 * A mention as it arrives on the wire.
 *
 * Four kinds, matching R12.1's four autocomplete categories. `ref` is the resolved
 * reference R12.3 requires the surface to attach — a workspace-relative path, a
 * symbol's qualified name, a terminal buffer id, a doc url — and it is what the
 * runtime resolves against the workspace. `content` is optional because the
 * surface sometimes already holds the text (a terminal selection has no path to
 * re-read), and unresolved chips never arrive at all: R12.7 excludes them from the
 * request, so anything here is expected to resolve.
 */
const mentionSchema = z.object({
  kind: z.enum(["file", "symbol", "terminal", "doc"]),
  ref: z.string().min(1).max(4096),
  label: z.string().min(1).max(512).optional(),
  content: z.string().max(1_000_000).optional(),
});

export type MentionRef = z.infer<typeof mentionSchema>;

/** Must match the renderer's configured default; the route enforces it again at the boundary. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const attachmentSchema = z.strictObject({
  kind: z.enum(["image", "document"]),
  name: z.string().min(1).max(512),
  mediaType: z.string().min(1).max(255),
  size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  dataUrl: z.string().max(15_000_000).optional(),
  text: z.string().max(1_000_000).optional(),
  estimatedTokens: z.number().int().nonnegative().max(1_000_000),
});

const modelRefSchema = z.object({
  provider: z.string().min(1).max(128),
  modelId: z.string().min(1).max(256),
  baseUrl: z.string().max(2048).nullish(),
});

/**
 * The Session's model pins — ui-rebuild UR10.4, task 11.9.
 *
 * `summarisation` is the only member, because it is the only class a Run performs
 * besides the reasoning loop. The two absences are deliberate:
 *
 * - **No `reasoning`.** `modelRef` already *is* the reasoning choice, and a second
 *   field naming the same thing is a second field that can contradict it. The
 *   policy still honours a reasoning pin (`routeTask`'s rule 1) — nothing on this
 *   route can produce one.
 * - **No `commit-message`.** A Run never writes one; `/v1/commit-message` carries
 *   its own pin, so a field here would be accepted, stored nowhere and read by
 *   nobody.
 */
const taskPinsSchema = z.strictObject({
  summarisation: modelRefSchema.optional(),
});

/**
 * `strictObject`, so an unknown field is a 422 rather than a shrug.
 *
 * This is where R7.8 is enforced rather than merely intended: `api_key` has no
 * member here, and a closed schema turns "the runtime ignores it" into "the
 * runtime refuses it". The two are indistinguishable to a correct client and very
 * different to a client that has started leaking a credential into a request body.
 */
/**
 * `PermissionConfig` on the wire — mirrors `permissions/engine.ts`'s interface.
 *
 * Written out rather than derived from the TypeScript type because this is a **trust boundary**: the
 * body arrives from the renderer, and a policy is exactly the thing an attacker would want to widen.
 * Every list is length-capped and every entry size-capped, so a hostile body cannot turn the gate into
 * an allocation, and every protection is **required** — omitting one and having it default to `false`
 * would silently widen the gate.
 *
 * `object`, not `strictObject`, unlike the request that carries it: a policy will gain fields, and a
 * newer Chat_Surface sending one must not fail every run against an older runtime. The unknown key is
 * dropped, so the effect of skew is a feature that does not apply yet rather than a run that cannot
 * start — and never an unvalidated value reaching the gate.
 */
export const permissionConfigSchema = z.object({
  trust: z.enum(["trusted", "restricted"]),
  runMode: z.enum(["ask", "allowlist", "sandboxed", "all"]),
  commandAllowlist: z.array(z.string().min(1).max(512)).max(500).default([]),
  mcpAllowlist: z.array(z.string().min(1).max(512)).max(500).default([]),
  networkAllowlist: z.array(z.string().min(1).max(512)).max(500).default([]),
  protectDeletions: z.boolean(),
  protectDotfiles: z.boolean(),
  protectExternal: z.boolean(),
});

/**
 * One hook, as Settings → Hooks holds it — P2 item 17.
 *
 * On the wire for the same reason `policy` is: the runtime is a separate process, and the page is the
 * source of truth. Length-capped like the policy lists, because this body is a trust boundary and a
 * hook is *shell* — the cap that matters most is on how many of them one call may fire.
 *
 * `command` and `args` are separate fields and stay that way: a single string would have to be split
 * by a shell, and nothing here wants `sh -c` between the configured hook and the process that runs it.
 */
const hookSchema = z.strictObject({
  event: z.enum(["PreToolUse", "PostToolUse"]),
  /** An exact tool name or `"*"`. A literal, not a pattern — see `hooks/runner.ts`. */
  matcher: z.string().max(128).optional(),
  command: z.string().min(1).max(512),
  args: z.array(z.string().max(1024)).max(64).default([]),
  blocking: z.boolean().default(false),
  timeoutMs: z.number().int().positive().max(MAX_HOOK_TIMEOUT_MS).optional(),
});

/**
 * Exported so the wire contract can be asserted directly. `strictObject`, so a key neither side
 * declared is a loud rejection rather than a silent ignore — at the top level that is right, because an
 * unknown field there means the surface is speaking a protocol this runtime does not implement.
 */
export const runOptionsSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  userMessageId: z.string().min(1).max(256).optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
  workspaceRoot: z.string().min(1).max(4096).optional(),
  workspaceGeneration: z.string().min(1).max(256).optional(),
  contextManifest: z
    .strictObject({
      entries: z
        .array(
          z
            .strictObject({
              path: z.string().min(1).max(4096),
              hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
              ranges: z
                .array(
                  z
                    .strictObject({
                      startLine: z.number().int().positive(),
                      endLine: z.number().int().positive(),
                      startColumn: z.number().int().positive().optional(),
                      endColumn: z.number().int().positive().optional(),
                    })
                    .refine(
                      (range) =>
                        range.endLine >= range.startLine &&
                        (range.startColumn === undefined) === (range.endColumn === undefined) &&
                        (range.endLine > range.startLine ||
                          range.startColumn === undefined ||
                          range.endColumn! >= range.startColumn),
                    ),
                )
                .max(100)
                .optional(),
              kind: z.enum([
                "file",
                "selection",
                "attachment",
                "rule",
                "skill",
                "summary",
                "knowledge",
                "diagnostics",
                "terminal",
              ]),
              estimatedTokens: z.number().int().nonnegative().max(1_000_000),
              truncated: z.boolean(),
              destinationModel: z.string().max(384).optional(),
              required: z.boolean().optional(),
              dirty: z.boolean().optional(),
              sourceId: z.string().min(1).max(200).optional(),
              sourceRevision: z.number().int().positive().optional(),
              sourceHash: z
                .string()
                .regex(/^sha256:[0-9a-f]{64}$/)
                .optional(),
              excerpt: z.string().min(1).max(4096).optional(),
              workspaceRoot: z.string().min(1).max(4096).optional(),
            })
            .refine(
              (entry) =>
                entry.kind !== "knowledge" ||
                (entry.sourceId !== undefined &&
                  entry.sourceRevision !== undefined &&
                  entry.sourceHash !== undefined),
            )
            .refine((entry) =>
              entry.kind === "diagnostics" || entry.kind === "terminal"
                ? entry.excerpt !== undefined &&
                  entry.workspaceRoot !== undefined &&
                  entry.destinationModel !== undefined
                : entry.excerpt === undefined && entry.workspaceRoot === undefined,
            ),
        )
        .max(200)
        .refine(
          (entries) =>
            entries.filter(({ kind }) => kind === "diagnostics" || kind === "terminal").length <= 4,
        ),
    })
    .optional(),
  sampling: z
    .strictObject({
      temperature: z.number().min(0).max(2).optional(),
      topP: z.number().positive().max(1).optional(),
      topK: z.number().int().positive().max(100_000).optional(),
      repeatPenalty: z.number().positive().max(10).optional(),
      maxTokens: z.number().int().positive().max(1_000_000).optional(),
    })
    .optional(),
  reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  budgets: z
    .strictObject({
      maxSteps: z.number().int().positive().max(100).optional(),
      maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
      maxDurationMs: z.number().int().min(100).max(3_600_000).optional(),
      maxContextTokens: z.number().int().positive().max(1_000_000).optional(),
    })
    .optional(),
  knowledge: z
    .strictObject({
      query: z.string().min(1).max(5000),
      sourceIds: z.array(z.string().min(1).max(200)).max(200).optional(),
      collectionId: z.string().min(1).max(100).optional(),
      references: z
        .array(
          z.strictObject({
            sourceId: z.string().min(1).max(200),
            sourceRevision: z.number().int().positive(),
            contentHash: z.string().regex(/^(sha256:)?[0-9a-f]{64}$/),
          }),
        )
        .max(200)
        .optional(),
    })
    .optional(),
}) satisfies z.ZodType<RuntimeRunOptions>;

export const steeringBodySchema = z.strictObject({
  steeringId: z.string().min(1).max(256),
  text: z.string().trim().min(1).max(20_000),
});

export const runBodySchema = z.strictObject({
  ...runOptionsSchema.shape,
  prompt: z.string().min(1).max(200_000),
  mentions: z.array(mentionSchema).max(200).default([]),
  attachments: z.array(attachmentSchema).max(20).default([]),
  rulesSelection: z
    .record(z.string().min(1).max(4096), z.boolean())
    .refine(
      (value) => Object.keys(value).length <= 200,
      "At most 200 rules sources may be selected.",
    )
    .optional(),
  mode: z.enum(["ask", "plan", "agent"]),
  permissionMode: z.enum(["ask", "auto", "deny"]),
  /**
   * The workspace's own permission policy — Settings → Permissions' `PermissionConfig`.
   *
   * Optional, and absent means `DEFAULT_PERMISSION_CONFIG`: that is what every caller sent before this
   * field existed, so an older Chat_Surface keeps the behaviour it had. It is *not* a default the route
   * invents — the page is the source of truth and this is the wire that carries it.
   *
   * Sent rather than read here because the runtime is a separate process with no access to the
   * renderer's storage, and the alternative — a second policy store on this side — is the duplicate
   * state `PermissionsPage.tsx` explicitly refuses to create.
   */
  policy: permissionConfigSchema.optional(),
  /**
   * Run this one in its own git worktree — ui-rebuild UR9.1.
   *
   * Optional and defaulted false, which is UR9.6's other half: a workspace nobody has
   * asked to isolate behaves exactly as it did before, and the flag is the user's request
   * rather than a policy this route applies.
   */
  isolation: z.boolean().default(false),
  modelRef: modelRefSchema,
  /** Per-class overrides for this Session (UR10.4). Absent means the policy decides. */
  pins: taskPinsSchema.optional(),
  /**
   * Settings → Hooks, for this Run only.
   *
   * Defaulted to empty, so a surface that has never heard of hooks runs exactly as it did. A hook's
   * command comes from here and nowhere else: no model output reaches this field, which is what keeps
   * "a hook is arbitrary shell" from meaning "the model can run arbitrary shell".
   */
  hooks: z.array(hookSchema).max(50).default([]),
});

export type RunRequest = z.infer<typeof runBodySchema>;

/** What `plan` resolved, plus the deferred dispatch. */
export interface RunPlan {
  /** A `providers/registry.ts` provider id, recorded on the Run. */
  readonly provider: string;
  readonly model: string;
  /** Opens the Run's chunk stream once a Slot is held. Normally `streamRun`. */
  readonly open: OpenRunStream;
}

export interface RunRoutesDeps {
  readonly manager: RunManager;
  /**
   * Resolve a submitted request into a dispatchable plan.
   *
   * Throws `HttpError` for anything the caller can fix — `no_key_configured`,
   * `model_not_found`, a non-loopback local endpoint. Nothing here is caught, so
   * those reach the client with their own status and code.
   */
  plan(request: RunRequest, options?: { savedTask: true }): Promise<RunPlan>;
  newRunId?(): string;
  newMessageId?(): string;
  keepaliveMs?: number;
  readonly supportedActions?: readonly string[];
}

/** `fromSeq` must be a whole number of parts already seen; nothing else parses. */
function parseFromSeq(raw: string | null): number {
  if (raw === null || raw.length === 0) return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new HttpError(
      422,
      envelope(ErrorCode.INVALID_REQUEST, "The resume position was not in the expected shape.", {
        details: "fromSeq: expected a non-negative integer",
        retryable: false,
      }),
    );
  }
  return value;
}

export function registerRunRoutes(router: Router, deps: RunRoutesDeps): void {
  const newRunId = deps.newRunId ?? (() => `run_${randomUUID()}`);
  const newMessageId = deps.newMessageId ?? (() => `msg_${randomUUID()}`);
  const keepaliveMs = deps.keepaliveMs ?? KEEPALIVE_MS;
  const admissions = new RunAdmissionRegistry();

  router.post("/v1/runs", async ({ req, res, env }) => {
    const body = validate(runBodySchema, await readJsonBody(req), "run request");
    const response = await admissions.admit(body, env.workspaceRoot, async () => {
      const plan = await deps.plan(body);

      const runId = newRunId();
      const messageId = newMessageId();

      let admitted;
      try {
        admitted = deps.manager.submit({
          runId,
          messageId,
          ...(body.userMessageId === undefined ? {} : { userMessageId: body.userMessageId }),
          sessionId: body.sessionId,
          provider: plan.provider,
          model: plan.model,
          conversationMode: body.mode,
          permissionMode: body.permissionMode,
          isolated: body.isolation,
          open: plan.open,
        });
      } catch (error) {
        if (error instanceof SlotQueueFullError) {
          // 429 rather than 503: the runtime is working exactly as configured and the
          // request is refused because of load, which is the one case where a client
          // backing off and retrying is the correct response rather than a guess.
          throw new HttpError(
            429,
            envelope(
              ErrorCode.SLOT_QUEUE_FULL,
              "Too many runs are already waiting. Let one finish and try again.",
              { retryable: true },
            ),
          );
        }
        throw error;
      }

      return {
        runId,
        streamUrl: `/v1/runs/${encodeURIComponent(runId)}/stream`,
        queuePosition: admitted.queuePosition,
      };
    });
    if (deps.manager.record(response.runId) === null) {
      throw HttpError.gone(
        ErrorCode.RUN_NOT_FOUND,
        "That turn was already admitted, but its replay window has expired. Start a new turn to continue.",
      );
    }
    json(res, 200, response);
  });

  router.get("/v1/capabilities", ({ res }) => {
    json(res, 200, {
      status: "ready",
      verifiedBy: "GET /v1/capabilities",
      supportedActions: deps.supportedActions ?? ["chat.submit", "chat.cancel", "chat.steer"],
      inference: {
        status: deps.manager.unavailableProviders.length > 0 ? "unavailable" : "unverified",
        reason:
          deps.manager.unavailableProviders.length > 0
            ? "A provider request did not stop. Restart the runtime or wait for it to settle."
            : "Model readiness and inference must be qualified separately.",
        unavailableProviders: deps.manager.unavailableProviders,
      },
    });
  });

  router.get("/v1/sessions/:sessionId/runs", ({ res, params, query, env }) => {
    const expected = query.get("expectedWorkspaceRoot");
    if (expected !== null && resolve(expected) !== resolve(env.workspaceRoot)) {
      throw HttpError.conflict(
        ErrorCode.CONTEXT_STALE,
        "The workspace changed before this session could reconnect.",
      );
    }
    const sessionId = params.sessionId as string;
    json(res, 200, {
      schemaVersion: 1,
      workspaceRoot: env.workspaceRoot,
      sessionId,
      runs: deps.manager.store.activeForSession(sessionId).map((record) => ({
        runId: record.runId,
        sessionId,
        messageId: deps.manager.driver(record.runId)?.messageId ?? `msg_${record.runId}`,
        streamUrl: `/v1/runs/${encodeURIComponent(record.runId)}/stream`,
        state: record.phase,
        lastSeq: record.lastSeq,
        snapshot: deps.manager.driver(record.runId)?.snapshot()?.message ?? null,
      })),
    });
  });

  router.post("/v1/runs/:id/steer", async ({ req, res, params }) => {
    const body = validate(steeringBodySchema, await readJsonBody(req), "steering request");
    const driver = deps.manager.driver(params.id as string);
    if (driver === null || deps.manager.record(params.id as string) === null) {
      throw HttpError.notFound(
        ErrorCode.RUN_NOT_FOUND,
        "That run is no longer available to instruct.",
      );
    }
    json(res, 202, driver.steer(body));
  });

  router.get("/v1/runs/:id/inference", ({ res, params, query, env }) => {
    const expectedRoot = query.get("expectedWorkspaceRoot");
    if (expectedRoot !== null && resolve(expectedRoot) !== resolve(env.workspaceRoot)) {
      throw HttpError.conflict(
        ErrorCode.CONTEXT_STALE,
        "The workspace changed before inference observations could be read.",
      );
    }
    const runId = params.id as string;
    const record = deps.manager.record(runId);
    const driver = deps.manager.driver(runId);
    if (record === null || driver === null) {
      throw HttpError.notFound(
        ErrorCode.RUN_NOT_FOUND,
        "That run's inference observations are no longer available.",
      );
    }
    const expectedSession = query.get("expectedSessionId");
    if (expectedSession !== null && expectedSession !== record.sessionId) {
      throw HttpError.conflict(
        ErrorCode.CONTEXT_STALE,
        "The selected session does not own that inference run.",
      );
    }
    const message = driver.snapshot()?.message;
    // The SDK's message assembly can lag the synchronous committed ring at settle.
    // Read its newest canonical usage revision so an immediate observation is not empty.
    const replay = record.replayFrom(Math.max(0, (record.ring.oldestSeq ?? 1) - 1));
    const usage = replay.ok
      ? replay.chunks
          .map((entry) => entry.chunk)
          .filter(
            (part): part is Extract<ZocUIChunk, { type: "data-zoc-usage" }> =>
              part.type === "data-zoc-usage",
          )
          .at(-1)
      : message?.parts.filter((part) => part.type === "data-zoc-usage").at(-1);
    const response: RuntimeRunInferenceResponse = {
      schemaVersion: 1,
      workspaceRoot: env.workspaceRoot,
      runId,
      sessionId: record.sessionId,
      state: record.phase,
      inferenceReceipts:
        usage?.data.inferenceReceipts ?? message?.metadata?.inferenceReceipts ?? [],
    };
    json(res, 200, response);
  });

  /**
   * Replay, then live (R16.3).
   *
   * **Nothing between the replay and the subscription may await.** `frame()`
   * appends to the ring and broadcasts to readers in one synchronous step, and it
   * is only ever reached from the driver's `await reader.read()` loop — so as long
   * as this handler holds the thread from `replayFrom` through the last replayed
   * frame and the `subscribe` call, no chunk can be emitted in the window between
   * them. One `await` in that span reopens it, and the symptom would be a single
   * missing `seq` under load, which the client reads as a gap and answers with a
   * re-attach: self-healing, silent, and permanent.
   */
  router.get("/v1/runs/:id/stream", ({ req, res, params, query }) => {
    const runId = params.id as string;
    const fromSeq = parseFromSeq(query.get("fromSeq"));

    const record = deps.manager.record(runId);
    if (record === null) {
      throw HttpError.notFound(
        ErrorCode.RUN_NOT_FOUND,
        "That run is no longer available to follow.",
      );
    }

    const replay = record.replayFrom(fromSeq);
    if (!replay.ok) {
      throw HttpError.conflict(
        ErrorCode.RESUME_WINDOW_EXPIRED,
        "Too much of this run has scrolled past to reconnect to it cleanly.",
      );
    }

    res.writeHead(200, SSE_HEADERS);
    for (const entry of replay.chunks) {
      res.write(encodeSseFrame(entry.seq, entry.chunk));
    }

    // A Run that has already finished has nothing left to stream; the replay above
    // *is* its whole transcript. Ending here rather than holding the socket open is
    // what makes a reconnect after the Run completed terminate instead of hanging.
    if (record.finished) {
      res.end();
      return;
    }

    let open = true;
    const unsubscribe = record.subscribe((frame) => {
      if (!open) return false;
      // `write` returning false is backpressure, not failure: the socket is alive
      // and Node buffers. Reaping on it would drop a reader mid-Run precisely when
      // that reader is slowest, which is when it can least afford a re-attach.
      res.write(frame);
      return true;
    });

    const keepalive = setInterval(() => {
      if (open) record.keepalive();
    }, keepaliveMs);
    keepalive.unref?.();

    const detach = (): void => {
      if (!open) return;
      open = false;
      clearInterval(keepalive);
      unsubscribe();
    };

    // Either end can go first: the client navigates away, or the Run settles.
    req.on("close", detach);
    res.on("close", detach);
    const driver = deps.manager.driver(runId);
    if (driver === null) {
      detach();
      res.end();
      return;
    }
    void driver.settled.then(() => {
      detach();
      res.end();
    });
  });

  /**
   * Cancel (R16.1).
   *
   * `202`, not `200`, and not "when it stopped": the runtime has accepted the
   * request, and the Run stops within the grace. The outcome travels as a part on
   * the stream the caller is already reading, which is the only channel that can
   * report *which* tools were abandoned.
   *
   * A Run that has already settled answers `202` as well. Cancel is idempotent, and
   * the alternative — a 404 or a 409 for a Run that finished a moment before the
   * click landed — would make the stop button report an error for a race it won.
   */
  router.post("/v1/runs/:id/cancel", ({ res, params }) => {
    const runId = params.id as string;
    if (deps.manager.record(runId) === null) {
      throw HttpError.notFound(
        ErrorCode.RUN_NOT_FOUND,
        "That run is no longer available to cancel.",
      );
    }
    deps.manager.cancel(runId);
    json(res, 202, { accepted: true });
  });
}
