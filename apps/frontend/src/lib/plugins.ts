/**
 * Plugin host (develop.md Phase 12).
 *
 * An internal plugin runtime: installs plugins from a manifest, persists them,
 * enables/disables them, isolates failures (a bad manifest is logged and marked
 * errored without breaking other plugins or the host), and exposes the *active*
 * contributions (commands/views) from the enabled set. Contributed commands are
 * registered into the command palette via `setContributedCommands`.
 *
 * contribution wiring — all pure/JS-testable. Executable contribution code is
 * owned by the worker runtime; manifest commands are published only while that
 * worker has registered a matching handler.
 */
import { isReservedCommand, setContributedCommands } from "@/keyboard/command-registry";
import type { Command } from "./commands";
import { parsePluginManifest, type ContributedView, type PluginManifest } from "./plugin-manifest";
import { checkAction, getTrustConfig } from "./trust";
import { evaluatePermission } from "./permissions-engine";

export type PluginSource = "folder" | "zip" | "builtin";

export interface InstalledPlugin {
  manifest: PluginManifest;
  enabled: boolean;
  source: PluginSource;
  /** Monotonic in-memory generation used to reload updated workers. */
  revision: number;
  /** Set when the plugin couldn't be activated (kept for visibility). */
  errored: boolean;
  error?: string;
  /** Contribution code executed in the sandbox worker (Part 5.1). */
  code?: string;
}

export interface PluginLogEntry {
  ts: number;
  level: "info" | "error";
  pluginId: string | null;
  message: string;
}

const STORAGE_KEY = "zoc.plugins";
const MAX_LOGS = 200;
const MAX_STORE_CHARS = 32 * 1024 * 1024;

let plugins: InstalledPlugin[] = [];
let logs: PluginLogEntry[] = [];
let loaded = false;
let nextWorkerRevision = 0;
let commandInvoker: ((pluginId: string, commandId: string) => void) | null = null;
/** Runtime registrations are intentionally session-only and disappear with the worker. */
const registeredCommands = new Map<string, Set<string>>();

export interface PluginPersistenceState {
  phase: "ready" | "load_failed" | "save_failed" | "conflict";
  reason: string | null;
  unsaved: boolean;
}

let persistence: PluginPersistenceState = { phase: "ready", reason: null, unsaved: false };
/** The exact value read by this host; refuse observed changes or unreadable records. */
let savedValue: string | null | undefined;
/** Retain inert manifest metadata from supported stored records when changing preferences. */
let storedManifests = new Map<string, unknown>();

// ── persistence ───────────────────────────────────────────────────────────
function storage(): Storage | null {
  if (typeof localStorage === "undefined") return null;
  if (typeof localStorage.getItem !== "function" || typeof localStorage.setItem !== "function") {
    return null;
  }
  return localStorage;
}

interface StoredPlugin {
  manifest: unknown;
  enabled: boolean;
  source: PluginSource;
  code?: string;
}

function persistenceFailure(
  phase: Exclude<PluginPersistenceState["phase"], "ready">,
  reason: string,
  unsaved: boolean,
): void {
  persistence = { phase, reason, unsaved };
  log("error", null, reason);
}

function persist(): boolean {
  if (savedValue === undefined) return false;
  try {
    const s = storage();
    if (!s) throw new Error("Storage unavailable");
    if (s.getItem(STORAGE_KEY) !== savedValue) {
      persistenceFailure(
        "conflict",
        "Saved extensions changed in another window. Reload saved extensions before making further changes.",
        true,
      );
      return false;
    }
    const data: StoredPlugin[] = plugins.map((p) => ({
      manifest: storedManifests.get(p.manifest.id) ?? p.manifest,
      enabled: p.enabled,
      source: p.source,
      code: p.code,
    }));
    const serialized = JSON.stringify(data);
    if (serialized.length > MAX_STORE_CHARS) throw new Error("Extension store too large");
    s.setItem(STORAGE_KEY, serialized);
    savedValue = serialized;
    persistence = { phase: "ready", reason: null, unsaved: false };
    return true;
  } catch {
    persistenceFailure(
      "save_failed",
      "Extension changes could not be saved. They apply in this window, but restarting may restore the previous settings. Free storage or restore access, then retry saving.",
      true,
    );
    return false;
  }
}

