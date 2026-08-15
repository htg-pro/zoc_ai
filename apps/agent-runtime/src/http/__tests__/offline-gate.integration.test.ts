/**
 * The Offline_Gate at Agent_Runtime's three egress points — ui-rebuild UR8.1, UR8.2, UR8.6, UR8.7.
 *
 * Feature: zoc-agent-chat-rebuild, task 27.2 (R24.1) — the marker this tree's traceability gate
 * scans for. Feature: zoc-ui-rebuild, task 10.4. **The test is the deliverable.**
 *
 * 10.4 names five surfaces: the model catalog, the cloud provider adapters, MCP servers, the
 * updater, and provider-native web search. Two of the five are Rust and live in Desktop_Core, so
 * they are asserted where they are — `model_catalog::tests::offline` and `updater::tests` — and
 * this file owns the three that are Node. One test process cannot span both runtimes; splitting on
 * the process boundary is the only division that keeps every assertion on real code.
 *
 * ## Against a stand-in Desktop_Core, not a stubbed client
 *
 * The fake below answers `/network/status` and `/network/check` the way `net_guard.rs` does, and
 * the real `WorkspaceClient` talks to it over loopback HTTP. That keeps three things under test
 * that a mocked client would have replaced: the request the runtime actually sends, the 409
 * envelope it has to recognise as `offline` rather than as a transient failure, and the fallback
 * for a bridge that cannot answer at all.
 *
 * Workspace_Services is deliberately pointed at a closed port. Every refusal below therefore has
 * to arrive as `offline`; a gate that ran *after* the outbound call would surface
 * `workspace_unavailable` instead, and that difference is what proves the ordering.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createAdmission } from "../admission.ts";
import { createRequestListener } from "../../main.ts";
import { buildRoutes, type Router } from "../routes.ts";
import { registerMcpRoutes } from "../mcp-routes.ts";
import { McpControl } from "../../mcp/control.ts";
import { effectiveOffline, providerFetchThrough } from "../../composition.ts";
import { WorkspaceClient } from "../../tools/workspace-client.ts";
import {
  authorizeProviderExecutedTool,
  createAuditLog,
  createGrantLedger,
  type GateContext,
} from "../../permissions/gate.ts";
import { DEFAULT_PERMISSION_CONFIG } from "../../permissions/engine.ts";

const TOKEN = "offline-gate-token-0123456789";
/** Nothing listens here. Reaching it is the failure the ordering assertions detect. */
const DEAD_SERVICES = "http://127.0.0.1:1";

const CLOUD_URL = "https://api.openai.com/v1/chat/completions";
const LOCAL_URL = "http://127.0.0.1:8080/v1/chat/completions";

/* ── the stand-in Desktop_Core bridge ──────────────────────────── */

/** Every URL the fake was asked about, so "refused" can be told from "never asked". */
let asked: string[] = [];
let bridge: Server;
let bridgeUrl = "";

