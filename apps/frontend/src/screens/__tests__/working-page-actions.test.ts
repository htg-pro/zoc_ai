import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { readyStatus } from "./llama-status";

/* What the Working Page actually sends — 02-main-screens.md §2.2.
 *
 * The screen's own test can prove a button is enabled; only this one can prove the
 * request is right. Four things here are invisible from the surface and wrong in a way
 * no render would show:
 *
 * - **The base URL of a local model.** UR10.1 gives every resident model its own port,
 *   so the model record's port is a request the supervisor may not have honoured. The
 *   only true endpoint is the one `llamacpp://status` reports.
 * - **`context_files` without a mention.** `expand_prompt_file_mentions` returns the
 *   prompt untouched when it holds no `@`, so an attachment chip with no mention in the
 *   draft is a picker that sends nothing.
 * - **The session row.** §2.2 says submitting creates a session; that is a real
 *   `POST /v1/sessions`, and it must not be able to take the run down with it.
 * - **A closed gate.** A refused submit has to leave a sentence behind, not a no-op.
 */

const bridge = {
  isTauri: () => true,
  gitLog: vi.fn(async () => [{ hash: "fixture-commit" }]),
  settingsScopeSet: vi.fn(async () => undefined),
  desktopConfigGet: vi.fn(),
  llamacppStatus: vi.fn(),
  onLlamaCppStatus: vi.fn(),
  pickDirectory: vi.fn(),
  pickWorkspaceFiles: vi.fn(),
  setWorkspaceRoot: vi.fn(),
  localModelsSet: vi.fn(async () => undefined),
};

vi.mock("@/lib/tauri-bridge", () => bridge);

const postAgentRun = vi.fn();
vi.mock("@/lib/canonical-run-client", () => ({ postAgentRun, subscribeRunMessages: vi.fn(), postAgentCancel: vi.fn(), postAgentDecision: vi.fn(), postAgentInterject: vi.fn() }));

const createSession = vi.fn();
const updateSession = vi.fn(async () => ({}));
const getTranscript = vi.fn(async () => ({ revision: 0 }));
const applyTranscriptOperations = vi.fn(async () => ({}));
vi.mock("@/lib/workspace-services-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace-services-client")>()),
  getWorkspaceServicesClient: () => Promise.resolve({ createSession, updateSession, getTranscript, applyTranscriptOperations }),
}));

const settings = {
  flushSettings: vi.fn(async () => undefined),
  reloadWorkspaceScope: vi.fn(async () => false),
};
vi.mock("@/lib/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings")>()),
  ...settings,
}));

/** One registered GGUF, so the sampling the user configured in Settings is observable. */
const LOCAL = {
  id: "qwen3-coder-30b",
  name: "qwen3-coder-30b",
  path: "/models/qwen3-coder-30b-Q4_K_M.gguf",
  temperature: 0.11,
  max_tokens: 1234,
};
let localModels = [LOCAL];

vi.mock("@/lib/local-models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-models")>()),
  hydrateLocalModels: () => Promise.resolve(localModels),
  getLocalModelsSnapshot: () => localModels,
}));

const READY_STATUS = readyStatus({
  // Deliberately not the record's port: this is the number that must reach the wire.
  port: 8099,
  base_url: "http://127.0.0.1:8099",
});

const { GatewayRequestError } = await import("@/lib/gateway-client");
const actions = await import("@/screens/working-page-actions");
const { NEW_SESSION_WORKTREE_KEY, resetSetting, setSetting } = await import("@/lib/settings");
const store = await import("@/screens/working-page-store");
const agentStore = await import("@/screens/agent-chat-store");
const { flushSessionDraft } = await import("@/features/chat/session-drafts");

/** The Vitest environment's `localStorage` is a bare object — see the trust store's note. */
function stubStorage(): void {
  const cells = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => {
      cells.set(key, value);
    },
    removeItem: (key: string) => {
      cells.delete(key);
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  stubStorage();
  store.resetWorkingPage();
  agentStore.resetAgentChat();
  localModels = [LOCAL];
  settings.flushSettings.mockResolvedValue(undefined);
  bridge.desktopConfigGet.mockResolvedValue({ workspace_root: "/home/dev/archivezip" });
  bridge.llamacppStatus.mockResolvedValue(READY_STATUS);
  bridge.onLlamaCppStatus.mockResolvedValue(() => {});
  bridge.setWorkspaceRoot.mockResolvedValue(true);
  postAgentRun.mockResolvedValue({ runId: "run-77" });
  createSession.mockResolvedValue({ id: "sess-1" });
  updateSession.mockResolvedValue({});
  getTranscript.mockResolvedValue({ revision: 0 });
  applyTranscriptOperations.mockResolvedValue({});
});

