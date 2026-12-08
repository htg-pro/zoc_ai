/** Feature: zoc-agent-chat-rebuild, R6.5, R16.1, task 21. Socket-free HTTP boundary fixtures. */
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { registerCommandRoutes, commandBodySchema } from "../command-routes.ts";
import { Router } from "../routes.ts";
import { RunManager } from "../../agent/run-driver.ts";
import { RunStore, SlotManager } from "../../agent/run-store.ts";
import type { RuntimeEnv } from "../../main.ts";

const body = {
  sessionId: "s1",
  userMessageId: "user1",
  idempotencyKey: "invoke1",
  workspaceRoot: "/repo",
  workspaceGeneration: "epoch",
  pluginId: "plugin",
  command: "node",
  args: ["test.js"],
  policy: {
    trust: "trusted",
    runMode: "ask",
    commandAllowlist: [],
    mcpAllowlist: [],
    networkAllowlist: [],
    protectDeletions: true,
    protectDotfiles: true,
    protectExternal: true,
  },
};
function fixture(supported = true) {
  const manager = new RunManager({
    store: new RunStore(),
    slots: new SlotManager(),
    isolate: async () => ({ isolated: true }),
    graceMs: 1,
  });
  const submit = vi.spyOn(manager, "submit");
  const status = vi.fn(async () => ({
    supported,
    reason: supported ? null : "sandbox unavailable",
  }));
  const open = vi.fn(() => () => new ReadableStream());
  const router = new Router();
  registerCommandRoutes(router, {
    manager,
    status,
    open,
    generation: "epoch",
    newRunId: () => "run_command",
  });
  const invoke = async (value: unknown, path = "/v1/commands") => {
    const match = router.match("POST", path);
    if (typeof match === "number") throw new Error("route missing");
    let result: unknown;
    await match.route.handler({
      req: Readable.from([Buffer.from(JSON.stringify(value))]) as IncomingMessage,
      res: {
        writeHead: vi.fn(),
        end: (text: string) => {
          result = JSON.parse(text);
        },
      } as unknown as ServerResponse,
      params: {},
      query: new URLSearchParams(),
      env: { workspaceRoot: "/repo" } as RuntimeEnv,
    });
    return result;
  };
  return { manager, submit, status, open, invoke };
}
it("missing native isolation refuses before run admission or stream creation", async () => {
  const h = fixture(false);
  await expect(h.invoke(body)).rejects.toMatchObject({ status: 503 });
  expect(h.submit).not.toHaveBeenCalled();
  expect(h.open).not.toHaveBeenCalled();
});
it("stale launch and foreign workspace refuse before preflight or admission", async () => {
  const h = fixture();
  for (const input of [
    { ...body, workspaceGeneration: "old" },
    { ...body, workspaceRoot: "/foreign" },
  ])
    await expect(h.invoke(input)).rejects.toMatchObject({ status: 409 });
  expect(h.status).not.toHaveBeenCalled();
  expect(h.submit).not.toHaveBeenCalled();
});
it("uncertain concurrent retries share one isolated canonical run", async () => {
  const h = fixture();
  const [first, second] = await Promise.all([h.invoke(body), h.invoke(body)]);
  expect(first).toEqual(second);
  expect(h.submit).toHaveBeenCalledOnce();
  expect(h.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "extension-command",
      isolated: true,
      requireIsolation: true,
    }),
  );
  await expect(h.invoke({ ...body, args: ["different.js"] })).rejects.toMatchObject({
    status: 409,
  });
  h.manager.cancel("run_command");
});
it("refuses strings, shell control fields, malformed argv and unbounded duration", () => {
  for (const input of [
    "node test.js",
    { ...body, args: "test.js" },
    { ...body, shell: true },
    { ...body, args: ["\0"] },
    { ...body, timeoutMs: 900_001 },
  ])
    expect(commandBodySchema.safeParse(input).success).toBe(false);
});

it("cancellation before a delayed request creates a tombstone rather than admitting later", async () => {
  const h = fixture();
  expect(await h.invoke(body, "/v1/commands/cancel")).toEqual({ accepted: true });
  await expect(h.invoke(body)).rejects.toMatchObject({
    status: 409,
    envelope: { code: "run_cancelled" },
  });
  expect(h.submit).not.toHaveBeenCalled();
  await expect(
    h.invoke({ ...body, args: ["other.js"] }, "/v1/commands/cancel"),
  ).rejects.toMatchObject({ status: 409 });
});

it("cancels the exact invocation when its admission response was lost", async () => {
  const h = fixture();
  await h.invoke(body);
  await h.invoke(body, "/v1/commands/cancel");
  expect(h.manager.record("run_command")?.abort.signal.aborted).toBe(true);
  await expect(h.invoke(body)).rejects.toMatchObject({ status: 409 });
});
