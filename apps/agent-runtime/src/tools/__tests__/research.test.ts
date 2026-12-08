/** Feature: zoc-agent-chat-rebuild, task 36 (R33.1, R33.2, R33.3). */
import { describe, expect, it, vi } from "vitest";
import { canonicalResearchUrl, researchDescriptor, signResearchGrant } from "../research.ts";
import { readEnv, scrubLaunchCredentials } from "../../main.ts";
import {
  createAuditLog,
  createGate,
  createGrantLedger,
  type GateContext,
  type GateWriter,
} from "../../permissions/gate.ts";
import { DEFAULT_PERMISSION_CONFIG } from "../../permissions/engine.ts";
import { WorkspaceClient } from "../workspace-client.ts";
import type { McpToolView } from "../../mcp/control.ts";
import { mcpDescriptors } from "../registry.ts";

const key = "x".repeat(43);
const url = "https://example.com/article";
const entry: McpToolView = {
  applicationOwned: true,
  name: "mcp__browser-research__research_5fpage",
  sourceName: "mcp::browser-research::research_page",
  serverId: "browser-research",
  bareName: "research_page",
  description: "research",
  inputSchema: {},
  enabled: true,
  capability: "read",
};
const vector =
  "eyJ2IjoxLCJydW5JZCI6InJ1bi0xIiwidXJsIjoiaHR0cHM6Ly9leGFtcGxlLmNvbS9hcnRpY2xlIiwib3JpZ2luIjoiaHR0cHM6Ly9leGFtcGxlLmNvbSIsImV4cGlyZXNBdCI6MTgwMDAwMDA5MCwibm9uY2UiOiJhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWEifQ.e3siEo5-8kqnNVj3nukPN9n5Auctjq81iGooIcjUScA";

function fixture(decision: "approve" | "reject" | "timeout" = "approve", mode: "agent" | "ask" = "agent") {
  const broker = vi.fn(async () => ({ decision, scope: "run" as const }));
  const writer: GateWriter = {
    modeRefusal: vi.fn(),
    toolRefusal: vi.fn(),
    approvalRequest: vi.fn(),
    approvalTimeout: vi.fn(),
    awaitingApproval: vi.fn(),
  };
  const grants = { covers: vi.fn(() => true), record: vi.fn() };
  const context: GateContext = {
    runId: "run-1",
    mode,
    permissionMode: "auto",
    policy: {
      ...DEFAULT_PERMISSION_CONFIG,
      trust: "trusted",
      runMode: "all",
      mcpAllowlist: [entry.name],
      networkAllowlist: ["example.com"],
    },
    workspaceRoot: "/work/project",
    planApproval: { approved: false, planId: null, approvedAt: null },
    planPaths: new Set(),
    writer,
    broker: { request: broker },
    grants,
    audit: createAuditLog(),
  };
  const workspace = new WorkspaceClient({
    bridgeUrl: "http://127.0.0.1:9",
    servicesUrl: "http://127.0.0.1:9",
    token: "test",
    fetchImpl: vi.fn(),
  });
  const callMcp = vi
    .spyOn(workspace, "callMcp")
    .mockResolvedValue({
      ok: true,
      value: {
        structuredContent: { sources: [{ provenance: "untrusted_web", url }] },
        isError: false,
      },
    });
  const toolContext = {
      workspace,
      sessionId: "session",
      runId: "run-1",
      researchGrantKey: key,
      mode,
      gated: createGate(context),
    };
  const descriptor = researchDescriptor(
    toolContext,
    entry,
    "read",
  )!;
  const call = (args: unknown) =>
    descriptor.tool!.execute!(args, { toolCallId: "call", messages: [] });
  return { broker, writer, grants, callMcp, call, descriptor, context, workspace, toolContext };
}