afterEach(async () => {
  await flushSessionDraft("sess-1").catch(() => undefined);
  actions.stopWatchingLlamaStatus();
  vi.unstubAllGlobals();
});

describe("loadWorkingPage", () => {
  it("uses the workspace worktree preference for new sessions", async () => {
    await actions.loadWorkingPage();
    setSetting("workspace", NEW_SESSION_WORKTREE_KEY, false);
    try {
      actions.startNewWorkingSession();
      expect(store.readWorkingPage().isolate).toBe(false);
    } finally {
      resetSetting("workspace", NEW_SESSION_WORKTREE_KEY);
    }
    actions.startNewWorkingSession();
    expect(store.readWorkingPage().isolate).toBe(true);
  });
  it("preselects the model the supervisor actually has resident", async () => {
    await actions.loadWorkingPage();
    const data = store.readWorkingPage();

    expect(data.workspaceRoot).toBe("/home/dev/archivezip");
    expect(data.model).toMatchObject({ provider: "llamacpp", model: "qwen3-coder-30b" });
    // A ready selection is the only initial state whose send button can be live.
    expect(store.runGate({ ...data, prompt: "go" })).toEqual({ canStart: true });
  });

  it("selects nothing when the pool holds nothing", async () => {
    bridge.llamacppStatus.mockResolvedValue(null);
    await actions.loadWorkingPage();

    expect(store.readWorkingPage().model).toBeNull();
    // And says so, rather than pointing send at a model that is not loaded.
    expect(store.runGate({ ...store.readWorkingPage(), prompt: "go" })).toMatchObject({
      code: "no_model_selected",
    });
  });

  it("survives a bridge that throws", async () => {
    bridge.desktopConfigGet.mockRejectedValue(new Error("no tauri"));
    await expect(actions.loadWorkingPage()).resolves.toBeUndefined();
    expect(store.readWorkingPage().workspaceRoot).toBeNull();
  });

  it("refreshes models and providers after Settings edits, retaining only valid selections", async () => {
    await actions.loadWorkingPage();
    const catalogue = await import("@/lib/local-models");
    const providers = await import("@/lib/providers");
    localModels = [...localModels, { ...LOCAL, id: "added", name: "Added GGUF" }];
    catalogue.saveLocalModels(localModels);
    expect(store.readWorkingPage().models.some((model) => model.model === "added")).toBe(true);

    providers.upsertProvider({
      id: "test-cloud",
      name: "Test cloud",
      builtin: false,
      requiresKey: false,
      baseUrl: "http://127.0.0.1:9999",
      models: [{ id: "cloud-model", name: "Cloud model" }],
    });
    expect(store.readWorkingPage().models.some((model) => model.provider === "test-cloud")).toBe(
      true,
    );
    store.patchWorkingPage({
      model: store.readWorkingPage().models.find((model) => model.provider === "test-cloud"),
    });
    providers.removeProvider("test-cloud");
    expect(store.readWorkingPage().model?.provider).toBe("llamacpp");
  });
});

