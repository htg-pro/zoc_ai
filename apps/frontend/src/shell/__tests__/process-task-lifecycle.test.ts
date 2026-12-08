// Feature: zoc-agent-chat-rebuild.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
const bridge = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  fsReadText: vi.fn(),
  runTaskCommand: vi.fn(),
}));
vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("@/lib/terminal-manager", () => ({
  getTerminalOutput: () => "",
  disposeTerminal: vi.fn(),
}));
import { bindDockWorkspace, readDock, resetDock, runTask } from "../dock-store";
import {
  discoverTasks,
  processTaskUnavailable,
  readTasks,
  resetTasks,
  runDiscoveredTask,
} from "../tasks-store";
import { parseTasksJson, resolveProcessTask } from "@/lib/tasks";
import {
  __resetTrustForTests,
  addToAllowlist,
  getAuditLog,
  removeFromAllowlist,
  setRunMode,
  setTrust,
  setTrustWorkspace,
  setCapability,
  subscribeTrust,
} from "@/lib/trust";

beforeEach(() => {
  vi.stubGlobal("localStorage", undefined);
  __resetTrustForTests();
  for (const root of ["/workspace with spaces", "/workspace", "/old", "/new"]) {
    setTrustWorkspace(root);
    setTrust("trusted");
    setRunMode("allowlist");
    addToAllowlist("commandAllowlist", "node");
  }
  resetDock();
  resetTasks();
  vi.clearAllMocks();
  bridge.isTauri.mockReturnValue(true);
  bridge.fsReadText.mockImplementation(async (path: string) =>
    path.endsWith(".zoc/tasks.json")
      ? JSON.stringify({
          tasks: [
            {
              type: "process",
              label: "check",
              command: "node",
              args: ["${workspaceFolder}/check.js", "a b"],
              options: { cwd: "${workspaceFolder}" },
            },
          ],
        })
      : null,
  );
  bridge.runTaskCommand.mockResolvedValue({ stdout: "checked", stderr: "", code: 0 });
});
afterEach(() => {
  vi.unstubAllGlobals();
  __resetTrustForTests();
});

test("task availability reads its own workspace policy without adding audit entries", async () => {
  await discoverTasks("/workspace");
  setTrustWorkspace("/another restricted workspace");
  expect(processTaskUnavailable("zoc:check", "/workspace")).toBeNull();
  expect(getAuditLog()).toEqual([]);
  expect(await runDiscoveredTask("zoc:check", "/workspace")).toBe(true);
  expect(getAuditLog()).toEqual([
    expect.objectContaining({
      kind: "task",
      target: "/workspace",
      name: 'node /workspace/check.js "a b"',
      effect: "allow",
    }),
  ]);
});

test("restricted, ask, unallowlisted and sandbox policies prevent task dispatch", async () => {
  await discoverTasks("/workspace");
  setTrustWorkspace("/workspace");
  setTrust("restricted");
  expect(processTaskUnavailable("zoc:check", "/workspace")).toContain("Workspace is restricted");
  expect(await runDiscoveredTask("zoc:check", "/workspace")).toBe(false);
  setTrust("trusted");
  setRunMode("ask");
  expect(processTaskUnavailable("zoc:check", "/workspace")).toBeNull();
  removeFromAllowlist("commandAllowlist", "node");
  expect(processTaskUnavailable("zoc:check", "/workspace")).toContain("Ask-every-time");
  setRunMode("sandboxed");
  expect(processTaskUnavailable("zoc:check", "/workspace")).toContain("Can't be sandboxed");
  setTrustWorkspace("/unallowlisted");
  setTrust("trusted");
  setRunMode("allowlist");
  await discoverTasks("/unallowlisted");
  expect(processTaskUnavailable("zoc:check", "/unallowlisted")).toContain("Not on the allowlist");
  expect(bridge.runTaskCommand).not.toHaveBeenCalled();
});

test("revoking permission after availability blocks direct execution and records the denial", async () => {
  await discoverTasks("/workspace");
  expect(processTaskUnavailable("zoc:check", "/workspace")).toBeNull();
  setTrustWorkspace("/workspace");
  setTrust("restricted");
  expect(await runTask("node", ["check.js"], "/workspace")).toBe(false);
  expect(bridge.runTaskCommand).not.toHaveBeenCalled();
  expect(readDock()).toMatchObject({
    runningTask: null,
    lastTask: { done: true, exitCode: null, stderr: expect.stringContaining("restricted") },
  });
  expect(getAuditLog()).toEqual([expect.objectContaining({ effect: "deny", kind: "task" })]);
});

test("an audit listener cannot revoke trust and still dispatch the native process", async () => {
  await discoverTasks("/workspace");
  setTrustWorkspace("/workspace");
  const unsubscribe = subscribeTrust(() => {
    if (getAuditLog().length === 0) return;
    unsubscribe();
    setTrust("restricted");
  });
  expect(await runDiscoveredTask("zoc:check", "/workspace")).toBe(false);
  expect(bridge.runTaskCommand).not.toHaveBeenCalled();
  expect(readDock().lastTask?.stderr).toContain("restricted");
  expect(readTasks().running).toBeNull();
  unsubscribe();
});