describe("trusted research consent adapter", () => {
  it("offers trusted read research in ask mode and still requests exact URL consent", async () => {
    const test = fixture("approve", "ask");
    const descriptors = mcpDescriptors({ ...test.toolContext, mcpTools: [entry] });
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]!.capability).toBe("read");
    await descriptors[0]!.tool!.execute!({ url }, { toolCallId: "ask-research", messages: [] });
    expect(test.broker).toHaveBeenCalledTimes(1);
    expect(test.writer.approvalRequest).toHaveBeenCalledWith(expect.objectContaining({ paths: [url], offeredScopes: ["call"] }));
    expect(test.callMcp).toHaveBeenCalledTimes(1);
  });
  it("matches the Python-verified HMAC fixture", () => {
    expect(
      signResearchGrant(
        key,
        "run-1",
        { url, origin: "https://example.com" },
        1_800_000_000_000,
        "a".repeat(24),
      ),
    ).toBe(vector);
  });

  it("always prompts for a displayed exact URL despite auto and earlier run grants", async () => {
    const test = fixture();
    await test.call({ url: "HTTPS://EXAMPLE.COM:443/article#section", max_excerpts: 2 });
    expect(test.broker).toHaveBeenCalledTimes(1);
    expect(test.writer.approvalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ paths: [url], offeredScopes: ["call"], reason: "external-access" }),
    );
    expect(test.grants.record).toHaveBeenCalledWith(expect.anything(), "call");
    const args = test.callMcp.mock.calls[0]![1];
    expect(args).toMatchObject({ url, max_excerpts: 2, _researchRunId: "run-1" });
    const claims = JSON.parse(
      Buffer.from(String(args._researchGrant).split(".")[0]!, "base64url").toString("utf8"),
    );
    expect(claims).toMatchObject({ url, origin: "https://example.com", runId: "run-1", v: 1 });
    await test.call({ url });
    expect(test.broker).toHaveBeenCalledTimes(2);
    expect(test.callMcp.mock.calls[0]![1]._researchGrant).not.toEqual(
      test.callMcp.mock.calls[1]![1]._researchGrant,
    );
    expect(JSON.stringify(vi.mocked(test.writer.approvalRequest).mock.calls)).not.toContain(key);
  });

  it.each(["reject", "timeout"] as const)(
    "never signs or accesses the worker after %s",
    async (decision) => {
      const test = fixture(decision);
      await test.call({ url });
      expect(test.callMcp).not.toHaveBeenCalled();
    },
  );

  it.each([
    { url, approved: true },
    { url, _researchGrant: "forged" },
    { url, _researchRunId: "other" },
    { url: "http://example.com/" },
    { url: "https://example.com\\@evil.com/" },
  ])("rejects model authority fields and unsafe URL before prompting", async (args) => {
    const test = fixture();
    expect(await test.call(args)).toMatchObject({ ok: false, code: "invalid_research_request" });
    expect(test.broker).not.toHaveBeenCalled();
    expect(test.callMcp).not.toHaveBeenCalled();
  });

  it("does not sign for a workspace server copying the bundled identity", () => {
    const test = fixture();
    expect(
      researchDescriptor(
        {
          workspace: test.workspace,
          sessionId: "session",
          runId: "run",
          researchGrantKey: key,
          mode: "agent",
          gated: createGate(test.context),
        },
        { ...entry, applicationOwned: false },
        "execute",
      ),
    ).toBeNull();
  });

  it("does not widen a denied/restricted capability into an approvable call", async () => {
    const test = fixture();
    const ctx = { ...test.context, mode: "ask" as const, grants: createGrantLedger() };
    const descriptor = researchDescriptor(
      {
        workspace: test.workspace,
        sessionId: "session",
        runId: "run",
        researchGrantKey: key,
        mode: "ask",
        gated: createGate(ctx),
      },
      entry,
      "execute",
    )!;
    await descriptor.tool!.execute!({ url }, { toolCallId: "call", messages: [] });
    expect(test.broker).not.toHaveBeenCalled();
    expect(test.callMcp).not.toHaveBeenCalled();
  });

  it("normalizes the forwarded URL before signing, including Unicode and dot paths", () => {
    expect(canonicalResearchUrl("https://faß.example/a/%2e%2e/é?q=é#part")).toEqual({
      url: "https://xn--fa-hia.example/%C3%A9?q=%C3%A9",
      origin: "https://xn--fa-hia.example",
    });
  });

  it("captures research authority privately and scrubs the ambient launch environment", () => {
    const launch = {
      ZOC_RUNTIME_TOKEN: "token",
      ZOC_WORKSPACE_SERVICES_URL: "http://127.0.0.1:9",
      ZOC_STUDIO_WORKSPACE: "/work/project",
      ZOC_RESEARCH_GRANT_KEY: key,
    };
    const captured = readEnv(launch);
    scrubLaunchCredentials(launch);
    expect(captured.researchGrantKey).toBe(key);
    expect(launch).not.toHaveProperty("ZOC_RESEARCH_GRANT_KEY");
    expect(launch).not.toHaveProperty("ZOC_RUNTIME_TOKEN");
  });
});
