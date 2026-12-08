import { patchWorkingPage, resetWorkingPage } from "@/screens/working-page-store";
import { setActiveEditor } from "../editor-actions";
import type { RuntimeCommandRequest } from "@zoc-studio/shared-types";
import { test, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createDefaultPluginSandbox,
  initPluginRuntime,
  reconcilePlugins,
  runPluginTerminalCommand,
} from "../plugin-runtime";
import type { HostMessage, PluginSandbox, SandboxWorker, WorkerMessage } from "../plugins-sandbox";
import {
  __resetPluginHostForTests,
  getPlugin,
  installPlugin,
  registerPluginCommand,
  reloadSavedPlugins,
  setPluginEnabled,
} from "../plugins";
import { __resetTrustForTests, setRunMode, setTrust, setTrustWorkspace } from "../trust";
import { getCommand } from "../commands";

const realLocalStorage = globalThis.localStorage;

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

class FakeSandbox implements PluginSandbox {
  loaded: Array<[string, string]> = [];
  stopped: string[] = [];
  invoked: Array<[string, string]> = [];
  private live = new Set<string>();
  load(id: string, code: string): void {
    this.loaded.push([id, code]);
    this.live.add(id);
    for (const command of getPlugin(id)?.manifest.contributes.commands ?? []) {
      registerPluginCommand(id, command.id);
    }
  }
  invokeCommand(id: string, commandId: string): void {
    this.invoked.push([id, commandId]);
  }
  stop(id: string): void {
    this.stopped.push(id);
    this.live.delete(id);
  }
  stopAll(): void {
    for (const id of [...this.live]) this.stop(id);
  }
  running(): ReadonlySet<string> {
    return new Set(this.live);
  }
}

const CODED_PLUGIN = {
  id: "coded",
  name: "Coded",
  version: "1.0.0",
  contributes: { commands: [{ id: "coded.hello", title: "Hello" }] },
};
const CODE = "zoc.commands.register('coded.hello', function(){});";

beforeEach(() => {
  resetWorkingPage();
  vi.stubGlobal("localStorage", fakeStorage());
  __resetPluginHostForTests();
  __resetTrustForTests();
  setTrustWorkspace("/workspace");
  setTrust("trusted");
  setRunMode("all"); // plugin command execution is allowed
});
afterEach(() => {
  resetWorkingPage();
  setActiveEditor(null);
  vi.stubGlobal("localStorage", realLocalStorage);
  __resetPluginHostForTests();
  __resetTrustForTests();
});

test("reconcilePlugins loads new desired, stops removed, keeps running", () => {
  const plan = reconcilePlugins(
    new Set(["a", "b"]),
    new Map([
      ["b", "codeB"],
      ["c", "codeC"],
    ]),
  );
  expect(plan.load).toEqual([["c", "codeC"]]);
  expect(plan.stop).toEqual(["a"]);
});

test("initPluginRuntime loads enabled coded plugins and reconciles on change", () => {
  installPlugin(CODED_PLUGIN, "zip", CODE);
  const sandbox = new FakeSandbox();
  const dispose = initPluginRuntime(sandbox);

  expect(sandbox.loaded).toContainEqual(["coded", CODE]); // loaded on init

  setPluginEnabled("coded", false); // disable → reconcile stops the worker
  expect(sandbox.stopped).toContain("coded");

  dispose();
});

test("a contributed command invokes the sandbox handler through the invoker", () => {
  installPlugin(CODED_PLUGIN, "zip", CODE);
  const sandbox = new FakeSandbox();
  const dispose = initPluginRuntime(sandbox);

  getCommand("coded.hello")?.run();
  expect(sandbox.invoked).toContainEqual(["coded", "coded.hello"]);
  dispose();
});

test("a restricted workspace blocks command invocation (no sandbox call)", () => {
  installPlugin(CODED_PLUGIN, "zip", CODE);
  const sandbox = new FakeSandbox();
  const dispose = initPluginRuntime(sandbox);

  setTrust("restricted"); // plugin execution is denied by the permission engine
  expect(() => getCommand("coded.hello")?.run()).toThrow("Workspace is restricted");
  expect(sandbox.invoked).toEqual([]); // gated: never routed to the worker
  dispose();
});

test("same-id code updates stop and reload the worker", () => {
  installPlugin(CODED_PLUGIN, "zip", CODE);
  const sandbox = new FakeSandbox();
  const dispose = initPluginRuntime(sandbox);
  const revisedCode = `${CODE}\n// revision two`;

  installPlugin({ ...CODED_PLUGIN, version: "1.1.0" }, "zip", revisedCode);

  expect(sandbox.stopped).toContain("coded");
  expect(sandbox.loaded).toContainEqual(["coded", revisedCode]);
  expect(getCommand("coded.hello")).toBeDefined();
  dispose();
});

