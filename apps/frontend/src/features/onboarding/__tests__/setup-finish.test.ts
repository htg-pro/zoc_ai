import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LocalModel } from "@/lib/local-models";
import type { LlamaCppStatus } from "@/lib/tauri-bridge";

const mocks = vi.hoisted(() => ({
  saved: [] as unknown[],
  events: [] as string[],
  isTauri: vi.fn(),
  devices: vi.fn(),
  load: vi.fn(),
  read: vi.fn(),
  persist: vi.fn(),
  workspace: vi.fn(),
  settings: vi.fn(),
  app: vi.fn(),
  unload: vi.fn(),
  fetch: vi.fn(),
  git: vi.fn(),
  list: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.unload }));
vi.mock("@/lib/local-models", () => ({
  DEFAULT_N_BATCH: 2048,
  makeModelId: (path: string) => `local:${path}`,
  loadLocalModels: () => mocks.saved,
  persistLocalModels: mocks.persist,
}));
vi.mock("@/lib/settings", () => ({
  getSetting: () => false,
  setSetting: mocks.settings,
  flushSettings: vi.fn(async () => undefined),
  reloadWorkspaceScope: vi.fn(async () => true),
  NEW_SESSION_WORKTREE_KEY: "git.newSessionWorktree",
}));
vi.mock("@/lib/store", () => ({ useApp: { setState: mocks.app } }));
vi.mock("@/lib/trust", () => ({
  setRunMode: vi.fn(),
  setTrust: vi.fn(),
  setTrustWorkspace: vi.fn(),
}));
vi.mock("@/lib/model-catalog", () => ({
  formatBytes: () => "",
  repoFiles: vi.fn(),
  searchCatalog: vi.fn(),
  startDownload: vi.fn(),
  cancelDownload: vi.fn(),
  resumeDownload: vi.fn(),
  subscribeDownloadProgress: vi.fn(),
  describeCatalogError: () => "catalog error",
  isCatalogError: () => false,
}));
vi.mock("@/lib/tauri-bridge", () => ({
  isTauri: mocks.isTauri,
  llamacppDevices: mocks.devices,
  llamacppLoad: mocks.load,
  localModelsGet: mocks.read,
  setWorkspaceRoot: mocks.workspace,
  desktopConfigGet: vi.fn(),
  desktopConfigSet: vi.fn(),
  fsListDir: mocks.list,
  gitStatus: mocks.git,
  localModelHardwareFit: vi.fn(async () => null),
  pickGgufFile: vi.fn(),
  probeHardware: vi.fn(),
}));

const GGUF = "/models/manual-q4.gguf";
function ready(id = `local:${GGUF}`, path = GGUF): LlamaCppStatus {
  return {
    running: true,
    state: "ready",
    host: "127.0.0.1",
    port: 8123,
    base_url: "http://127.0.0.1:8123",
    loaded_model_id: id,
    loaded_model_path: path,
    n_gpu_layers: 0,
    n_ctx: 32768,
    n_threads: 8,
    n_batch: 2048,
    flash_attn: true,
    temperature: null,
    top_p: null,
    top_k: null,
    repeat_penalty: null,
    max_tokens: null,
    last_error: null,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const tick = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};
let useOnboarding: typeof import("../store").useOnboarding;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.saved = [];
  mocks.events = [];
  mocks.isTauri.mockReturnValue(true);
  mocks.git.mockResolvedValue(null);
  mocks.list.mockResolvedValue([]);
  mocks.devices.mockResolvedValue([{ name: "Vulkan0" }]);
  mocks.load.mockImplementation(async (id: string, path: string) => {
    mocks.events.push("load");
    return ready(id, path);
  });
  mocks.persist.mockImplementation(async (models: LocalModel[]) => {
    mocks.events.push("persist");
    mocks.saved = models;
  });
  mocks.read.mockImplementation(async () => {
    mocks.events.push("read");
    return mocks.saved;
  });
  mocks.workspace.mockImplementation(async () => {
    mocks.events.push("workspace");
    return true;
  });
  mocks.app.mockImplementation(() => mocks.events.push("select"));
  mocks.settings.mockImplementation((_scope: string, key: string) => mocks.events.push(key));
  mocks.unload.mockResolvedValue(undefined);
  mocks.fetch.mockImplementation(async () => {
    mocks.events.push("generate");
    return Response.json({ model: `local:${GGUF}`, choices: [{ message: { content: "OK" } }] });
  });
  vi.stubGlobal("fetch", mocks.fetch);
  ({ useOnboarding } = await import("../store"));
  useOnboarding.getState().reset();
  useOnboarding.setState({ localPath: GGUF, modelName: null, workspacePath: "/workspace" });
});
afterEach(() => vi.unstubAllGlobals());