function hydrate(): void {
  if (loaded) return;
  loaded = true;
  try {
    const s = storage();
    if (!s) throw new Error("Storage unavailable");
    const raw = s.getItem(STORAGE_KEY);
    if ((raw?.length ?? 0) > MAX_STORE_CHARS) throw new Error("Extension store too large");
    const data: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(data) || data.length > 256) {
      throw new Error("Invalid extension store");
    }
    const restored: InstalledPlugin[] = [];
    const manifests = new Map<string, unknown>();
    const ids = new Set<string>();
    for (const value of data as unknown[]) {
      const entry = value as Record<string, unknown> | null;
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        Object.keys(entry).some(
          (key) => !["manifest", "enabled", "source", "code"].includes(key),
        ) ||
        typeof entry.source !== "string" ||
        !["folder", "zip", "builtin"].includes(entry.source) ||
        (entry.enabled !== undefined && typeof entry.enabled !== "boolean") ||
        (entry.code !== undefined && typeof entry.code !== "string")
      ) {
        throw new Error("Invalid stored extension");
      }
      const { manifest, errors } = parsePluginManifest(entry.manifest as object);
      if (!manifest || errors.length > 0 || ids.has(manifest.id))
        throw new Error("Invalid stored extension manifest");
      ids.add(manifest.id);
      manifests.set(manifest.id, entry.manifest);
      restored.push({
        manifest,
        enabled: entry.enabled !== false,
        source: entry.source as PluginSource,
        revision: ++nextWorkerRevision,
        errored: false,
        code: entry.code as string | undefined,
      });
    }
    plugins = restored;
    storedManifests = manifests;
    savedValue = raw;
    persistence = { phase: "ready", reason: null, unsaved: false };
  } catch {
    savedValue = undefined;
    persistenceFailure(
      "load_failed",
      "Saved extensions could not be read. No stored extension was activated and the original records were preserved. Restore storage access or repair the saved records, then retry loading.",
      false,
    );
  }
  syncContributions();
}

export function getPluginPersistenceState(): PluginPersistenceState {
  hydrate();
  return persistence;
}

/** Retry a failed write; conflicts require explicitly reloading the saved value. */
export function retryPluginPersistence(): void {
  hydrate();
  if (persistence.phase === "load_failed") {
    reloadSavedPlugins();
    return;
  }
  if (persistence.phase !== "save_failed") return;
  persist();
  emit();
}

/** Explicitly discard this window's unsaved extension changes and load durable records. */
export function reloadSavedPlugins(): void {
  plugins = [];
  storedManifests.clear();
  registeredCommands.clear();
  loaded = false;
  savedValue = undefined;
  hydrate();
}

// ── logs ────────────────────────────────────────────────────────────────
function log(level: "info" | "error", pluginId: string | null, message: string): void {
  logs.push({ ts: Date.now(), level, pluginId, message });
  if (logs.length > MAX_LOGS) logs = logs.slice(-MAX_LOGS);
}

export function getPluginLogs(): PluginLogEntry[] {
  hydrate();
  return logs;
}

export function clearPluginLogs(): void {
  logs = [];
  emit();
}

// ── lifecycle ─────────────────────────────────────────────────────────────
export function getPlugins(): InstalledPlugin[] {
  hydrate();
  return plugins;
}

export function getPlugin(id: string): InstalledPlugin | undefined {
  return getPlugins().find((p) => p.manifest.id === id);
}

/**
 * Install (or replace) a plugin from a manifest. Returns the parse errors;
 * an empty array means success. A failed install is logged and isolated — it
 * never throws and never affects already-installed plugins.
 */
export function installPlugin(
  manifestInput: string | object,
  source: PluginSource = "folder",
  code?: string,
): string[] {
  hydrate();
  if (savedValue === undefined || persistence.phase === "conflict") {
    return [persistence.reason ?? "Saved extensions must be loaded before installation."];
  }
  const { manifest, errors } = parsePluginManifest(manifestInput);
  if (!manifest || errors.length > 0) {
    log("error", null, `Install failed: ${errors.join(" ")}`);
    emit();
    return errors;
  }
  const existingIndex = plugins.findIndex((p) => p.manifest.id === manifest.id);
  if (existingIndex < 0 && plugins.length >= 256) {
    const error =
      "At most 256 extensions can be installed. Remove an extension before installing another.";
    log("error", manifest.id, error);
    emit();
    return [error];
  }
  const existing = existingIndex >= 0 ? plugins[existingIndex] : undefined;
  storedManifests.set(manifest.id, manifest);
  registeredCommands.delete(manifest.id);
  const record: InstalledPlugin = {
    manifest,
    enabled: true,
    source,
    revision: ++nextWorkerRevision,
    errored: false,
    code: code ?? (source === "zip" ? undefined : existing?.code),
  };
  if (existingIndex >= 0) {
    record.enabled = existing!.enabled;
    plugins[existingIndex] = record;
    log("info", manifest.id, `Updated to v${manifest.version}.`);
  } else {
    plugins.push(record);
    log("info", manifest.id, `Installed v${manifest.version} from ${source}.`);
  }
  const saved = persist();
  syncContributions();
  return saved ? [] : [persistence.reason ?? "The extension could not be saved."];
}

