/**
 * Plugin runtime wiring (Part 5.1, task 4.1). Connects the plugin lifecycle
 * (`plugins.ts`) to the execution sandbox (`plugins-sandbox.ts`): loads a
 * worker for every enabled plugin that carries contribution code, stops
 * workers for disabled/removed plugins, and routes contributed-command
 * invocation into the owning worker. `createDefaultPluginSandbox` builds the
 * sandbox with real host dependencies (permission-gated terminal, editor,
 * storage, ui).
 */
import { getActiveSelection, getActiveText, setActiveText } from "./editor-actions";
import { readWorkingPage } from "@/screens/working-page-store";
import { presentExtensionRun } from "./extension-run-presentation";
import {
  commandCapability,
  postCommandRun,
  postAgentCancel,
  waitForCommandRun,
} from "./canonical-run-client";
import { getWorkspaceServicesClient } from "./workspace-services-client";
import {
  parsePluginCommand,
  type PluginCommandInput,
  type PluginCommandOwner,
  type PluginCommandResult,
} from "./plugin-command";
import type { Decision } from "./permissions-engine";
import {
  createPluginSandbox,
  type PluginSandbox,
  type SandboxDeps,
  type SandboxWorker,
} from "./plugins-sandbox";
import {
  clearPluginCommandRegistrations,
  getPlugins,
  registerPluginCommand,
  reportPluginError,
  setPluginCommandInvoker,
  subscribePlugins,
} from "./plugins";
import { checkAction, getTrustConfig } from "./trust";
import { notify } from "./notify";

export interface ReconcilePlan {
  load: Array<[string, string]>;
  stop: string[];
}

/** Pure: given the running workers and the desired (enabled+coded) set, the
 *  plugins to load (id+code) and to stop. */
export function reconcilePlugins(
  running: ReadonlySet<string>,
  desired: ReadonlyMap<string, string>,
  runningCode?: ReadonlyMap<string, string>,
  desiredRevision?: ReadonlyMap<string, string>,
): ReconcilePlan {
  const load: Array<[string, string]> = [];
  const stop: string[] = [];
  for (const [id, code] of desired) {
    const targetRevision = desiredRevision?.get(id) ?? code;
    if (!running.has(id)) {
      load.push([id, code]);
    } else if (runningCode && runningCode.get(id) !== targetRevision) {
      stop.push(id);
      load.push([id, code]);
    }
  }
  for (const id of running) {
    if (!desired.has(id)) stop.push(id);
  }
  return { load, stop };
}

/** The plugins that should have a live worker: enabled, not errored, with code. */
export function desiredPluginWorkers(): Map<string, string> {
  const desired = new Map<string, string>();
  for (const plugin of getPlugins()) {
    if (plugin.enabled && !plugin.errored && plugin.code) {
      desired.set(plugin.manifest.id, plugin.code);
    }
  }
  return desired;
}

function desiredPluginWorkerRevisions(): Map<string, string> {
  const desired = new Map<string, string>();
  for (const plugin of getPlugins()) {
    if (plugin.enabled && !plugin.errored && plugin.code) {
      desired.set(plugin.manifest.id, String(plugin.revision));
    }
  }
  return desired;
}

/**
 * Wire the sandbox to the plugin lifecycle. Returns a disposer that detaches
 * the subscription, clears the command invoker, and stops every worker.
 */
export function initPluginRuntime(sandbox: PluginSandbox): () => void {
  const runningCode = new Map<string, string>();
  const reconcile = (): void => {
    const desired = desiredPluginWorkers();
    const desiredRevisions = desiredPluginWorkerRevisions();
    const { load, stop } = reconcilePlugins(
      sandbox.running(),
      desired,
      runningCode,
      desiredRevisions,
    );
    for (const id of stop) {
      clearPluginCommandRegistrations(id);
      sandbox.stop(id);
      runningCode.delete(id);
    }
    for (const [id, code] of load) {
      runningCode.set(id, desiredRevisions.get(id) ?? code);
      sandbox.load(id, code);
      if (!sandbox.running().has(id)) runningCode.delete(id);
    }
  };
  setPluginCommandInvoker((pluginId, commandId) => sandbox.invokeCommand(pluginId, commandId));
  reconcile();
  const unsubscribe = subscribePlugins(reconcile);
  return () => {
    unsubscribe();
    setPluginCommandInvoker(null);
    for (const id of sandbox.running()) clearPluginCommandRegistrations(id);
    sandbox.stopAll();
    runningCode.clear();
  };
}