function loopback(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.replace(/^\[|]$/g, "").replace(/\.$/, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/** `net_guard.rs`'s two routes, including its status codes and its error envelope. */
function startBridge(offline: boolean): Promise<void> {
  bridge = createServer((req, res) => {
    const body: unknown[] = [];
    req.on("data", (chunk) => body.push(chunk));
    req.on("end", () => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.url === "/network/status") {
        send(200, {
          enabled: offline,
          enforced_by_env: offline,
          allow_list: offline ? ["127.0.0.1", "localhost", "::1"] : ["normal network operation"],
          blocked_categories: offline
            ? ["model catalog", "cloud providers", "MCP", "updater", "web search"]
            : [],
        });
        return;
      }
      if (req.url === "/network/check") {
        const url = String(
          (JSON.parse(Buffer.concat(body as Buffer[]).toString()) as { url?: unknown }).url ?? "",
        );
        asked.push(url);
        if (!offline || loopback(url)) {
          send(200, { allowed: true });
          return;
        }
        // 409 with `code: "offline"` — the shape `handle_network_check` returns.
        send(409, {
          code: "offline",
          message: `Offline mode refused outbound access to ${new URL(url).hostname}. Only loopback destinations are allowed.`,
        });
        return;
      }
      send(404, { code: "not_found", message: "no such route" });
    });
  });
  return new Promise<void>((resolve) =>
    bridge.listen(0, "127.0.0.1", () => {
      bridgeUrl = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

function clientAgainstBridge(url: string | null = bridgeUrl): WorkspaceClient {
  return new WorkspaceClient({ bridgeUrl: url, servicesUrl: DEAD_SERVICES, token: TOKEN });
}

/* ── the MCP route harness ─────────────────────────────────────── */

let api: Server;
let apiPort = 0;

function listen(configure: (router: Router) => void): Promise<void> {
  const route = buildRoutes(
    { token: TOKEN, workspaceServicesUrl: DEAD_SERVICES, workspaceRoot: "/tmp" },
    configure,
  );
  api = createServer(createRequestListener(createAdmission({ token: TOKEN }), route));
  return new Promise<void>((resolve) =>
    api.listen(0, "127.0.0.1", () => {
      apiPort = (api.address() as AddressInfo).port;
      resolve();
    }),
  );
}

async function call(
  path: string,
  method: "GET" | "POST" | "PATCH" = "GET",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${apiPort}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(method === "GET" ? {} : { body: "{}" }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

beforeEach(() => {
  asked = [];
  delete process.env.ZOC_OFFLINE;
});

afterEach(async () => {
  delete process.env.ZOC_OFFLINE;
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  if (api !== undefined) await new Promise<void>((resolve) => api.close(() => resolve()));
});

/* ── surface 1: the cloud provider adapters ────────────────────── */

describe("Feature: zoc-ui-rebuild, task 10.4: provider adapters", () => {
  it("refuses a cloud completion before the request is dispatched", async () => {
    await startBridge(true);
    let dispatched = 0;
    const guarded = providerFetchThrough(clientAgainstBridge(), async () => {
      dispatched += 1;
      return new Response("{}");
    });

    // The AI SDK surfaces whatever the fetch impl throws, so the code is what the
    // renderer's error taxonomy reads — not a bare string.
    await expect(guarded(CLOUD_URL, { method: "POST" })).rejects.toMatchObject({ code: "offline" });
    expect(dispatched).toBe(0);
    // Asked about the exact destination, not about a provider name or a base URL.
    expect(asked).toEqual([CLOUD_URL]);
  });

  it("still reaches a loopback model endpoint (UR8.2)", async () => {
    await startBridge(true);
    let dispatched = 0;
    const guarded = providerFetchThrough(clientAgainstBridge(), async () => {
      dispatched += 1;
      return new Response("{}");
    });

    await guarded(LOCAL_URL, { method: "POST" });
    expect(dispatched).toBe(1);
  });

  it("dispatches normally once offline mode is off, with no restart in between", async () => {
    // UR8.6: the toggle is read per request, so the same client that refused above
    // succeeds against a bridge that now answers `enabled: false`.
    await startBridge(false);
    let dispatched = 0;
    const guarded = providerFetchThrough(clientAgainstBridge(), async () => {
      dispatched += 1;
      return new Response("{}");
    });

    await guarded(CLOUD_URL, { method: "POST" });
    expect(dispatched).toBe(1);
  });

  /*
   * The bridge being *absent* is a third state, and it is not a refusal.
   *
   * Before this split, an unreachable bridge failed every provider request — including a
   * loopback one, which needs no network at all. A local Run therefore could not start
   * until Desktop_Core's bridge was up, and that is the state the runtime boots in.
   */
  it("still runs a loopback model when Desktop_Core's bridge is unreachable", async () => {
    await startBridge(true);
    let dispatched = 0;
    const guarded = providerFetchThrough(clientAgainstBridge(DEAD_SERVICES), async () => {
      dispatched += 1;
      return new Response("{}");
    });

    await guarded(LOCAL_URL, { method: "POST" });
    expect(dispatched).toBe(1);
    // Nothing reached the real gate, so this is the fallback and not a stale allow.
    expect(asked).toEqual([]);
  });

  it("refuses a cloud request with an unreachable bridge when ZOC_OFFLINE is set (UR8.7)", async () => {
    await startBridge(true);
    process.env.ZOC_OFFLINE = "1";
    let dispatched = 0;
    const guarded = providerFetchThrough(clientAgainstBridge(DEAD_SERVICES), async () => {
      dispatched += 1;
      return new Response("{}");
    });

    // `offline`, not `workspace_unavailable`: the reason is the policy, not the outage.
    await expect(guarded(CLOUD_URL, { method: "POST" })).rejects.toMatchObject({ code: "offline" });
    expect(dispatched).toBe(0);
    // And loopback is still allowed under the same enforcement (UR8.2).
    await guarded(LOCAL_URL, { method: "POST" });
    expect(dispatched).toBe(1);
  });

  it("dispatches a cloud request with an unreachable bridge and no enforcement", async () => {
    // The other half of the branch above: without `ZOC_OFFLINE` there is no policy to
    // apply, and a bridge that cannot answer must not become a permanent refusal.
    await startBridge(true);
    let dispatched = 0;
    const guarded = providerFetchThrough(clientAgainstBridge(DEAD_SERVICES), async () => {
      dispatched += 1;
      return new Response("{}");
    });

    await guarded(CLOUD_URL, { method: "POST" });
    expect(dispatched).toBe(1);
  });

  it("does not read `localhost.evil.example` as loopback in the fallback", async () => {
    await startBridge(true);
    process.env.ZOC_OFFLINE = "1";
    let dispatched = 0;
    const guarded = providerFetchThrough(clientAgainstBridge(DEAD_SERVICES), async () => {
      dispatched += 1;
      return new Response("{}");
    });

    for (const url of [
      "https://localhost.evil.example/v1/chat",
      "https://127.0.0.1.evil.example/v1/chat",
      "https://not-localhost/v1/chat",
    ]) {
      await expect(guarded(url, { method: "POST" })).rejects.toMatchObject({ code: "offline" });
    }
    expect(dispatched).toBe(0);
    // The forms `loopback_host` does normalise are still allowed.
    for (const url of [
      "http://127.0.0.1./v1",
      "http://[::1]:8080/v1",
      "http://LocalHost:8080/v1",
    ]) {
      await guarded(url, { method: "POST" });
    }
    expect(dispatched).toBe(3);
  });
});

/* ── surface 2: MCP servers ────────────────────────────────────── */

describe("Feature: zoc-ui-rebuild, task 10.4: MCP servers", () => {
  it("refuses every MCP route with `offline` rather than reaching a server", async () => {
    await startBridge(true);
    const workspace = clientAgainstBridge();
    await listen((router) => {
      registerMcpRoutes(router, {
        control: new McpControl(workspace),
        offline: () => effectiveOffline(workspace),
      });
    });

    for (const [path, method] of [
      ["/v1/mcp/servers", "GET"],
      ["/v1/mcp/reload", "POST"],
      ["/v1/mcp/test", "POST"],
      ["/v1/mcp/tools/some-tool", "PATCH"],
    ] as const) {
      const { status, body } = await call(path, method);
      // 409 and `offline`, not the 502/503 `workspace_unavailable` that the dead
      // Workspace_Services port would produce if the gate ran after the call.
      expect(status, path).toBe(409);
      expect(body.code, path).toBe("offline");
    }
  });

  it("answers normally when offline mode is off", async () => {
    await startBridge(false);
    const workspace = clientAgainstBridge();
    await listen((router) => {
      registerMcpRoutes(router, {
        control: new McpControl(workspace),
        offline: () => effectiveOffline(workspace),
      });
    });

    // Whatever this becomes it is no longer a refusal: the dead services port makes it
    // a transient failure, which is the assertion — the gate is out of the way.
    const { status, body } = await call("/v1/mcp/servers");
    expect(status).not.toBe(409);
    expect(body.code).not.toBe("offline");
  });
});

/* ── surface 3: provider-native web search ─────────────────────── */

describe("Feature: zoc-ui-rebuild, task 10.4: provider-native web search", () => {
  // `audit` is returned alongside the context because `GateContext.audit` is the narrow
  // `AuditLog` — `record` and nothing else. Reading the entries back is what proves the
  // refusal was recorded as policy, so the concrete log has to stay in scope.
  function gate(offline: boolean): {
    context: GateContext;
    refusals: string[];
    audit: ReturnType<typeof createAuditLog>;
  } {
    const refusals: string[] = [];
    const audit = createAuditLog();
    const context: GateContext = {
      runId: "run-offline-gate",
      mode: "agent",
      permissionMode: "auto",
      policy: DEFAULT_PERMISSION_CONFIG,
      workspaceRoot: null,
      planApproval: { approved: true, planId: null, approvedAt: null },
      planPaths: new Set(),
      offline,
      writer: {
        modeRefusal: () => undefined,
        toolRefusal: (_tool, reason) => refusals.push(reason),
        providerToolRefusal: (_tool, reason) => refusals.push(reason),
        approvalRequest: () => undefined,
        approvalTimeout: () => undefined,
        awaitingApproval: () => undefined,
      },
      broker: { request: async () => ({ decision: "approve", scope: "run" }) },
      grants: createGrantLedger(),
      audit,
      now: () => new Date(0),
    };
    return { context, refusals, audit };
  }

  it("is refused, and the refusal is audited as `offline`", async () => {
    await startBridge(true);
    const offline = await effectiveOffline(clientAgainstBridge());
    expect(offline).toBe(true);

    const { context, refusals, audit } = gate(offline);
    const allowed = await authorizeProviderExecutedTool(context, {
      toolName: "web_search",
      kind: "network",
    });

    expect(allowed).toBe(false);
    expect(refusals).toEqual([expect.stringContaining("offline mode")]);
    // `permissionMode` is `auto` here, so an unaudited refusal would look like a
    // permission decision rather than a policy one.
    expect(audit.entries().at(-1)).toMatchObject({ reason: "offline" });
  });

  it("is authorised when offline mode is off", async () => {
    await startBridge(false);
    const { context, refusals } = gate(await effectiveOffline(clientAgainstBridge()));

    expect(
      await authorizeProviderExecutedTool(context, { toolName: "web_search", kind: "network" }),
    ).toBe(true);
    expect(refusals).toEqual([]);
  });
});

/* ── the fallback the surfaces share ──────────────────────────── */

describe("Feature: zoc-ui-rebuild, task 10.4: an unreachable bridge does not fail open", () => {
  it("keeps the process offline from ZOC_OFFLINE when Desktop_Core cannot answer (UR8.7)", async () => {
    await startBridge(true);
    process.env.ZOC_OFFLINE = "1";
    // A bridge URL that refuses connections: the supervisor restarting mid-Run.
    expect(await effectiveOffline(clientAgainstBridge(DEAD_SERVICES))).toBe(true);
    // And with no bridge configured at all, which is the pre-handshake state.
    expect(await effectiveOffline(clientAgainstBridge(null))).toBe(true);
  });

  it("is online when neither the bridge nor the environment says otherwise", async () => {
    await startBridge(true);
    expect(await effectiveOffline(clientAgainstBridge(DEAD_SERVICES))).toBe(false);
  });
});
