import { beforeEach, expect, test, vi } from "vitest";
// Feature: zoc-agent-chat-rebuild.

const mocks = vi.hoisted(() => ({
  events: [] as Array<
    | { type: "data"; chunk: string }
    | { type: "exit"; code: number | null }
    | { type: "error"; message: string }
  >,
  spawnTerminal: vi.fn(),
  stopTerminal: vi.fn(),
  streamError: null as Error | null,
  inputListeners: [] as ((data: string) => void)[],
  writeTerminal: vi.fn(async () => undefined),
}));

vi.mock("../agent-client", () => ({
  getAgentClient: async () => ({
    spawnTerminal: (...args: unknown[]) => mocks.spawnTerminal(...args),
    stopTerminal: (...args: unknown[]) => mocks.stopTerminal(...args),
    writeTerminal: mocks.writeTerminal,
    resizeTerminal: vi.fn(async () => undefined),
    terminalStream: async function* () {
      if (mocks.streamError) throw mocks.streamError;
      for (const event of mocks.events) yield event;
    },
  }),
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    loadAddon(): void {}
    open(): void {}
    write(): void {}
    writeln(): void {}
    onData(callback: (data: string) => void): void {
      mocks.inputListeners.push(callback);
    }
    focus(): void {}
    clear(): void {}
    dispose(): void {}
    registerLinkProvider(): void {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));

import {
  createTerminal,
  disposeTerminal,
  ensureTerminalCwd,
  getTerminalCwd,
  getTerminalOutput,
  getTerminalState,
  hasTerminal,
  restartTerminal,
  subscribeTerminalOutput,
  writeToTerminal,
} from "../terminal-manager";
import type { TerminalProfile } from "../store";

const PROFILE: TerminalProfile = {
  id: "test-shell",
  name: "Test shell",
  command: "/bin/sh",
  args: [],
};

beforeEach(() => {
  mocks.events = [
    { type: "data", chunk: "\u001b[31msrc/main.ts:9:2\u001b[0m\n" },
    { type: "exit", code: 0 },
  ];
  mocks.streamError = null;
  mocks.inputListeners = [];
  mocks.writeTerminal.mockClear();
  mocks.spawnTerminal.mockReset();
  mocks.spawnTerminal.mockImplementation(async (_command: string, opts: { cwd: string }) => ({
    id: "backend-1",
    cwd: opts.cwd,
  }));
  mocks.stopTerminal.mockReset();
  mocks.stopTerminal.mockResolvedValue({ id: "backend-1" });
});

test("failed spawn disables input and can recover in the same workspace", async () => {
  const id = "offline-recovery";
  mocks.spawnTerminal.mockRejectedValueOnce(new Error("backend unavailable"));
  await createTerminal(id, PROFILE, "/workspace");
  expect(getTerminalState(id)).toMatchObject({ status: "unavailable" });
  expect(getTerminalOutput(id)).toContain("backend unavailable");
  expect(getTerminalOutput(id)).not.toContain("mock terminal");
  expect(mocks.inputListeners).toHaveLength(0);
  await ensureTerminalCwd(id, PROFILE, "/workspace");
  expect(mocks.spawnTerminal).toHaveBeenCalledTimes(2);
  await disposeTerminal(id);
});

test("stream errors are actionable and explicit retry preserves captured output", async () => {
  const id = "stream-recovery";
  mocks.streamError = new Error("output disconnected");
  await createTerminal(id, PROFILE, "/workspace");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(getTerminalState(id)).toMatchObject({ status: "unavailable" });
  expect(getTerminalOutput(id)).toContain("output disconnected");
  mocks.streamError = null;
  await restartTerminal(id, PROFILE, "/workspace");
  expect(getTerminalOutput(id)).toContain("output disconnected");
  expect(mocks.stopTerminal).toHaveBeenCalledWith("backend-1");
  expect(mocks.spawnTerminal).toHaveBeenCalledTimes(2);
  await disposeTerminal(id);
});

test("latest concurrent workspace request wins and closing disposes the instance", async () => {
  const id = "workspace-reconciliation";
  await Promise.all([
    ensureTerminalCwd(id, PROFILE, "/old"),
    ensureTerminalCwd(id, PROFILE, "/new"),
  ]);
  expect(mocks.spawnTerminal).toHaveBeenCalledTimes(1);
  expect(getTerminalCwd(id)).toBe("/new");
  await disposeTerminal(id);
  expect(hasTerminal(id)).toBe(false);
});

test("scoped receipt output never enters a terminal in another workspace", async () => {
  const id = "scoped-receipts";
  await createTerminal(id, PROFILE, "/new");
  writeToTerminal(id, "old secret receipt", "/old");
  expect(getTerminalOutput(id)).not.toContain("old secret receipt");
  await disposeTerminal(id);
});

test("a server workspace mismatch is stopped and never accepts shell input", async () => {
  mocks.spawnTerminal.mockResolvedValueOnce({ id: "wrong-root", cwd: "/old" });
  await createTerminal("root-receipt", PROFILE, "/new");
  expect(mocks.stopTerminal).toHaveBeenCalledWith("wrong-root");
  expect(getTerminalState("root-receipt")).toMatchObject({ status: "unavailable" });
  expect(mocks.inputListeners).toHaveLength(0);
  await disposeTerminal("root-receipt");
});

test("deduplicates concurrent creation and publishes a plain bounded transcript", async () => {
  const id = `manager-${Date.now()}`;
  const listener = vi.fn();
  const unsubscribe = subscribeTerminalOutput(id, listener);

  await Promise.all([
    createTerminal(id, PROFILE, "/workspace"),
    createTerminal(id, PROFILE, "/workspace"),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(mocks.spawnTerminal).toHaveBeenCalledTimes(1);
  expect(getTerminalOutput(id)).toContain("src/main.ts:9:2");
  expect(getTerminalOutput(id)).not.toContain("\u001b[31m");
  expect(listener).toHaveBeenCalled();

  writeToTerminal(id, "x".repeat(70 * 1024));
  expect(getTerminalOutput(id).length).toBeLessThanOrEqual(64 * 1024);

  unsubscribe();
  await disposeTerminal(id);
  expect(mocks.stopTerminal).toHaveBeenCalledWith("backend-1");
});

test("always sends an explicit cwd to the sidecar", async () => {
  // Omitting `cwd` is what made the sidecar start the shell in its own
  // directory — the app's install/bin path in a packaged build.
  const id = `cwd-${Date.now()}`;
  await createTerminal(id, PROFILE, "/workspace/project");

  expect(mocks.spawnTerminal).toHaveBeenCalledWith(
    "/bin/sh",
    expect.objectContaining({ cwd: "/workspace/project" }),
  );
  expect(getTerminalCwd(id)).toBe("/workspace/project");
  await disposeTerminal(id);
});

test("does not spawn a PTY when no workspace is open", async () => {
  const id = `nows-${Date.now()}`;
  await createTerminal(id, PROFILE, null);

  expect(mocks.spawnTerminal).not.toHaveBeenCalled();
  expect(getTerminalCwd(id)).toBeNull();
  // The pane explains itself rather than opening a shell somewhere arbitrary.
  expect(getTerminalOutput(id)).toContain("Open a workspace folder");
  await disposeTerminal(id);
});

test("reuses a terminal already rooted in the active workspace", async () => {
  const id = `reuse-${Date.now()}`;
  await ensureTerminalCwd(id, PROFILE, "/workspace/a");
  await ensureTerminalCwd(id, PROFILE, "/workspace/a");

  expect(mocks.spawnTerminal).toHaveBeenCalledTimes(1);
  await disposeTerminal(id);
});

test("recreates the terminal when the workspace switches", async () => {
  // Previously the pane skipped any session that already had an instance, so
  // the old PTY — still sitting in the previous project — stayed attached and
  // `pwd` reported the wrong directory.
  const id = `switch-${Date.now()}`;
  await ensureTerminalCwd(id, PROFILE, "/workspace/a");
  expect(getTerminalCwd(id)).toBe("/workspace/a");

  await ensureTerminalCwd(id, PROFILE, "/workspace/b");

  expect(mocks.spawnTerminal).toHaveBeenCalledTimes(2);
  expect(mocks.spawnTerminal).toHaveBeenLastCalledWith(
    "/bin/sh",
    expect.objectContaining({ cwd: "/workspace/b" }),
  );
  expect(getTerminalCwd(id)).toBe("/workspace/b");
  // The stale PTY was torn down, not leaked.
  expect(mocks.stopTerminal).toHaveBeenCalled();
  await disposeTerminal(id);
});

test("reports a stopped terminal distinctly from a crash", async () => {
  mocks.events = [{ type: "exit", code: null, reason: "crashed" } as never];
  const crashed = `crash-${Date.now()}`;
  await createTerminal(crashed, PROFILE, "/workspace");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(getTerminalOutput(crashed)).toContain("exited unexpectedly");
  await disposeTerminal(crashed);

  mocks.events = [{ type: "exit", code: 0, reason: "stopped" } as never];
  const stopped = `stop-${Date.now()}`;
  await createTerminal(stopped, PROFILE, "/workspace");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(getTerminalOutput(stopped)).toContain("terminal stopped");
  await disposeTerminal(stopped);
});