test("dispose detaches the invoker and stops all workers", () => {
  installPlugin(CODED_PLUGIN, "zip", CODE);
  const sandbox = new FakeSandbox();
  const dispose = initPluginRuntime(sandbox);
  dispose();
  expect(sandbox.stopped).toContain("coded");
  // After dispose the invoker is detached, so a command run routes nowhere.
  sandbox.invoked = [];
  getCommand("coded.hello")?.run();
  expect(sandbox.invoked).toEqual([]);
});

test("extension command admission preserves argv, then mounts and awaits the canonical owner", async () => {
  const order: string[] = [];
  const admit = vi.fn(async (_request: RuntimeCommandRequest) => {
    order.push("admit");
    return { runId: "run_ext", sessionId: "s_ext" };
  });
  const present = vi.fn(async () => {
    order.push("present");
  });
  const wait = vi.fn(async () => {
    order.push("wait");
    return { exitCode: 0, stdout: "done", stderr: "", timedOut: false };
  });
  const cancel = vi.fn(async () => {});
  const controller = new AbortController();
  const result = await runPluginTerminalCommand(
    { command: "python", args: ["safe script.py", "$(dangerous)", ""], cwd: "src", timeoutMs: 100 },
    {
      workspaceRoot: "/workspace",
      owner: { pluginId: "coded", invocationId: "invocation-1", signal: controller.signal },
      qualify: async () => ({
        endpoint: { baseUrl: "http://runtime", port: 1, token: "token" },
        capability: {
          schemaVersion: 1,
          workspaceRoot: "/workspace",
          workspaceGeneration: "launch-1",
          supported: true,
          reason: null,
          strictArgv: true,
          isolationRequired: true,
          approvalScope: "call",
        },
      }),
      createSession: async () => ({ id: "s_ext" }),
      admit,
      present,
      wait,
      cancel,
    },
  );
  expect(result.stdout).toBe("done");
  expect(order).toEqual(["admit", "present", "wait"]);
  expect(admit.mock.calls[0]?.[0]).toMatchObject({
    command: "python",
    args: ["safe script.py", "$(dangerous)", ""],
    cwd: "src",
    pluginId: "coded",
    idempotencyKey: "extension:invocation-1",
    workspaceGeneration: "launch-1",
  });
  expect(cancel).not.toHaveBeenCalled();
});

test("legacy shell strings fail before any admission", async () => {
  const qualify = vi.fn();
  await expect(runPluginTerminalCommand("printf test", { qualify })).rejects.toThrow(
    "Shell command strings are unsupported",
  );
  expect(qualify).not.toHaveBeenCalled();
});

