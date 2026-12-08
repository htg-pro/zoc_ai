// Feature: zoc-agent-chat-rebuild.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
const owner = vi.hoisted(() => ({
  root: "/workspace",
  state: { status: "unavailable", message: "Gateway offline" },
  write: vi.fn(),
  restart: vi.fn(async () => undefined),
  dispose: vi.fn(async () => undefined),
  fsRead: vi.fn(),
  runTask: vi.fn(async () => ({ stdout: "process result", stderr: "", code: 0 })),
}));
vi.mock("@/lib/terminal-manager", () => ({
  ensureTerminalCwd: vi.fn(async () => undefined),
  getTerminalCwd: () => owner.root,
  getTerminalState: () => owner.state,
  getTerminalOutput: () => "",
  subscribeTerminalState: () => () => undefined,
  mountTerminal: vi.fn(),
  unmountTerminal: vi.fn(),
  restartTerminal: owner.restart,
  disposeTerminal: owner.dispose,
  writeToTerminal: owner.write,
  clearTerminal: vi.fn(),
}));
vi.mock("@/lib/tauri-bridge", () => ({
  isTauri: () => true,
  fsReadText: owner.fsRead,
  runTaskCommand: owner.runTask,
}));
vi.mock("@/screens/working-page-store", () => ({
  useWorkingPage: () => ({ workspaceRoot: owner.root }),
}));
vi.mock("@/screens/agent-chat-store", () => ({
  isLive: () => false,
  useAgentChat: () => ({
    workspaceRoot: owner.root,
    sessionId: "session",
    mode: "code",
    turns: [
      {
        id: "turn",
        runId: "run",
        events: [],
        message: {
          id: "assistant",
          role: "assistant",
          parts: [
            {
              type: "dynamic-tool",
              toolName: "workspace_run_command",
              toolCallId: "call",
              state: "output-available",
              input: { command: "node", args: ["check.js"] },
              output: { ok: true, stdout: "agent receipt", stderr: "", exitCode: 0 },
            },
          ],
        },
      },
    ],
  }),
}));
vi.mock("@/shell/layout", () => ({
  useLayout: () => ({ terminalTab: "terminal", setTerminalTab: vi.fn(), toggleTerminal: vi.fn() }),
}));
vi.mock("@/shell/open-file", () => ({ requestOpenFile: vi.fn() }));
import { TerminalDock } from "../TerminalDock";
import { closePane, readDock, resetDock } from "../dock-store";
import { discoverTasks, resetTasks } from "../tasks-store";
import { commandAvailability, executeCommand } from "@/keyboard/command-registry";
import {
  __resetTrustForTests,
  addToAllowlist,
  setRunMode,
  setTrust,
  setTrustWorkspace,
} from "@/lib/trust";

beforeEach(() => {
  vi.stubGlobal("localStorage", undefined);
  __resetTrustForTests();
  setTrustWorkspace("/workspace");
  setTrust("trusted");
  setRunMode("allowlist");
  addToAllowlist("commandAllowlist", "node");
  cleanup();
  resetDock();
  resetTasks();
  vi.clearAllMocks();
  owner.root = "/workspace";
  owner.fsRead.mockImplementation(async (path: string) =>
    path.endsWith(".zoc/tasks.json")
      ? JSON.stringify({
          tasks: [
            {
              label: "check",
              type: "process",
              command: "node",
              args: ["${workspaceFolder}/check.js"],
            },
            { label: "shell", type: "shell", command: "echo done" },
          ],
        })
      : null,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __resetTrustForTests();
});

test("failed terminals expose a retry control and canonical output reaches the mounted view", async () => {
  render(<TerminalDock />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry terminal" }));
  await waitFor(() =>
    expect(owner.restart).toHaveBeenCalledWith(
      "terminal-1",
      expect.objectContaining({ command: "/bin/sh" }),
      "/workspace",
    ),
  );
  expect(owner.write).toHaveBeenCalledWith(
    "terminal-1",
    expect.stringContaining("agent receipt"),
    "/workspace",
  );
  expect(owner.runTask).not.toHaveBeenCalled();
});

test("palette task commands use the same mounted execution and parser guards", async () => {
  await discoverTasks("/workspace");
  render(<TerminalDock />);
  expect(
    commandAvailability("terminal.task:zoc:shell", { handlers: {}, snapshot: {} }),
  ).toMatchObject({ available: false, reason: expect.stringContaining("Shell tasks") });
  await act(async () => {
    expect(
      await executeCommand("terminal.task:zoc:check", () => ({ handlers: {}, snapshot: {} })),
    ).toMatchObject({ status: "executed" });
  });
  expect(owner.runTask).toHaveBeenCalledWith("node", ["/workspace/check.js"], "/workspace");
});

test("closing the last pane disposes it without spawning a replacement", async () => {
  render(<TerminalDock />);
  await screen.findByRole("button", { name: "Retry terminal" });
  await act(async () => {
    await closePane("terminal-1");
  });
  expect(owner.dispose).toHaveBeenCalledWith("terminal-1");
  expect(readDock().panes).toHaveLength(0);
  expect(screen.getByText("No terminal open")).toBeInTheDocument();
});