describe("submitWorkingPage", () => {
  async function armed(): Promise<void> {
    await actions.loadWorkingPage();
    store.patchWorkingPage({ prompt: "fix the tail" });
  }

  it("posts the run the composer describes", async () => {
    await armed();
    await expect(actions.submitWorkingPage()).resolves.toBe("run-77");

    expect(postAgentRun).toHaveBeenCalledTimes(1);
    expect(postAgentRun.mock.calls[0]?.[0]).toMatchObject({
      input: "fix the tail",
      mode: "agent",
      workspaceRoot: "/home/dev/archivezip",
      provider: "llamacpp",
      model: "qwen3-coder-30b",
      // The supervisor's port, not the model record's.
      baseUrl: "http://127.0.0.1:8099",
      // The drawn "New worktree" box, checked as the export draws it.
      reviewChanges: true,
      // The sampling the user set in Settings → Models, not a fresh default.
      temperature: 0.11,
      maxTokens: 1234,
    });
    // R17.4 — a local GGUF takes no effort parameter, so the field is absent.
    expect(postAgentRun.mock.calls[0]?.[0]).not.toHaveProperty("reasoningEffort");
  });

  it("creates the session before the run, with the draft's first line as its title", async () => {
    await armed();
    store.patchWorkingPage({ prompt: "fix the tail\nand the head" });
    await actions.submitWorkingPage();

    expect(createSession).toHaveBeenCalledWith({
      title: "fix the tail",
      workspace_root: "/home/dev/archivezip",
      provider: "llamacpp",
      model: "qwen3-coder-30b",
    });
  });

  it("preserves the draft and refuses admission when durable session creation fails", async () => {
    createSession.mockRejectedValue(new Error("409"));
    await armed();

    await expect(actions.submitWorkingPage()).resolves.toBeNull();
    expect(store.readWorkingPage().error).toBe("409");
    expect(postAgentRun).not.toHaveBeenCalled();
  });

  it("explains that a durable conversation requires a workspace", async () => {
    bridge.desktopConfigGet.mockResolvedValue({ workspace_root: null });
    await armed();
    store.patchWorkingPage({ mode: "ask" });

    await expect(actions.submitWorkingPage()).resolves.toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    expect(postAgentRun).not.toHaveBeenCalled();
    expect(store.readWorkingPage().error).toContain("Open a workspace");
  });

  it("sends nothing and says why when the gate is shut", async () => {
    await actions.loadWorkingPage();
    // No draft: clause 1.
    await expect(actions.submitWorkingPage()).resolves.toBeNull();

    expect(postAgentRun).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(store.readWorkingPage().error).toBe("Type a message before sending.");
  });

  it("shows the Gateway's own words on a refusal, and a service line on a dead socket", async () => {
    await armed();
    postAgentRun.mockRejectedValue(
      new GatewayRequestError("The workspace is not indexed yet.", {
        code: "NOT_READY",
        status: 409,
      }),
    );
    await expect(actions.submitWorkingPage()).resolves.toBeNull();
    expect(store.readWorkingPage()).toMatchObject({
      error: "The workspace is not indexed yet.",
      submitting: false,
    });

    // A raw `TypeError: Failed to fetch` is not a sentence for a person.
    postAgentRun.mockRejectedValue(new TypeError("Failed to fetch"));
    await actions.submitWorkingPage();
    expect(store.readWorkingPage().error).toMatch(/Can't reach the agent service/);
  });

  it("spends the draft and its attachments on a started run", async () => {
    await armed();
    bridge.pickWorkspaceFiles.mockResolvedValue(["/home/dev/archivezip/src/app.py"]);
    await actions.attachFiles();
    await actions.submitWorkingPage();

    expect(store.readWorkingPage()).toMatchObject({
      prompt: "",
      attachments: [],
      startedRunId: "run-77",
      submitting: false,
    });
  });

  it("retains and saves text typed while run admission is pending", async () => {
    await armed();
    let finish!: (accepted: { runId: string }) => void;
    postAgentRun.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const sending = actions.submitWorkingPage();
    await vi.waitFor(() => expect(postAgentRun).toHaveBeenCalledOnce());
    store.patchWorkingPage({ prompt: "newer thought", attachments: [{ token: "new.ts", name: "new.ts", path: "/home/dev/archivezip/new.ts" }] });
    finish({ runId: "run-77" });
    await expect(sending).resolves.toBe("run-77");
    expect(postAgentRun.mock.calls[0]?.[0].input).toBe("fix the tail");
    expect(store.readWorkingPage().prompt).toBe("newer thought");
    expect(applyTranscriptOperations).toHaveBeenLastCalledWith("sess-1", expect.objectContaining({
      operations: [{ type: "set-draft", draft: { text: "newer thought", attachments: [{ token: "new.ts", name: "new.ts", path: "/home/dev/archivezip/new.ts" }] } }],
    }));
  });

  it("refuses run admission and preserves text when its draft cannot be stored", async () => {
    await armed();
    applyTranscriptOperations.mockRejectedValueOnce(new Error("Disk full"));
    await expect(actions.submitWorkingPage()).resolves.toBeNull();
    expect(postAgentRun).not.toHaveBeenCalled();
    expect(store.readWorkingPage()).toMatchObject({ prompt: "fix the tail", submitting: false, error: "Disk full", draftSaveError: expect.stringContaining("Disk full") });
  });

  it("returns an accepted run even if saving its spent draft fails", async () => {
    await armed();
    applyTranscriptOperations.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Disk full after admission"));
    await expect(actions.submitWorkingPage()).resolves.toBe("run-77");
    expect(postAgentRun).toHaveBeenCalledOnce();
    expect(store.readWorkingPage()).toMatchObject({ startedRunId: "run-77", submitting: false, prompt: "", draftSaveError: expect.stringContaining("The run started") });
  });
});

describe("flushWorkingDraft", () => {
  it("preserves the active reply instead of requeueing the spent first-session prompt", async () => {
    await actions.loadWorkingPage();
    store.patchWorkingPage({ prompt: "", startedRunId: "run-77", startedSessionId: "sess-1", startedSessionWorkspaceRoot: "/home/dev/archivezip" });
    agentStore.patchAgentChat({ sessionId: "sess-1", reply: "unsent follow-up" });
    const { queueSessionDraft } = await import("@/features/chat/session-drafts");
    queueSessionDraft("sess-1", { text: "unsent follow-up", attachments: [] }, vi.fn());
    await actions.flushWorkingDraft();
    expect(createSession).not.toHaveBeenCalled();
    expect(applyTranscriptOperations).toHaveBeenCalledWith("sess-1", expect.objectContaining({ operations: [{ type: "set-draft", draft: { text: "unsent follow-up", attachments: [] } }] }));
    expect(agentStore.readAgentChat().reply).toBe("unsent follow-up");
  });
  it("waits for pending session creation and durable save before returning", async () => {
    await actions.loadWorkingPage();
    store.patchWorkingPage({ prompt: "unsent draft" });
    let finish!: (session: { id: string }) => void;
    createSession.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const flushing = actions.flushWorkingDraft();
    await vi.waitFor(() => expect(createSession).toHaveBeenCalledOnce());
    expect(applyTranscriptOperations).not.toHaveBeenCalled();
    finish({ id: "sess-1" });
    await flushing;
    expect(applyTranscriptOperations).toHaveBeenCalledWith("sess-1", expect.objectContaining({ operations: [{ type: "set-draft", draft: { text: "unsent draft", attachments: [] } }] }));
  });

  it("refuses a late conversation switch when the composer scope changed while saving", async () => {
    await actions.loadWorkingPage();
    store.patchWorkingPage({ prompt: "unsent draft" });
    let finish!: (session: { id: string }) => void;
    createSession.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const flushing = actions.flushWorkingDraft();
    await vi.waitFor(() => expect(createSession).toHaveBeenCalledOnce());
    actions.startNewWorkingSession();
    finish({ id: "sess-1" });
    await expect(flushing).rejects.toThrow("composer changed");
    expect(store.readWorkingPage()).toMatchObject({ prompt: "", startedSessionId: null });
  });
});

describe("attachFiles", () => {
  it("discards a picker result from a previous session in the same workspace", async () => {
    await actions.loadWorkingPage();
    let finish!: (files: string[]) => void;
    bridge.pickWorkspaceFiles.mockReturnValueOnce(new Promise<string[]>((resolve) => { finish = resolve; }));
    const picking = actions.attachFiles();
    actions.startNewWorkingSession();
    finish(["/home/dev/archivezip/old.py"]);
    await picking;
    expect(store.readWorkingPage()).toMatchObject({ prompt: "", attachments: [] });
    expect(createSession).not.toHaveBeenCalled();
  });
  it("discards a picker result from an earlier workspace", async () => {
    await actions.loadWorkingPage();
    store.patchWorkingPage({ prompt: "old workspace" });
    let finish!: (files: string[]) => void;
    bridge.pickWorkspaceFiles.mockReturnValueOnce(new Promise<string[]>((resolve) => { finish = resolve; }));
    const picking = actions.attachFiles();
    store.patchWorkingPage({ workspaceRoot: "/home/dev/other", prompt: "new workspace", attachments: [] });
    finish(["/home/dev/archivezip/old.py"]);
    await picking;
    expect(store.readWorkingPage()).toMatchObject({ prompt: "new workspace", attachments: [] });
  });

  it("merges picked files into text typed while the picker was open", async () => {
    await actions.loadWorkingPage();
    store.patchWorkingPage({ prompt: "old" });
    let finish!: (files: string[]) => void;
    bridge.pickWorkspaceFiles.mockReturnValueOnce(new Promise<string[]>((resolve) => { finish = resolve; }));
    const picking = actions.attachFiles();
    store.patchWorkingPage({ prompt: "newer text" });
    finish(["/home/dev/archivezip/source.py"]);
    await picking;
    expect(store.readWorkingPage().prompt).toBe("newer text @source.py");
  });
  it("writes the mention as well as the chip, because only the mention is read", async () => {
    await actions.loadWorkingPage();
    store.patchWorkingPage({ prompt: "look at" });
    bridge.pickWorkspaceFiles.mockResolvedValue([
      "/home/dev/archivezip/src/app.py",
      "/home/dev/archivezip/tests/app.py",
    ]);
    await actions.attachFiles();

    const data = store.readWorkingPage();
    // Same basename, two folders: the second token is suffixed, or the Gateway's
    // first-wins `setdefault` would attach the first file twice.
    expect(data.attachments.map((a) => a.token)).toEqual(["app.py", "app.py-2"]);
    expect(data.prompt).toBe("look at @app.py @app.py-2");

    store.patchWorkingPage({ prompt: "go @app.py @app.py-2" });
    await actions.submitWorkingPage();
    expect(postAgentRun.mock.calls[0]?.[0].contextFiles).toEqual([
      { token: "app.py", path: "/home/dev/archivezip/src/app.py" },
      { token: "app.py-2", path: "/home/dev/archivezip/tests/app.py" },
    ]);
  });

  it("ignores a cancelled picker and re-picking the same file", async () => {
    bridge.pickWorkspaceFiles.mockResolvedValue([]);
    await actions.attachFiles();
    expect(store.readWorkingPage()).toMatchObject({ attachments: [], prompt: "" });

    bridge.pickWorkspaceFiles.mockResolvedValue(["/a/app.py"]);
    await actions.attachFiles();
    await actions.attachFiles();
    expect(store.readWorkingPage().attachments).toHaveLength(1);
    expect(store.readWorkingPage().prompt).toBe("@app.py");
  });
});

describe("chooseWorkspace and approvals", () => {
  it("binds the picked folder in Rust and reads that folder's own policy", async () => {
    await actions.loadWorkingPage();
    actions.setApprovals("all");
    expect(store.readWorkingPage().approvals).toBe("all");

    bridge.pickDirectory.mockResolvedValue("/home/dev/other");
    await actions.chooseWorkspace();

    // The supervisor is told, or every FS command validates against the old scope.
    expect(bridge.setWorkspaceRoot).toHaveBeenCalledWith("/home/dev/other");
    expect(store.readWorkingPage().workspaceRoot).toBe("/home/dev/other");
    // Trust is per workspace: the new folder has not been loosened, so it is back at
    // the engine's default rather than inheriting the last folder's "approve all".
    expect(store.readWorkingPage().approvals).toBe("ask");
    expect(settings.flushSettings.mock.invocationCallOrder[0]).toBeLessThan(
      bridge.setWorkspaceRoot.mock.invocationCallOrder[0]!,
    );
    expect(settings.reloadWorkspaceScope).toHaveBeenCalledWith(true);
  });

  it("retains the old workspace and attachments when the supervisor refuses the switch", async () => {
    await actions.loadWorkingPage();
    const attachments = [{ token: "old.py", path: "/home/dev/archivezip/old.py", name: "old.py" }];
    store.patchWorkingPage({ attachments });
    bridge.pickDirectory.mockResolvedValue("/home/dev/other");
    bridge.setWorkspaceRoot.mockResolvedValue(false);
    await actions.chooseWorkspace();
    expect(store.readWorkingPage()).toMatchObject({
      workspaceRoot: "/home/dev/archivezip",
      attachments,
    });
    expect(store.readWorkingPage().error).toMatch(/previous workspace is still open/);
    expect(settings.reloadWorkspaceScope).not.toHaveBeenCalled();
  });

  it("does not repoint the supervisor if pending settings cannot be persisted", async () => {
    await actions.loadWorkingPage();
    bridge.pickDirectory.mockResolvedValue("/home/dev/other");
    settings.flushSettings.mockRejectedValue(new Error("disk is full"));
    await actions.chooseWorkspace();
    expect(bridge.setWorkspaceRoot).not.toHaveBeenCalled();
    expect(store.readWorkingPage().workspaceRoot).toBe("/home/dev/archivezip");
    expect(store.readWorkingPage().error).toMatch(/disk is full/);
  });

  it("clears attachments from the old workspace after a successful switch", async () => {
    await actions.loadWorkingPage();
    store.patchWorkingPage({
      attachments: [{ token: "old.py", path: "/home/dev/archivezip/old.py", name: "old.py" }],
    });
    bridge.pickDirectory.mockResolvedValue("/home/dev/other");
    await actions.chooseWorkspace();
    expect(store.readWorkingPage().attachments).toEqual([]);
  });

  it("leaves everything alone when the picker is cancelled", async () => {
    await actions.loadWorkingPage();
    bridge.pickDirectory.mockResolvedValue(null);
    await actions.chooseWorkspace();

    expect(bridge.setWorkspaceRoot).not.toHaveBeenCalled();
    expect(store.readWorkingPage().workspaceRoot).toBe("/home/dev/archivezip");
  });
});
