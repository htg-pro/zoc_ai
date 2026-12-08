/** Feature: zoc-agent-chat-rebuild, R6.5, R11.7, R15.6, R16.1, task 21. extension command admission and isolation. */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import type { OpenRunStream, RunManager } from "../agent/run-driver.ts";
import { SlotQueueFullError } from "../agent/run-store.ts";
import { ErrorCode, HttpError, envelope } from "./errors.ts";
import { RunAdmissionRegistry } from "./run-admission.ts";
import { json, type Router } from "./routes.ts";
import { permissionConfigSchema } from "./run-routes.ts";
import { readJsonBody, validate } from "./validate.ts";

const argument = z
  .string()
  .max(32_768)
  .refine((value) => !value.includes("\0"));
export const commandBodySchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  userMessageId: z.string().min(1).max(256),
  idempotencyKey: z.string().min(1).max(256),
  workspaceRoot: z.string().min(1).max(4096),
  workspaceGeneration: z.string().min(1).max(256),
  policy: permissionConfigSchema,
  pluginId: z.string().min(1).max(256),
  command: argument.refine((value) => value.trim().length > 0),
  args: z.array(argument).max(256),
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => !value.includes("\0"))
    .optional(),
  timeoutMs: z.number().int().min(1).max(900_000).default(120_000),
});
export type CommandRequest = z.infer<typeof commandBodySchema>;
export interface CommandCapability {
  supported: boolean;
  reason: string | null;
}
export interface CommandRoutesDeps {
  manager: RunManager;
  status(workspaceRoot: string): Promise<CommandCapability>;
  open(request: CommandRequest): OpenRunStream;
  generation?: string;
  newRunId?(): string;
}

export function registerCommandRoutes(router: Router, deps: CommandRoutesDeps): void {
  const generation = deps.generation ?? randomUUID();
  const admissions = new RunAdmissionRegistry();
  router.post("/v1/commands/cancel", async ({ req, res, env }) => {
    const body = validate(
      commandBodySchema,
      await readJsonBody(req),
      "extension command cancellation",
    );
    if (
      body.workspaceGeneration !== generation ||
      resolve(body.workspaceRoot) !== resolve(env.workspaceRoot)
    )
      throw HttpError.conflict(
        ErrorCode.CONTEXT_STALE,
        "The command belongs to an earlier runtime or workspace.",
      );
    await admissions.cancel(body, env.workspaceRoot, (admission) => {
      deps.manager.cancel(admission.runId);
    });
    json(res, 202, { accepted: true });
  });
  router.get("/v1/commands/capabilities", async ({ res, query, env }) => {
    const expected = query.get("expectedWorkspaceRoot");
    if (expected !== null && resolve(expected) !== resolve(env.workspaceRoot))
      throw HttpError.conflict(ErrorCode.CONTEXT_STALE, "The command workspace changed.");
    const capability = await deps.status(env.workspaceRoot);
    json(res, 200, {
      schemaVersion: 1,
      workspaceRoot: env.workspaceRoot,
      workspaceGeneration: generation,
      ...capability,
      strictArgv: true,
      isolationRequired: true,
      approvalScope: "call",
    });
  });
  router.post("/v1/commands", async ({ req, res, env }) => {
    const body = validate(commandBodySchema, await readJsonBody(req), "extension command");
    if (
      body.workspaceGeneration !== generation ||
      resolve(body.workspaceRoot) !== resolve(env.workspaceRoot)
    )
      throw HttpError.conflict(
        ErrorCode.CONTEXT_STALE,
        "The runtime or workspace changed before command admission.",
      );
    const admission = await admissions.admit(body, env.workspaceRoot, async () => {
      // Qualify before submit: a refused command must not acquire a slot or evict replay.
      const capability = await deps.status(env.workspaceRoot);
      if (!capability.supported)
        throw new HttpError(
          503,
          envelope(
            ErrorCode.WORKSPACE_UNAVAILABLE,
            capability.reason ?? "Isolated extension commands are unavailable.",
            { retryable: false },
          ),
        );
      const runId = deps.newRunId?.() ?? `run_${randomUUID()}`;
      try {
        const admitted = deps.manager.submit({
          runId,
          messageId: `msg_${runId}`,
          userMessageId: body.userMessageId,
          sessionId: body.sessionId,
          provider: "extension-command",
          model: "command",
          conversationMode: "agent",
          permissionMode: "ask",
          isolated: true,
          requireIsolation: true,
          open: deps.open(body),
        });
        return {
          runId,
          streamUrl: `/v1/runs/${encodeURIComponent(runId)}/stream`,
          queuePosition: admitted.queuePosition,
        };
      } catch (error) {
        if (error instanceof SlotQueueFullError)
          throw new HttpError(
            429,
            envelope(
              ErrorCode.SLOT_QUEUE_FULL,
              "Too many runs are waiting. Let one finish before starting another command.",
              { retryable: true },
            ),
          );
        throw error;
      }
    });
    if (deps.manager.record(admission.runId) === null)
      throw HttpError.gone(
        ErrorCode.RUN_NOT_FOUND,
        "This invocation was already admitted and its replay expired. Review saved history before making a new invocation.",
      );
    json(res, 200, admission);
  });
}
