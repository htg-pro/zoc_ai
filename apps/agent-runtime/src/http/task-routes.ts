/** Feature: zoc-agent-chat-rebuild, task 21, R16.1, R25.1, R25.6. */
import { resolve } from "node:path";
import { z } from "zod";
import type { TaskCoordinator } from "../agent/task-coordinator.ts";
import { ErrorCode, HttpError } from "./errors.ts";
import { json, type Router } from "./routes.ts";
import { readJsonBody, validate } from "./validate.ts";

export const taskCreateSchema = z
  .strictObject({
    expectedRevision: z.number().int().nonnegative(),
    title: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(20000),
    workflow: z.enum(["bugfix", "refactor", "docs", "testing", "research"]),
    access: z.enum(["read", "write"]).default("read"),
    staged: z.boolean().nullish(),
    model: z.strictObject({
      provider: z.string().min(1).max(128),
      modelId: z.string().min(1).max(256),
      baseUrl: z.string().max(2048).nullish(),
    }),
    budget: z
      .strictObject({
        maxIterations: z.number().int().min(1).max(8).default(1),
        maxSteps: z.number().int().min(1).max(100).default(24),
        maxTokens: z.number().int().min(128).max(200000).default(32000),
        maxElapsedMs: z.number().int().min(1000).max(3600000).default(600000),
        commandResources: z
          .strictObject({
            cpuPercent: z.number().int().min(1).max(800),
            memoryMiB: z.number().int().min(64).max(65536),
            maxProcesses: z.number().int().min(8).max(512),
          })
          .nullish(),
      })
      .default({ maxIterations: 1, maxSteps: 24, maxTokens: 32000, maxElapsedMs: 600000 }),
    verificationPrompt: z.string().trim().min(1).max(8000),
    dueAt: z.string().datetime({ offset: true }).nullish(),
  })
  .refine((task) => task.access === "write" || task.budget.commandResources == null, {
    path: ["budget", "commandResources"],
    message: "Command resource limits require a writing task.",
  })
  .refine((task) => !task.staged || (task.access === "write" && task.budget.maxSteps >= 4), {
    path: ["staged"],
    message: "Staged execution requires a writing task with at least four steps.",
  });
export const taskActionSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  action: z.enum(["start", "resume", "continue", "pause", "cancel", "complete"]),
  expectedCheckpointHash: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullish(),
  acknowledgedCheckpointHash: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullish(),
});

export function registerTaskRoutes(router: Router, coordinator: TaskCoordinator): void {
  const scope = (query: URLSearchParams, root: string): void => {
    const expected = query.get("expectedWorkspaceRoot");
    if (expected !== null && resolve(expected) !== resolve(root))
      throw HttpError.conflict(
        ErrorCode.WORKSPACE_UNAVAILABLE,
        "The task request belongs to another workspace.",
      );
  };
  router.get("/v1/sessions/:sessionId/tasks", async ({ res, params, query, env }) => {
    scope(query, env.workspaceRoot);
    json(res, 200, await coordinator.board(params.sessionId!));
  });
  router.get("/v1/sessions/:sessionId/tasks/command-resources", async ({ res, query, env }) => {
    scope(query, env.workspaceRoot);
    json(res, 200, await coordinator.commandResourceStatus());
  });
  router.post("/v1/sessions/:sessionId/tasks", async ({ req, res, params, query, env }) => {
    scope(query, env.workspaceRoot);
    json(
      res,
      200,
      await coordinator.create(
        params.sessionId!,
        validate(taskCreateSchema, await readJsonBody(req), "task definition"),
      ),
    );
  });
  router.post(
    "/v1/sessions/:sessionId/tasks/:id/actions",
    async ({ req, res, params, query, env }) => {
      scope(query, env.workspaceRoot);
      json(
        res,
        200,
        await coordinator.action(
          params.sessionId!,
          params.id!,
          validate(taskActionSchema, await readJsonBody(req), "task action"),
        ),
      );
    },
  );
}
