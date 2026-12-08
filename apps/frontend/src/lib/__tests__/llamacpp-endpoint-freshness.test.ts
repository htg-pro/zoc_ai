/**
 * `[Guard]` No surface fabricates or reuses a llama.cpp endpoint — ui-rebuild
 * UR10.1, task 11.7.
 *
 * The supervisor is a pool now and asks the OS for a port per resident model, so
 * a port is only ever a *fact* on the status the supervisor reported. Two places
 * in the store used to treat it as derivable, and both were reachable in the same
 * window — the moment between "the run gate saw a ready model" and "the request
 * is built":
 *
 *   1. `setSelectedModel` carried the outgoing model's `host`/`port`/`base_url`
 *      into the incoming model's optimistic `starting` status, and
 *      `resolveActiveModelRequestContext` reads `base_url` with no state check —
 *      so ghost-text and Cmd-K would have gone to the port the *previous* model
 *      held.
 *   2. `resolveRunModelContext` fell back to `http://{record.host}:{record.port}`
 *      when the status carried no `base_url`, which only ever worked because
 *      every model shared the compile-time 8080.
 *
 * Both are "send workspace content to whatever is listening on that port",
 * which is why the guard is here rather than left to the Rust side.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/gateway-client", () => ({
  postAgentRun: vi.fn(async () => ({ runId: "run-1" })),
  postAgentDecision: vi.fn(),
  postAgentCancel: vi.fn(),
}));

const bridgeMock = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  // Never resolves: the assertions below are about the *optimistic* status the
  // store publishes while a load is in flight, which is the window the stale
  // endpoint used to be visible in.
  llamacppLoad: vi.fn(() => new Promise<never>(() => {})),
  localModelsSet: vi.fn(async (models: unknown) => models),
  localModelsGet: vi.fn(async () => null),
}));
vi.mock("@/lib/tauri-bridge", async () => {
  const actual = await vi.importActual<typeof import("@/lib/tauri-bridge")>("@/lib/tauri-bridge");
  return { ...actual, ...bridgeMock };
});

const telemetryMock = vi.hoisted(() => ({ track: vi.fn(async () => undefined) }));
vi.mock("@/lib/telemetry", () => ({
  ...telemetryMock,
  trackEvent: vi.fn(async () => undefined),
  initTelemetry: vi.fn(async () => undefined),
}));

import { postAgentRun } from "@/lib/gateway-client";
import { resolveActiveModelRequestContext } from "@/lib/active-model-context";
import { saveLocalModels, type LocalModel } from "@/lib/local-models";
import type { LlamaCppStatus } from "@/lib/tauri-bridge";
import { useApp } from "@/lib/store";

/** A model record that pins a port — the input the deleted fallback fabricated from. */
function record(overrides: Partial<LocalModel> = {}): LocalModel {
  return {
    id: "local:a",
    name: "A",
    path: "/models/a.gguf",
    host: "127.0.0.1",
    port: 8080,
    ...overrides,
  };
}

function status(overrides: Partial<LlamaCppStatus> = {}): LlamaCppStatus {
  return {
    running: true,
    state: "ready",
    host: "127.0.0.1",
    port: 41_337,
    base_url: "http://127.0.0.1:41337",
    loaded_model_id: "local:a",
    loaded_model_path: "/models/a.gguf",
    n_gpu_layers: 99,
    n_ctx: null,
    n_threads: null,
    n_batch: null,
    temperature: null,
    top_p: null,
    top_k: null,
    repeat_penalty: null,
    max_tokens: null,
    flash_attn: null,
    last_error: null,
    ...overrides,
  };
}

describe("ui-rebuild task 11.7: a llama.cpp endpoint is reported, never derived (UR10.1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    telemetryMock.track.mockImplementation(async () => undefined);
    saveLocalModels([record(), record({ id: "local:b", name: "B", path: "/models/b.gguf" })]);
    useApp.setState({
      liveMode: true,
      agentMode: "ask",
      agentItems: [],
      messageQueue: [],
      trackedRuns: [],
      workspaceRoot: "/ws",
      activeSessionId: "",
      invalidProviders: {},
      selectedModel: { provider: "llamacpp", model: "local:a" },
      llamaCppStatus: status(),
    });
  });

  it("publishes no endpoint for a model that is still starting", () => {
    useApp.getState().setSelectedModel({ provider: "llamacpp", model: "local:b" });

    const next = useApp.getState().llamaCppStatus;
    expect(next?.state).toBe("starting");
    expect(next?.loaded_model_id).toBe("local:b");
    // The outgoing model's 41337 is not the incoming model's port, and the
    // record's 8080 is a request the supervisor may reassign.
    expect(next?.base_url).toBeNull();
    expect(next?.host).toBeNull();
    expect(next?.port).toBeNull();
    // UR12.3 — the load really was dispatched, so this is the live path.
    expect(bridgeMock.llamacppLoad).toHaveBeenCalledTimes(1);
  });

  it("hands the editor routes no endpoint while the new model loads", async () => {
    useApp.getState().setSelectedModel({ provider: "llamacpp", model: "local:b" });

    // Completion and inline-edit resolve this at request time with no state
    // check, so a carried-over `base_url` would be a live request to a port the
    // selected model never bound.
    await expect(resolveActiveModelRequestContext()).resolves.toMatchObject({
      provider: "local-llamacpp",
      model: "local:b",
      baseUrl: null,
    });
  });

  it("keeps the verified endpoint during a rejected same-model reload", async () => {
    const prior = status({ inference_verified: true });
    useApp.setState({ llamaCppStatus: prior });
    bridgeMock.llamacppLoad.mockRejectedValueOnce(new Error("Insufficient memory for reload"));

    useApp.getState().setSelectedModel({ provider: "llamacpp", model: "local:a" });
    expect(useApp.getState().llamaCppStatus).toBe(prior);
    await Promise.resolve();
    await Promise.resolve();
    expect(useApp.getState().llamaCppStatus).toBe(prior);
  });

  it("refuses a run whose model stopped being ready mid-submit", async () => {
    // The gate reads a snapshot; the request is built from a later `get()`. The
    // awaited telemetry call between them is where that window actually is, so
    // it is where the model gets swapped — a user clicking another model as they
    // press send.
    telemetryMock.track.mockImplementation(async () => {
      useApp.getState().setSelectedModel({ provider: "llamacpp", model: "local:b" });
    });

    await useApp.getState().sendUserMessage("summarise this file");

    // Not "posted to 8080 because the record said so" — not posted at all.
    expect(postAgentRun).not.toHaveBeenCalled();
    expect(telemetryMock.track).toHaveBeenCalled();
    // Said so, rather than failing silently (R19.6).
    expect(useApp.getState().agentSurfaceError?.operation).toBe("run");
    expect(useApp.getState().isRunning).toBe(false);
  });

  it("sends the port the supervisor reported when the model is ready", async () => {
    await useApp.getState().sendUserMessage("summarise this file");

    expect(postAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://127.0.0.1:41337" }),
    );
  });
});
