/**
 * Unified permission engine (develop.md Phase 13).
 *
 * One pure decision function for every privileged action in the app — agent
 * tools, terminal commands, tasks, Git, MCP tools, plugin actions, and
 * filesystem operations. Given the current workspace trust state, run mode,
 * allowlists, and protections, it returns allow / deny / prompt with a reason.
 * Kept pure and dependency-free so the whole policy is unit-testable; the store
 * owns the persisted config and the audit log (see `trust.ts`).
 */

export type TrustState = "trusted" | "restricted";

/** How privileged actions are gated when the workspace is trusted. */
export type RunMode = "ask" | "allowlist" | "sandboxed" | "all";

export type ActionKind = "agent_tool" | "terminal" | "task" | "git" | "mcp" | "plugin" | "fs";

export type Effect = "allow" | "deny" | "prompt";

export interface PermissionConfig {
  trust: TrustState;
  runMode: RunMode;
  /** Allowlisted terminal/task command names (exact or prefix match). */
  commandAllowlist: string[];
  /** Allowlisted MCP tool names. */
  mcpAllowlist: string[];
  /** Allowlisted network hosts. */
  networkAllowlist: string[];
  protectDeletions: boolean;
  protectDotfiles: boolean;
  protectExternal: boolean;
  /* 05-settings-pages.md §5.8 "Capabilities" — four switches whose descriptions promise "what the
   * agent may do without asking". They live here rather than in the settings registry for the reason
   * §5.8 gives about the approval mode: this config is the policy the gate reads, and a second copy
   * in a preference store would be a switch that agreed with the user and changed nothing. */
  /** Let tools fetch documentation and package metadata. */
  allowNetwork: boolean;
  /** Allow pnpm, cargo and pip to add dependencies. */
  allowInstall: boolean;
  /** Allow git push once a run finishes cleanly. */
  allowPush: boolean;
  /** Run the workspace test command after each edit batch. */
  autoRunTests: boolean;
}

export interface ActionRequest {
  kind: ActionKind;
  /** Tool/command/task/server name (for allowlist matching + audit). */
  name: string;
  /** Exact executable and arguments for process actions; used to classify capability switches. */
  argv?: readonly string[];
  /** Filesystem target / command argument path, when relevant. */
  target?: string;
  /** True for destructive actions (delete, overwrite, force, reset --hard…). */
  destructive?: boolean;
  /** True when the action touches the network. */
  network?: boolean;
  /** Network host, when `network` is set. */
  host?: string;
  /** True when the action only reads (never gated by trust). */
  readOnly?: boolean;
  /** True when the action can run in an isolated sandbox. */
  sandboxable?: boolean;
}

export interface Decision {
  effect: Effect;
  reason: string;
}

export const DEFAULT_PERMISSION_CONFIG: PermissionConfig = {
  trust: "restricted",
  runMode: "ask",
  commandAllowlist: [],
  mcpAllowlist: [],
  networkAllowlist: [],
  protectDeletions: true,
  protectDotfiles: true,
  protectExternal: true,
  // The defaults §5.8 draws: reading the web and running tests are on, adding dependencies and
  // pushing are off. Both "off" defaults are the conservative direction for an action that changes
  // something outside the working tree.
  allowNetwork: true,
  allowInstall: false,
  allowPush: false,
  autoRunTests: true,
};

/**
 * A command that adds a dependency — the "Install packages" capability.
 *
 * Matched on the verb rather than the tool: `pnpm test` and `cargo check` are not installs, and a
 * capability that fired on the word `pnpm` would deny the two commands §5.8's own allowlist table
 * uses as its examples. `go get` and `uv add` are here because they are the same act.
 */
const PACKAGE_INSTALL =
  /^(?:pnpm|npm|yarn|bun|cargo|pip|pip3|uv|poetry|gem|go|apt|apt-get|brew)\s+(?:add|install|i|get)\b/u;

/** `git push`, however it was spelled — the "Push to remote" capability. */
const REMOTE_PUSH = /^(?:git\s+)?push\b/u;

/**
 * The runtime's test tool, and the terminal form of the same thing.
 *
 * `workspace_run_tests` is the tool name in `apps/agent-runtime/src/tools/registry.ts`; the terminal
 * form catches a run the agent spells out itself.
 */
const TEST_RUN = /^(?:workspace_run_tests|(?:pnpm|npm|yarn|bun|cargo|pytest|go)\s+test)\b/u;

/** Execution kinds that a restricted workspace blocks until trusted. */
const EXECUTION_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>([
  "terminal",
  "task",
  "plugin",
  "agent_tool",
  "mcp",
  "git",
]);