export interface PluginTerminalRunOptions {
  workspaceRoot?: string;
  owner?: PluginCommandOwner;
  qualify?: typeof commandCapability;
  admit?: typeof postCommandRun;
  present?: typeof presentExtensionRun;
  wait?: typeof waitForCommandRun;
  cancel?: typeof postAgentCancel;
  createSession?: (workspaceRoot: string, pluginId: string) => Promise<{ id: string }>;
}

/** Exact argv, human approval, durable history and cancellation share the canonical runtime. */
export async function runPluginTerminalCommand(
  raw: unknown,
  options: PluginTerminalRunOptions = {},
): Promise<PluginCommandResult> {
  const input = parsePluginCommand(raw);
  const workspaceRoot = options.workspaceRoot ?? readWorkingPage().workspaceRoot;
  if (!workspaceRoot)
    throw new Error("Open a trusted workspace before running an extension command.");
  const owner = options.owner ?? {
    pluginId: "extension",
    invocationId: crypto.randomUUID(),
    signal: new AbortController().signal,
  };
  owner.signal.throwIfAborted();
  const policy = getTrustConfig(workspaceRoot);
  const verdict = checkAction(
    {
      kind: "terminal",
      name: input.command,
      argv: [input.command, ...input.args],
      ...(input.cwd ? { target: input.cwd } : {}),
    },
    workspaceRoot,
  );
  if (verdict.effect === "deny") throw new Error(verdict.reason);
  const { endpoint, capability } = await (options.qualify ?? commandCapability)(
    workspaceRoot,
    owner.signal,
  );
  owner.signal.throwIfAborted();
  const createSession =
    options.createSession ??
    (async (root: string, pluginId: string) => {
      const client = await getWorkspaceServicesClient();
      return client.createSession({
        title: `Extension ${pluginId}: ${input.command}`.slice(0, 200),
        workspace_root: root,
        provider: "extension-command",
        model: "command",
      });
    });
  const session = await createSession(workspaceRoot, owner.pluginId);
  owner.signal.throwIfAborted();
  const request = {
    ...input,
    sessionId: session.id,
    pluginId: owner.pluginId,
    userMessageId: `user_extension_${owner.invocationId}`,
    idempotencyKey: `extension:${owner.invocationId}`,
    workspaceRoot,
    workspaceGeneration: capability.workspaceGeneration,
    policy: {
      trust: policy.trust,
      runMode: policy.runMode,
      commandAllowlist: [...policy.commandAllowlist],
      mcpAllowlist: [...policy.mcpAllowlist],
      networkAllowlist: [...policy.networkAllowlist],
      protectDeletions: policy.protectDeletions,
      protectDotfiles: policy.protectDotfiles,
      protectExternal: policy.protectExternal,
    },
  };
  const admitted = await (options.admit ?? postCommandRun)(request, endpoint, owner.signal);
  let cancellation: Promise<void> | undefined;
  const cancel = () => {
    cancellation ??= (options.cancel ?? postAgentCancel)(admitted.runId);
    void cancellation.catch(() => undefined);
  };
  owner.signal.addEventListener("abort", cancel, { once: true });
  try {
    if (owner.signal.aborted) {
      cancel();
      owner.signal.throwIfAborted();
    }
    await (options.present ?? presentExtensionRun)({ ...admitted, workspaceRoot });
    owner.signal.throwIfAborted();
    return await (options.wait ?? waitForCommandRun)(admitted.runId, owner.signal);
  } catch (error) {
    cancel();
    try {
      await cancellation;
    } catch (failure) {
      throw new Error(
        `The command could not complete and cancellation failed: ${failure instanceof Error ? failure.message : String(failure)}. Inspect run ${admitted.runId} before retrying.`,
      );
    }
    throw error;
  } finally {
    owner.signal.removeEventListener("abort", cancel);
  }
}

