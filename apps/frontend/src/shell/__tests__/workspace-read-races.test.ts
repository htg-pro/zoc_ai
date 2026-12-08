import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = {
  fsListDir: vi.fn(),
  fsReadText: vi.fn(),
  gitStatus: vi.fn(),
  gitDiff: vi.fn(),
  runCheck: vi.fn(),
  isTauri: vi.fn(() => false),
};
vi.mock("@/lib/tauri-bridge", () => bridge);
const listSessions = vi.fn();
vi.mock("@/lib/canonical-run-client", () => ({ runtimeSessionState: () => "idle" }));
vi.mock("@/lib/workspace-services-client", () => ({
  getWorkspaceServicesClient: async () => ({ listSessions }),
}));

const tree = await import("@/shell/tree-store");
const changes = await import("@/shell/changes-store");
const sessions = await import("@/shell/sessions-store");
const tasks = await import("@/shell/tasks-store");
const problems = await import("@/shell/problems-store");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  tree.resetTree();
  changes.resetChanges();
  sessions.resetSessions();
  tasks.resetTasks();
  problems.resetProblems();
  bridge.fsReadText.mockResolvedValue(null);
  listSessions.mockResolvedValue([]);
});

describe("workspace read isolation", () => {
  it("discards a previous root's late tree after the new root loads", async () => {
    const old = deferred<unknown[]>();
    bridge.fsListDir.mockReturnValueOnce(old.promise).mockResolvedValueOnce([]);
    const previous = tree.loadTree("/old");
    await tree.loadTree("/new");
    old.resolve([{ path: "/old/secret.txt", name: "secret.txt", kind: "file" }]);
    await previous;
    expect(tree.readTree()).toMatchObject({ root: "/new", nodes: [] });
  });

  it("does not restore the previous workspace's sidebar when its diary resolves late", async () => {
    const old = deferred<unknown[]>();
    listSessions.mockReturnValueOnce(old.promise).mockResolvedValueOnce([]);
    const previous = sessions.loadSessions("/old");
    await Promise.resolve();
    await Promise.resolve();
    await sessions.loadSessions("/new");
    old.resolve([
      {
        id: "old-conversation",
        title: "Old task",
        status: "idle",
        workspace_root: "/old",
        updated_at: new Date().toISOString(),
        pinned: false,
      },
    ]);
    await previous;
    expect(sessions.readSessions()).toMatchObject({ group: "new", sessions: [] });
  });

  it("discards a tree refresh that finishes after the next workspace loads", async () => {
    bridge.fsListDir.mockResolvedValueOnce([]);
    await tree.loadTree("/old");
    const old = deferred<unknown[]>();
    bridge.fsListDir.mockReturnValueOnce(old.promise).mockResolvedValueOnce([]);
    const refresh = tree.refreshTree();
    await tree.loadTree("/new");
    old.resolve([{ path: "/old/secret.txt", name: "secret.txt", kind: "file" }]);
    await refresh;
    expect(tree.readTree()).toMatchObject({ root: "/new", nodes: [] });
  });

  it("discards a previous root's late Git status after the new workspace loads", async () => {
    const old = deferred<unknown>();
    bridge.gitStatus.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ is_repo: false });
    const previous = changes.loadChanges();
    changes.resetChanges();
    await changes.loadChanges();
    old.resolve({
      is_repo: true,
      branch: "old",
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
    });
    await previous;
    expect(changes.readChanges()).toEqual({ kind: "no-repo" });
  });

  it("does not restore old Git rows when a diff finishes after the workspace resets", async () => {
    const diff = deferred<string>();
    bridge.gitStatus.mockResolvedValueOnce({
      is_repo: true,
      branch: "old",
      staged: [],
      unstaged: [{ path: "old.ts", x: " ", y: "M" }],
      untracked: [],
      conflicts: [],
    });
    bridge.gitDiff.mockReturnValueOnce(diff.promise);
    const previous = changes.loadChanges();
    await Promise.resolve();
    changes.resetChanges();
    diff.resolve("--- a/old.ts\n+++ b/old.ts\n@@ -1 +1 @@\n-old\n+new");
    await previous;
    expect(changes.readChanges()).toEqual({ kind: "reading" });
  });

  it("does not repopulate task or problem rows after the workspace resets", async () => {
    const oldTasks = deferred<string | null>();
    const oldCheck = deferred<{ code: number; stdout: string; stderr: string }>();
    bridge.fsReadText.mockReturnValueOnce(oldTasks.promise);
    bridge.runCheck.mockReturnValueOnce(oldCheck.promise);
    const discovery = tasks.discoverTasks("/old");
    const check = problems.runProblemCheck("tsc", "/old");
    tasks.resetTasks();
    problems.resetProblems();
    oldTasks.resolve('{"tasks":[{"label":"old task","type":"shell","command":"echo old"}]}');
    oldCheck.resolve({ code: 1, stdout: "old.ts(1,1): error TS2304: Unknown name", stderr: "" });
    await Promise.all([discovery, check]);
    expect(tasks.readTasks()).toMatchObject({ tasks: [], root: null });
    expect(problems.readProblems()).toMatchObject({ byFile: {}, last: null });
  });

  it("retains previous findings when a check fails before producing locations", async () => {
    bridge.runCheck.mockResolvedValueOnce({
      code: 1,
      stderr: "",
      stdout: "src/a.py:1:1: F401 unused import",
    });
    await problems.runProblemCheck("ruff", "/w");
    const previous = problems.readProblems().byFile;
    bridge.runCheck.mockResolvedValueOnce({
      code: 2,
      stderr: "Invalid project configuration",
      stdout: "",
    });
    await problems.runProblemCheck("ruff", "/w");
    expect(problems.readProblems().error).toContain("Invalid project configuration");
    expect(problems.readProblems().byFile).toBe(previous);
    bridge.runCheck.mockResolvedValueOnce({ code: 0, stderr: "", stdout: "All checks passed!" });
    await problems.runProblemCheck("ruff", "/w");
    expect(problems.readProblems()).toMatchObject({
      byFile: {},
      last: { code: 0, count: 0 },
      error: null,
    });
  });
});
