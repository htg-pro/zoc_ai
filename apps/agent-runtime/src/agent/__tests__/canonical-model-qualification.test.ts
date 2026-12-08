/** Feature: zoc-agent-chat-rebuild, task 21, R5.1, R16.1, R25.1. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRuntimeRoutes } from "../../composition.ts";
import { registerApiRoutes } from "../../http/api.ts";
import type { ApiDeps } from "../../http/api.ts";
import { runBodySchema } from "../../http/run-routes.ts";
import { SlotManager } from "../run-store.ts";
import { WorkspaceClient } from "../../tools/workspace-client.ts";
import type { TranscriptSnapshot } from "@zoc-studio/shared-types";
import {
  endpointProviderKeyName,
  legacyProviderKeyName,
} from "@zoc-studio/shared-types/provider-endpoints";
import type { ModelRoutingPolicy } from "../../providers/registry.ts";

vi.mock("../../http/api.ts", async (original) => {
  const module = await original<typeof import("../../http/api.ts")>();
  return { ...module, registerApiRoutes: vi.fn(module.registerApiRoutes) };
});

const selected = {
  provider: "local-llamacpp",
  modelId: "local:parser",
  baseUrl: "http://127.0.0.1:12345/v1",
};
const ready = {
  state: "ready",
  running: true,
  inference_verified: true,
  loaded_model_id: selected.modelId,
  base_url: "http://127.0.0.1:12345",
};
const coordinators: NonNullable<ApiDeps["tasks"]>[] = [];
afterEach(() => {
  for (const coordinator of coordinators.splice(0)) coordinator.dispose();
});

function fixture() {
  let status: unknown = { resident_models: [ready] };
  const qualify = vi.fn(async () => ({ ok: true as const, value: status }));
  const fetch = vi.fn(async () => new Response("{}"));
  const workspace = {
    offlineStatus: vi.fn(async () => ({ ok: true, value: { enabled: false } })),
    dueTaskSessions: vi.fn(async () => ({ ok: true, value: { sessions: [] } })),
    isolateRun: vi.fn(async () => ({ ok: true, value: { isolated: false } })),
    readyLocalModels: qualify,
  } as unknown as WorkspaceClient;
  buildRuntimeRoutes({
    env: { token: "test", workspaceRoot: "/workspace", workspaceServicesUrl: "http://127.0.0.1" },
    workspace,
    slots: new SlotManager({ capacity: 1 }),
    providerFetchImpl: fetch,
  });
  const deps = vi.mocked(registerApiRoutes).mock.calls.at(-1)![1];
  coordinators.push(deps.tasks!);
  return {
    ...deps.runs,
    qualify,
    fetch,
    workspace,
    setStatus: (value: unknown) => {
      status = { resident_models: value === null ? [] : [value] };
    },
  };
}

const request = () =>
  runBodySchema.parse({
    sessionId: "s",
    userMessageId: "user",
    idempotencyKey: "chat-1",
    prompt: "inspect",
    mode: "ask",
    permissionMode: "ask",
    workspaceRoot: "/workspace",
    modelRef: selected,
  });

describe("canonical local chat model qualification without sockets", () => {
  it("rejects an unavailable native authority even when a compatibility file says ready", async () => {
    const f = fixture();
    const fs = await import("node:fs/promises");
    const path = await fs.mkdtemp("/tmp/zoc-model-status-");
    const descriptor = path + "/status.json";
    try {
      await fs.writeFile(descriptor, JSON.stringify({ resident_models: [ready] }));
      vi.stubEnv("ZOC_STUDIO_LLAMACPP_STATE_PATH", descriptor);
      vi.mocked(f.workspace.readyLocalModels).mockResolvedValueOnce({
        ok: false,
        code: "workspace_unavailable",
        message: "Bridge absent",
        retryable: true,
      });
      await expect(f.plan(request())).rejects.toMatchObject({
        envelope: { code: "local_model_supervisor_unavailable" },
      });
      f.setStatus(null);
      await expect(f.plan(request())).rejects.toMatchObject({
        envelope: { code: "local_model_unavailable" },
      });
      expect(f.fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(path, { recursive: true, force: true });
    }
  });
  it("refuses to open an isolated chat against a newly selected workspace", async () => {
    const f = fixture();
    vi.mocked(f.workspace.isolateRun).mockResolvedValueOnce({
      ok: false,
      code: "workspace_changed",
      message: "The selected workspace changed before isolation.",
      retryable: false,
    });
    const open = vi.fn(() => new ReadableStream({ start: (controller) => controller.close() }));
    const admitted = f.manager.submit({
      runId: "switched",
      messageId: "msg-switched",
      sessionId: "s",
      provider: selected.provider,
      model: selected.modelId,
      conversationMode: "agent",
      permissionMode: "ask",
      isolated: true,
      open,
    });
    expect(await admitted.driver.settled).toBe("failed");
    expect(f.workspace.isolateRun).toHaveBeenCalledWith("switched", "/workspace");
    expect(open).not.toHaveBeenCalled();
    expect(admitted.driver.record.ring.snapshot().at(-1)?.chunk).toMatchObject({
      data: { state: "failed", code: "workspace_changed" },
    });
  });

  it("rejects absent or switched identity before admission or workspace discovery", async () => {
    const f = fixture();
    f.setStatus({ ...ready, loaded_model_id: "local:other" });
    await expect(f.plan(request())).rejects.toMatchObject({
      envelope: { code: "local_model_unavailable" },
    });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.workspace.offlineStatus).not.toHaveBeenCalled();
  });

  it("rechecks a queued run after its inference slot becomes available", async () => {
    const f = fixture();
    let closeBlocker!: () => void;
    const blocker = f.manager.submit({
      runId: "blocker",
      messageId: "msg-blocker",
      sessionId: "busy",
      provider: "local-llamacpp",
      model: "local:busy",
      conversationMode: "ask",
      permissionMode: "ask",
      open: () =>
        new ReadableStream({
          start(controller) {
            closeBlocker = () => controller.close();
          },
        }),
    });
    await vi.waitFor(() => expect(blocker.driver.record.phase).toBe("running"));
    const plan = await f.plan(request());
    const queued = f.manager.submit({
      runId: "queued",
      messageId: "msg-queued",
      sessionId: "s",
      provider: plan.provider,
      model: plan.model,
      conversationMode: "ask",
      permissionMode: "ask",
      open: plan.open,
    });
    expect(queued.driver.record.phase).toBe("queued");
    f.setStatus({ ...ready, loaded_model_id: "local:reused-port" });
    f.manager.cancel("blocker");
    await blocker.driver.settled;
    expect(queued.driver.record.phase).toBe("queued");
    expect(f.manager.slots.activeCount).toBe(1);
    closeBlocker();
    await blocker.driver.inferenceDrained;
    await queued.driver.settled;
    expect(queued.driver.record.phase).toBe("failed");
    expect(f.qualify).toHaveBeenCalledTimes(2);
    expect(f.fetch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.manager.slots.activeCount).toBe(0));
  });
});

const custom = {
  provider: "custom-fixture",
  modelId: "fixture-model",
  baseUrl: "https://inference.invalid/tenant/v1",
};

async function cloudFixture(routingPolicy?: ModelRoutingPolicy) {
  const workspace = new WorkspaceClient({ bridgeUrl: null, servicesUrl: null, token: "test" });
  const snapshot: TranscriptSnapshot = {
    schemaVersion: 1,
    revision: 0,
    messages: [],
    runJournal: [],
    checkpoints: [],
    recovery: null,
  };
  const offline = vi.spyOn(workspace, "offlineStatus").mockResolvedValue({
    ok: true,
    value: { enabled: false, enforced_by_env: false, allow_list: [], blocked_categories: [] },
  });
  const network = vi.spyOn(workspace, "checkNetwork").mockResolvedValue({
    ok: true,
    value: { allowed: true },
  });
  vi.spyOn(workspace, "transcriptSnapshot").mockImplementation(async () => ({
    ok: true,
    value: structuredClone(snapshot),
  }));
  vi.spyOn(workspace, "transcriptOperations").mockImplementation(async (_session, request) => {
    for (const operation of request.operations) {
      if (operation.type === "append-message") snapshot.messages.push(operation.message);
      if (operation.type === "update-message") {
        const message = snapshot.messages.find((entry) => entry.id === operation.messageId);
        if (message) Object.assign(message, operation.patch);
      }
      if (operation.type === "append-run-event") snapshot.runJournal.push(operation.event);
    }
    snapshot.revision++;
    return { ok: true, value: structuredClone(snapshot) };
  });
  const values = new Map([
    [await endpointProviderKeyName(custom.provider, custom.baseUrl), "fixture-scoped-key"],
    [legacyProviderKeyName(custom.provider), "legacy-unbound-key"],
    [legacyProviderKeyName("openai"), "shipped-key"],
  ]);
  const get = vi.fn(async (name: string) => values.get(name) ?? null);
  const dispatch = vi.fn<typeof globalThis.fetch>(async () => {
    const data = {
      id: "fixture-1",
      object: "chat.completion.chunk",
      created: 1,
      model: custom.modelId,
    };
    return new Response(
      [`data: ${JSON.stringify({
        ...data,
        choices: [{ index: 0, delta: { role: "assistant", content: "Fixture answer" }, finish_reason: null }],
      })}\n\n`, `data: ${JSON.stringify({
        ...data,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      })}\n\n`, "data: [DONE]\n\n"].join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  buildRuntimeRoutes({
    env: { token: "test", workspaceRoot: "/workspace", workspaceServicesUrl: "http://127.0.0.1" },
    workspace,
    providerFetchImpl: dispatch,
    secretSource: { get },
    routingPolicy,
  });
  const deps = vi.mocked(registerApiRoutes).mock.calls.at(-1)![1];
  coordinators.push(deps.tasks!);
  return { ...deps.runs, dispatch, network, offline, get, values, snapshot };
}

describe("canonical cloud chat destination", () => {
  it("streams through the configured endpoint with its own key and durable output", async () => {
    const f = await cloudFixture();
    const plan = await f.plan({ ...request(), modelRef: { ...custom, baseUrl: custom.baseUrl + "/" } });
    const run = f.manager.submit({
      runId: "custom-run",
      messageId: "custom-message",
      sessionId: "s",
      provider: plan.provider,
      model: plan.model,
      conversationMode: "ask",
      permissionMode: "ask",
      open: plan.open,
    });
    expect(await run.driver.settled).toBe("completed");
    const url = custom.baseUrl + "/chat/completions";
    expect(f.network.mock.calls).toEqual([[url, true]]);
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    const [target, init] = f.dispatch.mock.calls[0]!;
    expect(target).toBe(url);
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-scoped-key");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: custom.modelId, stream: true });
    expect(JSON.stringify(f.snapshot.messages)).toContain("Fixture answer");
  });

  it("cannot reuse a built-in or custom credential at a different host or path", async () => {
    const f = await cloudFixture();
    for (const modelRef of [
      { ...custom, baseUrl: "https://inference.invalid/other/v1" },
      { ...custom, baseUrl: "https://other.invalid/tenant/v1" },
      { ...custom, provider: "openai" },
    ]) {
      await expect(f.plan({ ...request(), modelRef })).rejects.toMatchObject({
        envelope: { code: "no_key_configured" },
      });
    }
    expect(f.get).not.toHaveBeenCalledWith(legacyProviderKeyName("openai"));
    expect(f.get).not.toHaveBeenCalledWith(legacyProviderKeyName(custom.provider));
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("rejects unsafe or unsupported destinations and denies cloud admission offline", async () => {
    const f = await cloudFixture();
    for (const [modelRef, code] of [
      [{ ...custom, provider: "unknown-provider" }, "model_not_found"],
      [{ ...custom, baseUrl: "https://user:pass@inference.invalid/v1" }, "invalid_request"],
      [{ ...custom, baseUrl: "http://inference.invalid/v1" }, "invalid_request"],
    ] as const) {
      await expect(f.plan({ ...request(), modelRef })).rejects.toMatchObject({ envelope: { code } });
    }
    f.offline.mockResolvedValue({
      ok: true,
      value: { enabled: true, enforced_by_env: false, allow_list: [], blocked_categories: [] },
    });
    await expect(f.plan({
      ...request(), modelRef: { ...custom, baseUrl: "http://127.0.0.1:41113/v1" },
    })).rejects.toMatchObject({ envelope: { code: "offline" } });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("does not select a fallback at a different destination", async () => {
    const f = await cloudFixture({
      chain: [
        { provider: "openai", modelId: "gpt-4o" },
        { ...custom, modelId: "other", baseUrl: "https://other.invalid/v1" },
        { ...custom, modelId: "same-endpoint" },
      ],
    });
    const plan = await f.plan({ ...request(), modelRef: custom });
    expect(plan).toMatchObject({ provider: custom.provider, model: "same-endpoint" });
    expect(f.get.mock.calls).toEqual([[await endpointProviderKeyName(custom.provider, custom.baseUrl)]]);
  });

  it.each(["vault cleared", "offline at dispatch"])("refuses dispatch when %s", async (failure) => {
    const f = await cloudFixture();
    const plan = await f.plan({ ...request(), modelRef: custom });
    if (failure === "vault cleared") f.values.clear();
    else f.network.mockResolvedValue({
      ok: false, code: "offline", message: "Offline mode blocked cloud inference.", retryable: false,
    });
    const run = f.manager.submit({
      runId: "denied-run",
      messageId: "denied-message",
      sessionId: "s",
      provider: plan.provider,
      model: plan.model,
      conversationMode: "ask",
      permissionMode: "ask",
      open: plan.open,
    });
    expect(await run.driver.settled).toBe("failed");
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});