function pluginStoragePart(value: string): string {
  return encodeURIComponent(value).replace(/\./g, "%2E");
}

function pluginStorageKey(pluginId: string, key: string): string {
  if (!pluginId || key.length === 0 || key.length > 256) {
    throw new Error("Plugin storage keys must contain 1–256 characters.");
  }
  return `zoc.plugin.kv.${pluginStoragePart(pluginId)}.${pluginStoragePart(key)}`;
}

function requirePluginEditorAccess(write: boolean): void {
  const root = readWorkingPage().workspaceRoot;
  if (!root || getTrustConfig(root).trust !== "trusted")
    throw new Error("Extension editor access requires an open trusted workspace.");
  const decision = checkAction(
    { kind: "plugin", name: write ? "editor.setText" : "editor.read", readOnly: !write },
    root,
  );
  if (decision.effect !== "allow") throw new Error(decision.reason);
}

/**
 * Build a sandbox with real worker, editor, namespaced
 * storage, command-registration, and failure-isolation dependencies.
 */
export function createDefaultPluginSandbox(
  runTerminal?: (
    command: PluginCommandInput,
    owner: PluginCommandOwner,
  ) => Promise<PluginCommandResult>,
): PluginSandbox {
  const deps: SandboxDeps = {
    workerFactory: () =>
      new Worker("/plugin-host.js", { type: "module" }) as unknown as SandboxWorker,
    checkTerminalPermission: (command): Decision =>
      checkAction(
        {
          kind: "terminal",
          name: command.command,
          argv: [command.command, ...command.args],
          ...(command.cwd ? { target: command.cwd } : {}),
        },
        readWorkingPage().workspaceRoot,
      ),
    ...(runTerminal ? {} : { terminalApproval: "canonical" as const }),
    runTerminal: runTerminal ?? ((command, owner) => runPluginTerminalCommand(command, { owner })),
    editor: {
      getText: () => {
        requirePluginEditorAccess(false);
        return getActiveText();
      },
      setText: (text: string) => {
        requirePluginEditorAccess(true);
        setActiveText(text);
      },
      getSelection: () => {
        requirePluginEditorAccess(false);
        return getActiveSelection() ?? "";
      },
    },
    storage: {
      get: (pluginId: string, key: string) => {
        const raw = localStorage.getItem(pluginStorageKey(pluginId, key));
        if (raw == null) return undefined;
        if (raw.length > 64 * 1024) throw new Error("Stored plugin value exceeds 64 KiB.");
        return JSON.parse(raw) as unknown;
      },
      set: (pluginId: string, key: string, value: unknown) => {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) throw new Error("Plugin storage value is not serializable.");
        if (serialized.length > 64 * 1024) throw new Error("Plugin storage value exceeds 64 KiB.");
        localStorage.setItem(pluginStorageKey(pluginId, key), serialized);
      },
    },
    ui: {
      showMessage: (message: string, level: string) => {
        if (!message.trim() || message.length > 4096)
          throw new Error("Extension messages must contain 1–4096 characters.");
        const show =
          level === "error"
            ? notify.error
            : level === "warning"
              ? notify.warning
              : level === "success"
                ? notify.success
                : notify.info;
        show(message);
      },
    },
    onRegisterCommand: (pluginId: string, commandId: string) => {
      if (!registerPluginCommand(pluginId, commandId)) {
        throw new Error(`Plugin attempted to register undeclared command: ${commandId}`);
      }
    },
    onStop: (pluginId: string) => clearPluginCommandRegistrations(pluginId),
    onError: (pluginId: string, message: string) => reportPluginError(pluginId, message),
  };
  return createPluginSandbox(deps);
}