test("process capability switches inspect exact arguments and absolute executable paths", async () => {
  bindDockWorkspace("/workspace");
  setTrustWorkspace("/workspace");
  setRunMode("all");
  expect(await runTask("/usr/bin/npm", ["install"], "/workspace")).toBe(false);
  expect(readDock().lastTask?.stderr).toContain("Installing packages is off");
  setCapability("autoRunTests", false);
  expect(await runTask("C:\\tools\\cargo.exe", ["test"], "/workspace")).toBe(false);
  expect(readDock().lastTask?.stderr).toContain("Running tests automatically is off");
  expect(bridge.runTaskCommand).not.toHaveBeenCalled();
  expect(await runTask("/usr/bin/npm", ["install something"], "/workspace")).toBe(true);
  expect(bridge.runTaskCommand).toHaveBeenCalledWith(
    "/usr/bin/npm",
    ["install something"],
    "/workspace",
  );
});

test("process task variables keep exact arguments and record selection", async () => {
  await discoverTasks("/workspace with spaces");
  expect(await runDiscoveredTask("zoc:check", "/workspace with spaces")).toBe(true);
  expect(bridge.runTaskCommand).toHaveBeenCalledWith(
    "node",
    ["/workspace with spaces/check.js", "a b"],
    "/workspace with spaces",
  );
  expect(readTasks()).toMatchObject({ selectedId: "zoc:check", running: null });
  expect(readDock().lastTask).toMatchObject({
    root: "/workspace with spaces",
    stdout: "checked",
    done: true,
  });
});

test("one native task remains occupied across a workspace switch and late output is discarded", async () => {
  let finish!: (value: { stdout: string; stderr: string; code: number }) => void;
  bridge.runTaskCommand.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await discoverTasks("/old");
  const running = runDiscoveredTask("zoc:check", "/old");
  expect(readTasks().running).toBe("check");
  expect(await runDiscoveredTask("zoc:check", "/old")).toBe(false);
  await discoverTasks("/new");
  expect(processTaskUnavailable("zoc:check", "/new")).toContain("still running");
  expect(await runDiscoveredTask("zoc:check", "/new")).toBe(false);
  finish({ stdout: "old result", stderr: "", code: 1 });
  await running;
  expect(readDock().lastTask).toBeNull();
  expect(readDock().runningTask).toBeNull();
  expect(await runDiscoveredTask("zoc:check", "/new")).toBe(true);
  expect(readDock().lastTask?.root).toBe("/new");
  expect(bridge.runTaskCommand).toHaveBeenCalledTimes(2);
});

test("root generation prevents an old result after switching away and back", async () => {
  let finish!: (value: { stdout: string; stderr: string; code: number }) => void;
  bridge.runTaskCommand.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  bindDockWorkspace("/workspace");
  const running = runTask("node", ["check.js"], "/workspace");
  bindDockWorkspace("/other");
  bindDockWorkspace("/workspace");
  finish({ stdout: "stale", stderr: "", code: 0 });
  await running;
  expect(readDock().lastTask).toBeNull();
});

test("shell tasks and unsupported variables remain inspectable with actionable reasons", () => {
  const [shell, variable] = parseTasksJson(
    JSON.stringify({
      tasks: [
        { type: "shell", label: "shell", command: "node && echo done" },
        { type: "process", label: "variable", command: "node", args: ["${env:HOME}"] },
      ],
    }),
    "vscode",
  );
  expect(resolveProcessTask(shell, "/workspace")).toMatchObject({
    ok: false,
    reason: expect.stringContaining("Shell tasks"),
  });
  expect(resolveProcessTask(variable, "/workspace")).toMatchObject({
    ok: false,
    reason: expect.stringContaining("${env:HOME}"),
  });
  expect(
    resolveProcessTask({ ...variable, args: [], command: "npm run build" }, "/workspace"),
  ).toMatchObject({ ok: false, reason: expect.stringContaining("executable") });
  expect(bridge.runTaskCommand).not.toHaveBeenCalled();
});

test("process commands are unavailable in the browser preview", async () => {
  await discoverTasks("/workspace");
  bridge.isTauri.mockReturnValue(false);
  expect(processTaskUnavailable("zoc:check", "/workspace")).toContain("desktop application");
  expect(await runDiscoveredTask("zoc:check", "/workspace")).toBe(false);
  expect(bridge.runTaskCommand).not.toHaveBeenCalled();
});

test("malformed task rows cannot break discovery or silently enable invalid options", () => {
  const tasks = parseTasksJson(
    JSON.stringify({
      tasks: [
        null,
        4,
        [],
        { label: "bad options", type: "process", command: "node", options: "bad" },
      ],
    }),
    "zoc",
  );
  expect(tasks).toHaveLength(1);
  expect(resolveProcessTask(tasks[0], "/workspace")).toMatchObject({
    ok: false,
    reason: "Task options must be an object.",
  });
});