test("presentation failure and worker cancellation cancel the admitted command", async () => {
  const controller = new AbortController();
  const cancel = vi.fn(async () => {});
  const common = {
    workspaceRoot: "/workspace",
    owner: { pluginId: "coded", invocationId: "invoke-cancel", signal: controller.signal },
    qualify: async () => ({
      endpoint: { baseUrl: "http://runtime", port: 1, token: "token" },
      capability: {
        schemaVersion: 1 as const,
        workspaceRoot: "/workspace",
        workspaceGeneration: "launch-1",
        supported: true,
        reason: null,
        strictArgv: true as const,
        isolationRequired: true as const,
        approvalScope: "call" as const,
      },
    }),
    createSession: async () => ({ id: "s_ext" }),
    admit: async () => ({ runId: "run_cancel", sessionId: "s_ext" }),
    cancel,
  };
  const wait = vi.fn();
  await expect(
    runPluginTerminalCommand(
      { command: "test", args: [] },
      {
        ...common,
        present: async () => {
          throw new Error("foreign workspace");
        },
        wait,
      },
    ),
  ).rejects.toThrow("foreign workspace");
  expect(cancel).toHaveBeenCalledWith("run_cancel");
  expect(wait).not.toHaveBeenCalled();
  cancel.mockClear();
  await expect(
    runPluginTerminalCommand(
      { command: "test", args: [] },
      {
        ...common,
        present: async () => {
          controller.abort(new Error("worker stopped"));
        },
        wait,
      },
    ),
  ).rejects.toThrow("worker stopped");
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("foreign persisted code reload revokes the old worker even with unchanged plugin version", () => {
  installPlugin(CODED_PLUGIN, "zip", CODE);
  const sandbox = new FakeSandbox();
  const dispose = initPluginRuntime(sandbox);
  const key = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  ).find((item) => item?.includes("plugin") && localStorage.getItem(item)?.includes(CODE));
  expect(key).toBeTruthy();
  const raw = localStorage.getItem(key!)!;
  const changedCode = CODE.replace("function(){}", "function(){ return 1; }");
  localStorage.setItem(key!, raw.replace(CODE, changedCode));
  reloadSavedPlugins();
  expect(sandbox.stopped).toContain("coded");
  expect(sandbox.loaded.at(-1)).toEqual(["coded", changedCode]);
  dispose();
});

test("default plugin storage namespaces values by the owning worker", async () => {
  class BridgeWorker implements SandboxWorker {
    static instances: BridgeWorker[] = [];
    posted: HostMessage[] = [];
    onmessage: ((event: { data: WorkerMessage }) => void) | null = null;
    onerror: ((event: { message?: string }) => void) | null = null;
    constructor() {
      BridgeWorker.instances.push(this);
    }
    postMessage(message: HostMessage): void {
      this.posted.push(message);
      if (message.type === "load") {
        this.onmessage?.({ data: { type: "ready", pluginId: message.pluginId } });
      }
    }
    terminate(): void {}
    emit(message: WorkerMessage): void {
      this.onmessage?.({ data: message });
    }
  }

  const originalWorker = globalThis.Worker;
  vi.stubGlobal("Worker", BridgeWorker as unknown as typeof Worker);
  try {
    const sandbox = createDefaultPluginSandbox(async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
    }));
    sandbox.load("plugin.one", "code");
    sandbox.load("plugin.two", "code");
    const [one, two] = BridgeWorker.instances;
    one.emit({
      type: "api-request",
      pluginId: "spoofed",
      reqId: 1,
      api: "storage",
      method: "set",
      args: ["shared", "one"],
    });
    two.emit({
      type: "api-request",
      pluginId: "spoofed",
      reqId: 2,
      api: "storage",
      method: "set",
      args: ["shared", "two"],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    one.posted.length = 0;
    two.posted.length = 0;

    one.emit({
      type: "api-request",
      pluginId: "plugin.two",
      reqId: 3,
      api: "storage",
      method: "get",
      args: ["shared"],
    });
    two.emit({
      type: "api-request",
      pluginId: "plugin.one",
      reqId: 4,
      api: "storage",
      method: "get",
      args: ["shared"],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(one.posted).toContainEqual({ type: "api-response", reqId: 3, ok: true, value: "one" });
    expect(two.posted).toContainEqual({ type: "api-response", reqId: 4, ok: true, value: "two" });
    sandbox.stopAll();
  } finally {
    vi.stubGlobal("Worker", originalWorker);
  }
});

test("worker activation cannot read or edit a restricted workspace editor", async () => {
  class EditorWorker implements SandboxWorker {
    static instance: EditorWorker;
    posted: HostMessage[] = [];
    onmessage: ((event: { data: WorkerMessage }) => void) | null = null;
    onerror = null;
    constructor() {
      EditorWorker.instance = this;
    }
    postMessage(message: HostMessage) {
      this.posted.push(message);
    }
    terminate() {}
  }
  const originalWorker = globalThis.Worker;
  vi.stubGlobal("Worker", EditorWorker);
  const getValue = vi.fn(() => "private document");
  const executeEdits = vi.fn(() => true);
  const pushUndoStop = vi.fn(() => true);
  setActiveEditor({
    getModel: () => ({ getValue, getValueInRange: getValue, getFullModelRange: () => ({}) }),
    getSelection: () => ({}),
    executeEdits,
    pushUndoStop,
  });
  patchWorkingPage({ workspaceRoot: "/workspace" });
  setTrust("restricted");
  const sandbox = createDefaultPluginSandbox();
  sandbox.load("reader", "code");
  try {
    for (const [reqId, method, args] of [
      [1, "getText", []],
      [2, "getSelection", []],
      [3, "setText", ["replacement"]],
    ] as const)
      EditorWorker.instance.onmessage?.({
        data: {
          type: "api-request",
          pluginId: "spoofed",
          reqId,
          api: "editor",
          method,
          args: [...args],
        },
      });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getValue).not.toHaveBeenCalled();
    expect(executeEdits).not.toHaveBeenCalled();
    expect(
      EditorWorker.instance.posted.filter((message) => message.type === "api-response"),
    ).toHaveLength(3);
    setTrust("trusted");
    setRunMode("ask");
    EditorWorker.instance.onmessage?.({
      data: {
        type: "api-request",
        pluginId: "reader",
        reqId: 4,
        api: "editor",
        method: "getText",
        args: [],
      },
    });
    EditorWorker.instance.onmessage?.({
      data: {
        type: "api-request",
        pluginId: "reader",
        reqId: 5,
        api: "editor",
        method: "setText",
        args: ["blocked change"],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getValue).toHaveBeenCalledOnce();
    expect(executeEdits).not.toHaveBeenCalled();
    setRunMode("all");
    EditorWorker.instance.onmessage?.({
      data: {
        type: "api-request",
        pluginId: "reader",
        reqId: 6,
        api: "editor",
        method: "setText",
        args: ["allowed change"],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(executeEdits).toHaveBeenCalledWith("zoc.extension.setText", [
      expect.objectContaining({ text: "allowed change" }),
    ]);
    expect(pushUndoStop).toHaveBeenCalledTimes(2);
  } finally {
    sandbox.stopAll();
    vi.stubGlobal("Worker", originalWorker);
  }
});