export function uninstallPlugin(id: string): void {
  hydrate();
  if (savedValue === undefined || persistence.phase === "conflict") return;
  const before = plugins.length;
  plugins = plugins.filter((p) => p.manifest.id !== id);
  if (plugins.length !== before) {
    storedManifests.delete(id);
    registeredCommands.delete(id);
    log("info", id, "Uninstalled.");
    persist();
    syncContributions();
  }
}

export function setPluginEnabled(id: string, enabled: boolean): void {
  hydrate();
  if (savedValue === undefined || persistence.phase === "conflict") return;
  const p = plugins.find((x) => x.manifest.id === id);
  if (!p || p.enabled === enabled) return;
  p.enabled = enabled;
  if (!enabled) registeredCommands.delete(id);
  log("info", id, enabled ? "Enabled." : "Disabled.");
  persist();
  syncContributions();
}

/** Mark a plugin as errored (e.g. its activation threw at runtime). */
export function reportPluginError(id: string, message: string): void {
  hydrate();
  const p = plugins.find((x) => x.manifest.id === id);
  if (!p) return;
  p.errored = true;
  p.error = message;
  registeredCommands.delete(id);
  log("error", id, message);
  syncContributions();
}

/** Wire the runtime that executes a contributed command's handler (Part 5.1).
 *  Pass `null` to detach (e.g. on teardown). */
export function setPluginCommandInvoker(
  invoker: ((pluginId: string, commandId: string) => void) | null,
): void {
  commandInvoker = invoker;
}

/**
 * Why a declared command is not live, or `null` when nothing is stopping it.
 *
 * The host's own admission rule, in one place: `registerPluginCommand` refuses on exactly this, and
 * `contributionStatuses` reports it (ui-rebuild UR5.6, task 7.5). Before, the rule existed only as
 * the condition on a rejection log line, so a surface describing activation would have been a second
 * copy of it — free to drift from the copy that actually decides.
 */
function commandBlocker(plugin: InstalledPlugin | undefined, commandId: string): string | null {
  if (!plugin) return "the plugin is not installed";
  if (!plugin.enabled) return "the plugin is switched off";
  if (plugin.errored) return "the plugin failed to activate";
  if (!plugin.code) return "metadata only — no worker code was installed";
  if (!plugin.manifest.contributes.commands.some((command) => command.id === commandId)) {
    return "not declared in the manifest";
  }
  return null;
}

/** Publish a worker handler only when it belongs to an enabled coded plugin and is declared. */
export function registerPluginCommand(pluginId: string, commandId: string): boolean {
  hydrate();
  const plugin = plugins.find((candidate) => candidate.manifest.id === pluginId);
  const otherOwner = [...registeredCommands].find(
    ([owner, commands]) => owner !== pluginId && commands.has(commandId),
  )?.[0];
  const blocked = isReservedCommand(commandId)
    ? "built-in commands cannot be replaced by an extension"
    : otherOwner
      ? `the command is already registered by extension ${otherOwner}`
      : commandBlocker(plugin, commandId);
  if (blocked) {
    log(
      "error",
      pluginId,
      `Rejected undeclared or inactive command registration: ${commandId} — ${blocked}`,
    );
    emit();
    return false;
  }
  const commands = registeredCommands.get(pluginId) ?? new Set<string>();
  commands.add(commandId);
  registeredCommands.set(pluginId, commands);
  syncContributions();
  return true;
}

/** One declared contribution, and whether the host actually activated it (UR5.6). */
export interface ContributionStatus {
  /** The contribution point, singular: `command`, `view`, `task`, `theme`, `language`, `snippet`. */
  point: string;
  id: string;
  label: string;
  active: boolean;
  /** Why, in the words the log uses — "registered by its worker", or what is stopping it. */
  detail: string;
}

const NO_CONSUMER = "nothing in the app reads this contribution point yet";

/**
 * Every contribution a manifest declares, with whether it is live.
 *
 * Commands are the only point the host activates, and only for an enabled, coded, unerrored plugin
 * whose worker registered the handler — the four ways that fails are `commandBlocker`'s, plus the
 * declared-but-never-registered case that has no blocker at all and is the one UR5.6 names.
 *
 * Everything else parses and persists and is then read by nothing: `activeContributedViews()` has no
 * caller in the app, and tasks, themes, languages and snippets have no consumer at all. A count
 * badge saying "3 tasks" implied three working tasks; this says what is actually true.
 */
