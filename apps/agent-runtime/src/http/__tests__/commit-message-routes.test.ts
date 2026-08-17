/**
 * `[Guard]` The commit-message route over real HTTP — ui-rebuild UR10.2, UR10.3,
 * task 11.8.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.3, R6.2).
 *
 * Driven through the router and a socket, like the other route guards, because what
 * this endpoint promises is a set of HTTP facts. The one that matters most is the
 * distinction between failures: a missing key must still arrive as
 * `no_key_configured` and not be flattened into `commit_message_failed`, or the
 * panel tells the user to retry a generation that will never succeed until they
 * open Settings.
 *
 * The other half is R14.1 applied to a text box: every failure path here must leave
 * what the user typed alone, which at the protocol level means *no* 2xx carrying an
 * empty message. That is the case the last test covers, and it is a real one — a
 * model that answers with whitespace is not an exotic input.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createAdmission } from "../admission.ts";
import { createRequestListener } from "../../main.ts";
import { buildRoutes } from "../routes.ts";
import { ErrorCode, HttpError } from "../errors.ts";
import {
  registerCommitMessageRoutes,
  type CommitMessageRequest,
  type CommitMessageResult,
} from "../commit-message-routes.ts";

const TOKEN = "commit-token-0123456789abcdef";

let server: Server;
let port = 0;
let generate: (request: CommitMessageRequest) => Promise<CommitMessageResult>;
let seen: CommitMessageRequest[];

const succeeds = (result: Partial<CommitMessageResult> = {}) =>
  vi.fn(async (request: CommitMessageRequest) => {
    seen.push(request);
    return {
      message: "Add a flag\n\nBecause the caller needed one.",
      model: "gpt-4o-mini",
      durationMs: 812,
      ...result,
    };
  });

beforeEach(async () => {
  seen = [];
  generate = succeeds();

  const route = buildRoutes(
    { token: TOKEN, workspaceServicesUrl: "http://127.0.0.1:1", workspaceRoot: "/tmp" },
    (router) => registerCommitMessageRoutes(router, { generate: (r) => generate(r) }),
  );

  server = createServer(createRequestListener(createAdmission({ token: TOKEN }), route));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

async function post(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/commit-message`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

const request = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  diff: "@@ -1 +1 @@\n-old\n+new",
  branch: "main",
  provider: "openai",
  model: "gpt-4o",
  ...over,
});

describe("[Guard] POST /v1/commit-message (UR10.3)", () => {
  it("returns the message with the model that wrote it and how long it took", async () => {
    const { status, body } = await post(request());

    expect(status).toBe(200);
    expect(body).toEqual({
      message: "Add a flag\n\nBecause the caller needed one.",
      model: "gpt-4o-mini",
      durationMs: 812,
    });
    // The Session's model reaches the generator as the routing *input*: the route
    // must not resolve a model itself, or the policy has a second, unaudited caller.
    expect(seen).toHaveLength(1);
    expect(seen[0]?.provider).toBe("openai");
    expect(seen[0]?.modelId).toBe("gpt-4o");
    expect(seen[0]?.diff).toContain("+new");
    expect(seen[0]?.branch).toBe("main");
  });

  it("treats an absent branch as no branch rather than a validation error", async () => {
    const { status } = await post(request({ branch: undefined }));

    expect(status).toBe(200);
    expect(seen[0]?.branch).toBeNull();
  });

  it("refuses a whitespace-only diff before spending a model call", async () => {
    const { status, body } = await post(request({ diff: "  \n\t " }));

    expect(status).toBe(400);
    expect(body.code).toBe("invalid_request");
    expect(seen).toEqual([]);
  });

  it("rejects an unknown field rather than ignoring it", async () => {
    // 422, not the 400 above: a body that fails the schema and a body that is
    // schema-valid but has nothing to describe are different mistakes.
    const { status, body } = await post(request({ path: "/repo" }));

    expect(status).toBe(422);
    expect(body.code).toBe("invalid_request");
    expect(seen).toEqual([]);
  });

  // ui-rebuild UR10.4, task 11.9. The pin is the user's correction of the policy, so
  // the route's only job is to carry it whole: a `ModelRef`, not a model id, because
  // the policy decides whether it may be honoured by comparing providers.
  it("carries the Session's pin to the generator as a whole model reference (UR10.4)", async () => {
    const { status } = await post(
      request({ pin: { provider: "anthropic", modelId: "claude-haiku-4-5" } }),
    );

    expect(status).toBe(200);
    expect(seen[0]?.pin).toEqual({ provider: "anthropic", modelId: "claude-haiku-4-5" });
  });

  it("omits the pin entirely when the Session has none, rather than sending the selection twice", async () => {
    const { status } = await post(request());

    expect(status).toBe(200);
    // Absent, not `{provider, modelId}` copied from the selection: a pin that echoes the
    // selection would read as "the user chose this" and suppress the policy silently.
    expect(seen[0]).not.toHaveProperty("pin");
  });

  it("refuses a pin that names a model id and nothing else", async () => {
    // Nested `strictObject`: half a reference cannot be routed, and defaulting the
    // provider to the selection's would honour a pin the user did not write.
    const { status } = await post(request({ pin: { modelId: "claude-haiku-4-5" } }));

    expect(status).toBe(422);
    expect(seen).toEqual([]);
  });

  it("passes a missing key through as no_key_configured, not as a generation failure", async () => {
    generate = vi.fn(async () => {
      throw HttpError.badRequest(ErrorCode.NO_KEY_CONFIGURED, "Add a key in Settings.");
    });

    const { status, body } = await post(request());

    expect(status).toBe(400);
    expect(body.code).toBe("no_key_configured");
  });

  it("answers 502 commit_message_failed when the provider call throws", async () => {
    generate = vi.fn(async () => {
      throw new Error("upstream 503");
    });

    const { status, body } = await post(request());

    expect(status).toBe(502);
    expect(body.code).toBe("commit_message_failed");
    expect(body.retryable).toBe(true);
    // The failure says the box is untouched, and carries no candidate text of its
    // own: `message` here is error copy, and a 502 is never a generation.
    expect(body.message).toMatch(/unchanged/);
  });

  it("treats an empty answer as a failure rather than erasing what was typed (R14.1)", async () => {
    generate = succeeds({ message: "" });

    const { status, body } = await post(request());

    expect(status).toBe(502);
    expect(body.code).toBe("commit_message_failed");
  });
});