describe("setup requires local generation and durable configuration", () => {
  it("keeps the draft and reports the refused workspace when continuing without AI", async () => {
    mocks.workspace.mockResolvedValueOnce(false);
    expect(await useOnboarding.getState().finishWithoutAI()).toBe(false);
    expect(useOnboarding.getState()).toMatchObject({ workspacePath: "/workspace", finished: false, finishState: "failed" });
    expect(useOnboarding.getState().finishError).toContain("Could not open that workspace");
    expect(mocks.settings).not.toHaveBeenCalled();
  });

  it("persists the selected Git worktree default before completing setup", async () => {
    useOnboarding.setState({ repo: { isRepo: true, branch: "main", clean: true, stack: [] }, worktreePerSession: false });
    expect(await useOnboarding.getState().finishWithoutAI()).toBe(true);
    expect(mocks.settings).toHaveBeenCalledWith("workspace", "git.newSessionWorktree", false);
  });
  it("loads the exact manual model, generates, saves and selects it before completing the wizard", async () => {
    expect(await useOnboarding.getState().finish()).toBe(true);
    expect(mocks.load.mock.calls[0]?.slice(0, 3)).toEqual([`local:${GGUF}`, GGUF, 0]);
    expect(mocks.events).toEqual([
      "load",
      "generate",
      "persist",
      "read",
      "workspace",
      "select",
      "app.onboarded",
    ]);
    expect(mocks.app).toHaveBeenCalledWith({
      selectedModel: { provider: "llamacpp", model: `local:${GGUF}` },
      llamaCppStatus: ready(),
    });
    expect(useOnboarding.getState()).toMatchObject({
      finished: true,
      inferenceVerified: true,
      verifiedBackend: "CPU",
    });
  });

  it("does not reuse an earlier finish when the wizard is run again", async () => {
    expect(await useOnboarding.getState().finish()).toBe(true);
    expect(await useOnboarding.getState().finish()).toBe(true);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("refuses a partial catalogue download even when it has a path", async () => {
    const { ONBOARDING_MODELS } = await import("../store");
    useOnboarding.setState({
      localPath: null,
      modelName: ONBOARDING_MODELS[0]!.name,
      download: { state: "downloading", path: "/models/partial.gguf" } as never,
    });
    expect(await useOnboarding.getState().finish()).toBe(false);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.settings).not.toHaveBeenCalled();
  });

  it("requires a desktop engine and never checks a preview health endpoint", async () => {
    mocks.isTauri.mockReturnValue(false);
    expect(await useOnboarding.getState().finish()).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("fails a GPU engine mismatch before loading", async () => {
    useOnboarding.getState().setRuntime("cuda");
    useOnboarding.getState().patchTuning({ gpuLayers: 12 });
    expect(await useOnboarding.getState().finish()).toBe(false);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(useOnboarding.getState().finishError).toContain("cannot use CUDA");
  });

  it("reports actual CPU fallback after a successful Vulkan request", async () => {
    useOnboarding.getState().setRuntime("vulkan");
    useOnboarding.getState().patchTuning({ gpuLayers: 12 });
    mocks.load.mockResolvedValue({ ...ready(), gpu_offload_unsupported: true });
    expect(await useOnboarding.getState().finish()).toBe(true);
    expect(useOnboarding.getState().verifiedBackend).toBe("CPU");
  });

  it.each(["empty", "http failure", "wrong model", "save failure"])(
    "does not mark %s as ready and supports retry",
    async (failure) => {
      if (failure === "empty")
        mocks.fetch.mockResolvedValueOnce(
          Response.json({ model: `local:${GGUF}`, choices: [{ message: { content: " " } }] }),
        );
      if (failure === "http failure")
        mocks.fetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
      if (failure === "wrong model")
        mocks.load.mockResolvedValueOnce(ready("different", "/models/other.gguf"));
      if (failure === "save failure") mocks.read.mockResolvedValueOnce([]);
      expect(await useOnboarding.getState().finish()).toBe(false);
      expect(useOnboarding.getState()).toMatchObject({
        finished: false,
        inferenceVerified: false,
        finishState: "failed",
      });
      expect(mocks.settings).not.toHaveBeenCalled();
      expect(await useOnboarding.getState().finish()).toBe(true);
      expect(mocks.unload).toHaveBeenCalledWith("llamacpp_unload", {
        modelId: `local:${GGUF}`,
        pendingOnly: true,
      });
    },
  );

  it("preserves advanced model settings while applying wizard tuning", async () => {
    mocks.saved = [
      {
        id: `local:${GGUF}`,
        path: GGUF,
        name: "old",
        devices: "Vulkan0",
        kv_offload: false,
        kv_cache_type: "q8_0",
        n_cpu_moe: 3,
        jinja: false,
      },
    ];
    expect(await useOnboarding.getState().finish()).toBe(true);
    expect(mocks.saved[0]).toMatchObject({
      devices: "Vulkan0",
      kv_offload: false,
      kv_cache_type: "q8_0",
      n_cpu_moe: 3,
      jinja: false,
    });
    expect(mocks.load.mock.calls[0]?.slice(15)).toEqual(["Vulkan0", false, 3, "q8_0", false]);
  });
});

describe("setup cancellation", () => {
  it("aborts an in-flight inference request before selecting or saving the model", async () => {
    const started = deferred<AbortSignal>();
    mocks.fetch.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          started.resolve(init.signal as AbortSignal);
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    const completion = useOnboarding.getState().finish();
    const signal = await started.promise;
    useOnboarding.getState().cancelFinish();
    expect(await completion).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(mocks.app).not.toHaveBeenCalled();
  });

  it.each(["cancel", "navigation", "tuning", "workspace", "reset"])(
    "%s cannot commit a delayed native load",
    async (action) => {
      const load = deferred<LlamaCppStatus>();
      mocks.load.mockReturnValueOnce(load.promise);
      const completion = useOnboarding.getState().finish();
      await tick();
      expect(mocks.load).toHaveBeenCalledTimes(1);
      const state = useOnboarding.getState();
      if (action === "cancel") state.cancelFinish();
      if (action === "navigation") state.goTo("runtime");
      if (action === "tuning") state.patchTuning({ contextTokens: 8192 });
      if (action === "workspace") await state.chooseWorkspace("/other");
      if (action === "reset") state.reset();
      load.resolve(ready());
      expect(await completion).toBe(false);
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(mocks.settings).not.toHaveBeenCalled();
      expect(mocks.unload).toHaveBeenCalledWith("llamacpp_unload", {
        modelId: `local:${GGUF}`,
        pendingOnly: true,
      });
    },
  );

  it("waits for a delayed unload before another same-model request", async () => {
    const first = deferred<LlamaCppStatus>();
    const stop = deferred<void>();
    mocks.load.mockReturnValueOnce(first.promise);
    mocks.unload.mockReturnValueOnce(stop.promise);
    const old = useOnboarding.getState().finish();
    await tick();
    useOnboarding.getState().cancelFinish();
    const retry = useOnboarding.getState().finish();
    await tick();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    stop.resolve();
    expect(await retry).toBe(true);
    first.resolve(ready());
    expect(await old).toBe(false);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(mocks.settings).toHaveBeenCalledTimes(1);
  });

  it("retries a failed cancellation without poisoning all later attempts", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("failed", { status: 500 }));
    mocks.unload.mockRejectedValueOnce(new Error("stop failed"));
    expect(await useOnboarding.getState().finish()).toBe(false);
    await tick();
    expect(await useOnboarding.getState().finish()).toBe(true);
    expect(mocks.unload).toHaveBeenCalledTimes(2);
  });

  it("does not start a new load while cancellation keeps failing", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("failed", { status: 500 }));
    mocks.unload.mockRejectedValue(new Error("stop failed"));
    expect(await useOnboarding.getState().finish()).toBe(false);
    expect(await useOnboarding.getState().finish()).toBe(false);
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.settings).not.toHaveBeenCalled();
  });
});