export function basename(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** A dotfile is any path whose final segment starts with a dot (".env"). */
export function isDotfile(target: string | undefined): boolean {
  if (!target) return false;
  return basename(target).startsWith(".");
}

/** A path is "external" when it resolves outside the workspace root. */
export function isExternalPath(target: string | undefined, workspaceRoot: string | null): boolean {
  if (!target) return false;
  const isAbsolute = target.startsWith("/") || /^[A-Za-z]:[/\\]/.test(target);
  if (!workspaceRoot) return isAbsolute; // no root known → treat absolute paths as external
  const norm = (p: string) =>
    p
      .replace(/[/\\]+/g, "/")
      .replace(/\/$/, "")
      .toLowerCase();
  if (!isAbsolute) return target.split(/[/\\]/).includes("..");
  const candidate = norm(target);
  const root = norm(workspaceRoot);
  return candidate !== root && !candidate.startsWith(`${root}/`);
}

/**
 * Does an allowlist contain `name` — exact, as a whitespace-delimited prefix, or by glob?
 *
 * The glob case exists because the allowlist is a *user-authored* list and the design's own example
 * entry is `pnpm test *` (05-settings-pages.md §5.8, and the export's table). Without it that pattern
 * is a literal three tokens ending in an asterisk, which matches no command anyone would run: the row
 * would sit in the table looking like a permission and never grant one.
 *
 * `*` spans anything including spaces, which is the only meaning that makes `pnpm test *` do what a
 * reader expects. Every other regex character is escaped, so a pattern is never accidentally a regex.
 */
export function matchesAllowlist(allowlist: string[], name: string): boolean {
  const n = name.trim();
  return allowlist.some((entry) => {
    const e = entry.trim();
    if (!e) return false;
    if (e.includes("*")) return globToRegExp(e).test(n);
    return n === e || n.startsWith(`${e} `);
  });
}

function globToRegExp(pattern: string): RegExp {
  // Everything but `*` is escaped first, so `*` is the only character that carries meaning.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*");
  return new RegExp(`^${escaped}$`, "u");
}

function isAllowlisted(config: PermissionConfig, req: ActionRequest): boolean {
  if (req.kind === "mcp") return matchesAllowlist(config.mcpAllowlist, req.name);
  if (req.kind === "terminal" || req.kind === "task") {
    return matchesAllowlist(config.commandAllowlist, req.name);
  }
  return false;
}

const allow = (reason: string): Decision => ({ effect: "allow", reason });
const deny = (reason: string): Decision => ({ effect: "deny", reason });
const prompt = (reason: string): Decision => ({ effect: "prompt", reason });

/**
 * Evaluate a single action against the current policy.
 *
 * Precedence:
 *  1. Read-only actions are always allowed.
 *  2. A restricted workspace blocks all execution kinds (until trusted).
 *  3. Filesystem protections (deletion / dotfile / external) gate writes.
 *  4. Destructive actions require confirmation or an allowlist entry — even in
 *     "Run everything" mode.
 *  4b. A capability switched off in Settings → Permissions denies outright.
 *  5. Network actions require an allowlisted host.
 *  6. The run mode decides the rest (ask / allowlist / sandboxed / all).
 */
export function evaluatePermission(
  config: PermissionConfig,
  req: ActionRequest,
  workspaceRoot: string | null = null,
): Decision {
  // 1. Reads never need gating.
  if (req.readOnly) return allow("Read-only action.");

  // 2. Workspace trust gate.
  if (config.trust === "restricted" && EXECUTION_KINDS.has(req.kind)) {
    return deny(`Workspace is restricted — trust it to run ${req.kind} actions.`);
  }

  const allowlisted = isAllowlisted(config, req);
  const capabilityName = req.argv?.length
    ? [basename(req.argv[0]).replace(/\.(?:exe|cmd|bat)$/iu, ""), ...req.argv.slice(1)]
        .map((part) => (part === "" || /\s|["\\]/u.test(part) ? JSON.stringify(part) : part))
        .join(" ")
    : req.name.trim();

  // 3. Filesystem protections.
  if (req.kind === "fs") {
    if (req.destructive && config.protectDeletions) {
      return prompt("File deletion is protected — confirm to proceed.");
    }
    if (config.protectDotfiles && isDotfile(req.target)) {
      return prompt("Editing a protected dotfile — confirm to proceed.");
    }
    if (config.protectExternal && isExternalPath(req.target, workspaceRoot)) {
      return prompt("Target is outside the workspace — confirm to proceed.");
    }
  }

  // 4. Destructive actions: confirm or allowlist, regardless of run mode.
  if (req.destructive && !allowlisted) {
    return prompt("Destructive action requires explicit confirmation.");
  }

  /* 4b. Capabilities (§5.8). A capability that is off is a **deny**, not a prompt: the user turned it
   *     off on a settings page, and prompting would be the app asking to overrule its own
   *     configuration. An allowlist entry still wins — that list is the user saying "this exact
   *     command, always", which is a narrower and more deliberate statement than the switch. */
  if (!allowlisted) {
    if (req.network && !config.allowNetwork) {
      return deny("Network access is off in Settings → Permissions.");
    }
    if (!config.allowInstall && PACKAGE_INSTALL.test(capabilityName)) {
      return deny("Installing packages is off in Settings → Permissions.");
    }
    if (!config.allowPush && req.kind === "git" && REMOTE_PUSH.test(req.name.trim())) {
      return deny("Pushing to the remote is off in Settings → Permissions.");
    }
    if (!config.autoRunTests && TEST_RUN.test(capabilityName)) {
      return deny("Running tests automatically is off in Settings → Permissions.");
    }
  }

  // 5. Network allowlist.
  if (req.network) {
    if (!req.host || !matchesAllowlist(config.networkAllowlist, req.host)) {
      return prompt(`Network host ${req.host ?? "(unknown)"} is not allowlisted.`);
    }
  }

  // 6. Run mode.
  switch (config.runMode) {
    case "all":
      return allow("Run-everything mode.");
    case "allowlist":
      return allowlisted
        ? allow("Command is allowlisted.")
        : prompt("Not on the allowlist — confirm to proceed.");
    case "sandboxed":
      return req.sandboxable
        ? allow("Runs in an isolated sandbox.")
        : prompt("Can't be sandboxed — confirm to proceed.");
    case "ask":
    default:
      return allowlisted ? allow("Command is allowlisted.") : prompt("Ask-every-time mode.");
  }
}