export function contributionStatuses(pluginId: string): ContributionStatus[] {
  const plugin = getPlugin(pluginId);
  if (!plugin) return [];
  const contributes = plugin.manifest.contributes;
  const registered = registeredCommands.get(pluginId);
  const commands = contributes.commands.map<ContributionStatus>((command) => {
    const blocked = commandBlocker(plugin, command.id);
    const active = !blocked && (registered?.has(command.id) ?? false);
    return {
      point: "command",
      id: command.id,
      label: command.title,
      active,
      detail: active
        ? "registered by its worker"
        : (blocked ?? "declared, but no worker handler registered it"),
    };
  });
  const inert = [
    ...contributes.views.map((v) => ({ point: "view", id: v.id, label: v.name })),
    ...contributes.tasks.map((t) => ({ point: "task", id: t.id, label: t.label })),
    ...contributes.themes.map((t) => ({ point: "theme", id: t.id, label: t.label })),
    ...contributes.languages.map((l) => ({
      point: "language",
      id: l.id,
      label: l.aliases[0] ?? l.id,
    })),
    ...contributes.snippets.map((s) => ({
      point: "snippet",
      id: `${s.language}.${s.prefix}`,
      label: s.name,
    })),
  ].map<ContributionStatus>((entry) => ({ ...entry, active: false, detail: NO_CONSUMER }));
  return [...commands, ...inert];
}

/** Remove every command backed by a worker that is stopping or has failed. */
export function clearPluginCommandRegistrations(pluginId: string): void {
  if (!registeredCommands.delete(pluginId)) return;
  syncContributions();
}

// ── contributions ───────────────────────────────────────────────────────
/** Plugins whose contributions are live: enabled and not errored. */
function activePlugins(): InstalledPlugin[] {
  return plugins.filter((p) => p.enabled && !p.errored);
}

export function activeContributedCommands(): Command[] {
  return activePlugins().flatMap((p) =>
    p.manifest.contributes.commands
      .filter((command) => registeredCommands.get(p.manifest.id)?.has(command.id))
      .map<Command>((c) => ({
        id: c.id,
        title: c.title,
        category: "Extension",
        icon: "Puzzle",
        aliases: [p.manifest.name],
        unavailable: () => {
          const reason = commandBlocker(
            plugins.find((plugin) => plugin.manifest.id === p.manifest.id),
            c.id,
          );
          if (reason) return reason;
          if (!registeredCommands.get(p.manifest.id)?.has(c.id) || !commandInvoker)
            return "The extension worker is unavailable.";
          const decision = evaluatePermission(getTrustConfig(), { kind: "plugin", name: c.id });
          return decision.effect === "allow" ? null : decision.reason;
        },
        run: () => {
          if (!registeredCommands.get(p.manifest.id)?.has(c.id) || !commandInvoker) {
            log(
              "error",
              p.manifest.id,
              `Command unavailable because its worker is not running: ${c.id}`,
            );
            syncContributions();
            throw new Error("The extension worker is no longer running.");
          }
          // Workspace Trust gate (Phase 13): a restricted workspace blocks
          // plugin actions. The decision is recorded in the audit log.
          const decision = checkAction({ kind: "plugin", name: c.id });
          if (decision.effect !== "allow") {
            log(
              "error",
              p.manifest.id,
              `Command blocked (${decision.effect}): ${c.id} — ${decision.reason}`,
            );
            emit();
            throw new Error(decision.reason);
          }
          // Route only to the live worker that registered this declared handler.
          commandInvoker(p.manifest.id, c.id);
          log("info", p.manifest.id, `Command invoked: ${c.id}`);
          emit();
        },
      })),
  );
}

export interface ActiveView extends ContributedView {
  pluginId: string;
  pluginName: string;
}

export function activeContributedViews(): ActiveView[] {
  return activePlugins().flatMap((p) =>
    p.manifest.contributes.views.map<ActiveView>((v) => ({
      ...v,
      pluginId: p.manifest.id,
      pluginName: p.manifest.name,
    })),
  );
}

/** Push the current contributed commands into the command registry + notify. */
function syncContributions(): void {
  setContributedCommands(activeContributedCommands());
  emit();
}

// ── pub/sub ───────────────────────────────────────────────────────────────
const listeners = new Set<() => void>();
function emit(): void {
  for (const fn of listeners) fn();
}
export function subscribePlugins(fn: () => void): () => void {
  hydrate();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Test-only: reset the in-memory host so a suite can start from scratch. */
export function __resetPluginHostForTests(): void {
  plugins = [];
  logs = [];
  loaded = false;
  savedValue = undefined;
  persistence = { phase: "ready", reason: null, unsaved: false };
  nextWorkerRevision = 0;
  storedManifests.clear();
  commandInvoker = null;
  registeredCommands.clear();
  setContributedCommands([]);
}