describe("explicit continuation without AI", () => {
  it("waits for cancellation of a pending AI load before completing without AI", async () => {
    const load = deferred<LlamaCppStatus>();
    const stop = deferred<void>();
    mocks.load.mockReturnValueOnce(load.promise);
    mocks.unload.mockReturnValueOnce(stop.promise);
    const completion = useOnboarding.getState().finish();
    await tick();
    const skip = useOnboarding.getState().finishWithoutAI();
    await tick();
    expect(mocks.settings).not.toHaveBeenCalled();
    stop.resolve();
    expect(await skip).toBe(true);
    load.resolve(ready());
    expect(await completion).toBe(false);
    expect(useOnboarding.getState().inferenceVerified).toBe(false);
    expect(mocks.app).toHaveBeenCalledTimes(1);
  });

  it("completes the wizard with no selected model or verified inference", async () => {
    expect(await useOnboarding.getState().finishWithoutAI()).toBe(true);
    expect(mocks.app).toHaveBeenCalledWith({
      selectedModel: { provider: "llamacpp", model: "" },
      llamaCppStatus: null,
    });
    expect(useOnboarding.getState()).toMatchObject({
      finished: true,
      inferenceVerified: false,
      verifiedBackend: null,
    });
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.settings).toHaveBeenCalledWith("user", "app.onboarded", true);
  });

  it("cannot apply a stale workspace after the user navigates", async () => {
    const workspace = deferred<boolean>();
    mocks.workspace.mockReturnValueOnce(workspace.promise);
    const skip = useOnboarding.getState().finishWithoutAI();
    await tick();
    useOnboarding.getState().goTo("workspace");
    workspace.resolve(true);
    expect(await skip).toBe(false);
    expect(mocks.settings).not.toHaveBeenCalled();
    expect(mocks.app).not.toHaveBeenCalled();
  });
});
