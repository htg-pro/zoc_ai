/**
 * §3.3's third way in: a `.gguf` already on this machine.
 *
 * The step offered three catalogue cards and nothing else. Two things made that a dead end rather than a
 * limitation:
 *
 *   1. `catalog_enabled` is **off by default** (`desktop.json`, and Settings → Privacy draws the switch), so
 *      on a fresh install no card can be downloaded at all;
 *   2. two of the three cards are disabled on a 12 GB machine because they do not fit.
 *
 * So a user with weights on disk had exactly one usable control — "Skip for now" — and finished onboarding
 * with no model configured. These assertions are about the state machine that fixes it: the two sources are
 * exclusive, the path survives a refresh, and `finish()` persists a `LocalModel` the engine can load.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = {
  isTauri: () => false,
  probeHardware: vi.fn(async () => null),
  pickGgufFile: vi.fn<() => Promise<string | null>>(),
  localModelHardwareFit: vi.fn(async () => null),
  settingsScopeGet: vi.fn(async () => null),
  settingsScopeSet: vi.fn(async () => undefined),
  pickDirectory: vi.fn(async () => null),
  setWorkspaceRoot: vi.fn(async () => true),
  gitStatus: vi.fn(async () => null),
  fsListDir: vi.fn(async () => []),
  llamacppStatus: vi.fn(async () => null),
  desktopConfigGet: vi.fn(async () => ({
    workspace_root: null,
    first_run_done: false,
    telemetry_opt_in: false,
    legacy_imported: false,
  })),
  desktopConfigSet: vi.fn(async (config: unknown) => config),
  localModelsGet: vi.fn(async () => null),
  localModelsSet: vi.fn(async () => undefined),
  offlineStatus: vi.fn(async () => ({
    enabled: false,
    enforced_by_env: false,
    allow_list: [],
    blocked_categories: [],
  })),
};

vi.mock("@/lib/tauri-bridge", () => bridge);

const { useOnboarding, applyDraft, localModelName, mergeModel, ONBOARDING_MODELS } = await import(
  "../store"
);

const GGUF = "/home/dev/models/qwen2.5-coder-7b-instruct-q4_k_m.gguf";

beforeEach(() => {
  vi.clearAllMocks();
  bridge.pickGgufFile.mockResolvedValue(GGUF);
  useOnboarding.getState().reset();
});

describe("picking a file off disk (§3.3)", () => {
  it("stores the path the picker returned", async () => {
    await useOnboarding.getState().chooseLocalModel();
    expect(useOnboarding.getState().localPath).toBe(GGUF);
  });

  it("keeps nothing when the picker was cancelled", async () => {
    bridge.pickGgufFile.mockResolvedValue(null);
    await useOnboarding.getState().chooseLocalModel();
    expect(useOnboarding.getState().localPath).toBeNull();
    // And the catalogue selection the user already had is untouched — a cancelled dialog changes nothing.
    expect(useOnboarding.getState().modelName).toBe(ONBOARDING_MODELS[0]!.name);
  });

  it("is exclusive with a catalogue card, in both directions", async () => {
    // A run loads one file. Two selections would leave `finish()` choosing for the user.
    await useOnboarding.getState().chooseLocalModel();
    expect(useOnboarding.getState().modelName).toBeNull();

    useOnboarding.getState().chooseModel(ONBOARDING_MODELS[1]!.name);
    expect(useOnboarding.getState().localPath).toBeNull();
  });

  it("asks the guardrail about the file that was chosen", async () => {
    await useOnboarding.getState().chooseLocalModel();
    expect(bridge.localModelHardwareFit).toHaveBeenCalledWith(
      GGUF,
      useOnboarding.getState().tuning.gpuLayers,
    );
  });
});

describe("the draft round trip — §3.0's 'refresh keeps progress'", () => {
  it("restores a path that still looks like a GGUF", () => {
    const base = useOnboarding.getState();
    expect(applyDraft(base, { localPath: GGUF }).localPath).toBe(GGUF);
  });

  it("drops anything that is not a .gguf, because a stale entry would fail at load", () => {
    const base = useOnboarding.getState();
    expect(applyDraft(base, { localPath: "/home/dev/notes.txt" }).localPath).toBeNull();
    expect(applyDraft(base, { localPath: "   " }).localPath).toBeNull();
    expect(applyDraft(base, { localPath: null }).localPath).toBeNull();
  });
});

describe("what finish() persists", () => {
  it("names a manual model after its file", () => {
    expect(localModelName(GGUF)).toBe("qwen2.5-coder-7b-instruct-q4_k_m");
    // Windows separators too: the picker returns whatever the OS uses.
    expect(localModelName("C:\\models\\gemma-2-9b.gguf")).toBe("gemma-2-9b");
  });

  it("writes a LocalModel the engine can launch from, with the step's own tuning", () => {
    const tuning = {
      gpuLayers: 24,
      contextTokens: 32_768,
      threads: 8,
      flashAttention: true,
      keepResident: false,
      quantizeKvCache: false,
    };
    const [record] = mergeModel([], { tuning }, localModelName(GGUF), GGUF);
    expect(record).toMatchObject({
      name: "qwen2.5-coder-7b-instruct-q4_k_m",
      path: GGUF,
      n_gpu_layers: 24,
      n_ctx: 32_768,
      n_threads: 8,
      flash_attn: true,
    });
  });

  it("replaces the record for a path already configured rather than duplicating it", () => {
    const tuning = useOnboarding.getState().tuning;
    const first = mergeModel([], { tuning }, "old-name", GGUF);
    const second = mergeModel(first, { tuning }, "new-name", GGUF);
    expect(second).toHaveLength(1);
    expect(second[0]!.name).toBe("new-name");
  });
});
