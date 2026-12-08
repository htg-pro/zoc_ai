/**
 * Mounted product actions and their execution requirements.
 *
 * A registered label is not proof that its service implements an action. Service owners publish the
 * exact actions they verified; mounted surfaces supply handlers and current selection/run blockers.
 * The same evaluation is used for display and immediately before execution.
 */
import type { ActionRequest, Decision } from "@/lib/permissions-engine";

export type CapabilityServiceId =
  | "git"
  | "checkpoint"
  | "worktree"
  | "runtime"
  | "workspace"
  | "filesystem"
  | "terminal"
  | "editor"
  | "lsp";

interface ActionDefinition {
  id: string;
  label: string;
  service?: CapabilityServiceId;
  /** A keyboard alias uses its canonical action's service verification and binding. */
  capability?: string;
  permission?: "required";
}

export const CAPABILITY_ACTIONS = [
  { id: "palette.open", label: "Command palette" },
  { id: "session.new", label: "New session" },
  { id: "settings.open", label: "Open settings" },
  { id: "workspace.switch", label: "Switch workspace" },
  { id: "sidebar.toggle", label: "Toggle the sidebar" },
  { id: "terminal.toggle", label: "Toggle the terminal dock" },
  { id: "rightPanel.toggle", label: "Toggle the right panel" },
  { id: "screen.overview", label: "Overview" },
  { id: "screen.new-session", label: "New session" },
  { id: "screen.agent-chat", label: "Agent chat" },
  { id: "screen.review", label: "Review changes" },
  { id: "screen.activity", label: "Activity" },
  { id: "chat.submit", label: "Send the message", service: "runtime" },
  { id: "chat.cancel", label: "Interrupt the run", service: "runtime" },
  { id: "chat.send", label: "Send the message", service: "runtime", capability: "chat.submit" },
  {
    id: "chat.interrupt",
    label: "Interrupt the run",
    service: "runtime",
    capability: "chat.cancel",
  },
  { id: "chat.newline", label: "Insert a newline" },
  { id: "chat.attach", label: "Attach files" },
  { id: "chat.steer", label: "Steer the active run", service: "runtime" },
  { id: "approval.respond", label: "Respond to an approval", service: "runtime" },
  {
    id: "chat.approval.respond",
    label: "Respond to an approval",
    service: "runtime",
    capability: "approval.respond",
  },
  { id: "chat.session.resume", label: "Resume a session", service: "workspace" },
  { id: "chat.session.list", label: "List sessions", service: "workspace" },
  { id: "chat.session.search", label: "Search sessions", service: "workspace" },
  { id: "chat.session.pin", label: "Pin a session", service: "workspace" },
  { id: "chat.session.rename", label: "Rename a session", service: "workspace" },
  { id: "chat.session.archive", label: "Archive a session", service: "workspace" },
  { id: "chat.session.restore", label: "Restore a session", service: "workspace" },
  { id: "chat.session.export", label: "Export a session", service: "workspace" },
  {
    id: "chat.session.delete",
    label: "Delete a session",
    service: "workspace",
    permission: "required",
  },
  { id: "context.attach", label: "Attach context", service: "runtime" },
  { id: "context.inspect", label: "Inspect run context", service: "runtime" },
  { id: "context.compact", label: "Compact run context", service: "runtime" },
  { id: "knowledge.search", label: "Search workspace knowledge", service: "workspace" },
  { id: "knowledge.import", label: "Import a knowledge source", service: "workspace" },
  { id: "knowledge.edit", label: "Edit a knowledge source", service: "workspace" },
  { id: "knowledge.delete", label: "Remove a knowledge source", service: "workspace" },
  { id: "knowledge.collection", label: "Manage knowledge collections", service: "workspace" },
  { id: "knowledge.note", label: "Save a knowledge note", service: "workspace" },
  { id: "knowledge.memory", label: "Approve a reviewed memory note", service: "workspace" },
  {
    id: "knowledge.index",
    label: "Index workspace knowledge",
    service: "workspace",
    permission: "required",
  },
  { id: "skills.discover", label: "Discover workspace skills", service: "runtime" },
  { id: "skills.use", label: "Use a skill", service: "runtime" },
  {
    id: "hooks.configure",
    label: "Configure run hooks",
    service: "runtime",
    permission: "required",
  },
  { id: "mcp.discover", label: "Discover MCP servers", service: "runtime" },
  { id: "mcp.tools", label: "List MCP tools", service: "runtime" },
  { id: "subagent.spawn", label: "Start a subagent", service: "runtime", permission: "required" },
  { id: "file.search", label: "Search file contents", service: "filesystem" },
  { id: "file.open", label: "Open a file", service: "filesystem" },
  { id: "file.delete", label: "Delete a file", service: "filesystem", permission: "required" },
  { id: "editor.undo", label: "Undo editor change", service: "editor" },
  { id: "editor.redo", label: "Redo editor change", service: "editor" },
  { id: "editor.gotoLine", label: "Go to line", service: "editor" },
  { id: "editor.gotoSymbol", label: "Go to symbol in file", service: "editor" },
  { id: "editor.open", label: "Open the code editor", service: "editor" },
  { id: "editor.save", label: "Save the current file", service: "editor", permission: "required" },
  {
    id: "editor.format",
    label: "Format the current file",
    service: "editor",
    permission: "required",
  },
  { id: "lsp.diagnostics", label: "Refresh language diagnostics", service: "lsp" },
  { id: "lsp.definition", label: "Go to definition", service: "lsp" },
  { id: "lsp.rename", label: "Rename a symbol", service: "lsp", permission: "required" },
  {
    id: "terminal.split",
    label: "Split the terminal",
    service: "terminal",
    permission: "required",
  },
  { id: "terminal.closePane", label: "Close this terminal pane", service: "terminal" },
  { id: "terminal.nextPane", label: "Next terminal pane" },
  { id: "terminal.prevPane", label: "Previous terminal pane" },
  {
    id: "terminal.run",
    label: "Run a terminal command",
    service: "terminal",
    permission: "required",
  },
  { id: "tasks.run", label: "Run a workspace task", service: "runtime", permission: "required" },
  { id: "tasks.list", label: "Inspect the task board", service: "runtime" },
  { id: "tasks.create", label: "Save a planned task", service: "runtime" },
  { id: "tasks.resume", label: "Review a task checkpoint", service: "runtime" },
  {
    id: "tasks.continue",
    label: "Continue coding from a task checkpoint",
    service: "runtime",
    permission: "required",
  },
  { id: "tasks.pause", label: "Pause a task", service: "runtime" },
  { id: "tasks.complete", label: "Confirm a verified task result", service: "runtime" },
  { id: "tasks.cancel", label: "Cancel a workspace task", service: "runtime" },
  { id: "web.search", label: "Search the web", service: "runtime", permission: "required" },
  { id: "web.fetch", label: "Read a web page", service: "runtime", permission: "required" },
  { id: "mcp.call", label: "Run an MCP tool", service: "runtime", permission: "required" },
  {
    id: "plugins.run",
    label: "Run an isolated extension command",
    service: "runtime",
    permission: "required",
    capability: "extensions.command",
  },
  {
    id: "extensions.command",
    label: "Run an isolated extension command",
    service: "runtime",
    permission: "required",
  },
  { id: "review.next", label: "Next file in the queue" },
  { id: "review.prev", label: "Previous file in the queue" },
  { id: "review.open", label: "Open the selected diff", service: "filesystem" },
  {
    id: "review.keep",
    label: "Keep the selected file",
    service: "runtime",
    permission: "required",
  },
  {
    id: "review.revert",
    label: "Revert the selected file",
    service: "runtime",
    permission: "required",
  },
  {
    id: "git.commit",
    label: "Commit workspace changes",
    service: "git",
    permission: "required",
  },
  { id: "git.stage", label: "Stage selected files", service: "git" },
  { id: "git.unstage", label: "Unstage selected files", service: "git" },
  { id: "git.discard", label: "Discard selected working changes", service: "git" },
  { id: "git.branch-create", label: "Create a local branch", service: "git" },
  { id: "git.branch-switch", label: "Switch local branches", service: "git" },
  {
    id: "git.github-pr",
    label: "Publish a GitHub pull request",
    service: "git",
    permission: "required",
  },
  { id: "git.resolve", label: "Resolve a reviewed Git conflict", service: "git" },
  { id: "git.abort", label: "Abort the current Git merge", service: "git" },
  { id: "checkpoint.list", label: "List workspace checkpoints", service: "checkpoint" },
  { id: "checkpoint.restore", label: "Restore a workspace checkpoint", service: "checkpoint" },
  { id: "worktree.review", label: "Review isolated edits for main", service: "worktree" },
  { id: "worktree.apply", label: "Apply selected isolated edits to main", service: "worktree" },
  { id: "git.push", label: "Push changes to a remote", service: "runtime", permission: "required" },
  { id: "onboarding.primary", label: "Continue" },
  { id: "onboarding.back", label: "Back a step" },
  { id: "popup.close", label: "Close the popup" },
  { id: "codePopup.jumpFile", label: "Jump to a file in the viewer" },
  { id: "settings.runtime", label: "Settings → Runtime" },
  { id: "settings.hardware", label: "Settings → Hardware" },
] as const satisfies readonly ActionDefinition[];

export type CapabilityActionId = (typeof CAPABILITY_ACTIONS)[number]["id"];
export interface CapabilityAction extends ActionDefinition {
  id: CapabilityActionId;
  capability?: CapabilityActionId;
}

/** `ready` is evidence from the service owner, including its exact supported action set. */
export type ServiceVerification =
  | { status: "ready"; verifiedBy: string; supportedActions: readonly CapabilityActionId[] }
  | { status: "unverified" | "unavailable"; reason: string };

export type CapabilityHandler = () => void | Promise<void>;
export type CapabilityHandlerMap = Partial<Record<CapabilityActionId, CapabilityHandler>>;

export interface CapabilitySnapshot {
  services?: Partial<Record<CapabilityServiceId, ServiceVerification>>;
  /** Current run/selection/model conditions supplied by the mounted owner; never grants access. */
  blockers?: Partial<Record<CapabilityActionId, string>>;
  /** Real targets/commands are required rather than a catalog placeholder for allowlist decisions. */
  permissionRequests?: Partial<Record<CapabilityActionId, ActionRequest>>;
  evaluatePermission?: (request: ActionRequest, id: CapabilityActionId) => Decision;
}

export interface CapabilityEnvironment {
  handlers: CapabilityHandlerMap;
  snapshot: CapabilitySnapshot;
}

export type UnavailableCapabilityCode =
  | "unknown-action"
  | "missing-handler"
  | "blocked"
  | "service-unverified"
  | "service-unavailable"
  | "unsupported"
  | "permission-unverified"
  | "permission-denied"
  | "approval-required";

export type CapabilityAvailability =
  | { available: true }
  | { available: false; code: UnavailableCapabilityCode; reason: string };

const BY_ID: ReadonlyMap<string, CapabilityAction> = new Map(
  CAPABILITY_ACTIONS.map((action) => [action.id, action]),
);

export function capabilityById(id: string): CapabilityAction | undefined {
  return BY_ID.get(id);
}

function handlerFor(
  action: CapabilityAction,
  handlers: CapabilityHandlerMap,
): CapabilityHandler | undefined {
  return (
    handlers[action.id] ??
    (action.capability === undefined ? undefined : handlers[action.capability])
  );
}

function unavailable(code: UnavailableCapabilityCode, reason: string): CapabilityAvailability {
  return { available: false, code, reason };
}

/** A healthy process or registered label alone does not establish feature support. */
export function capabilityAvailability(
  id: string,
  environment: CapabilityEnvironment,
): CapabilityAvailability {
  const action = capabilityById(id);
  if (action === undefined) return unavailable("unknown-action", "This action is not registered.");
  const { snapshot, handlers } = environment;
  const canonicalId = action.capability ?? action.id;
  const blocker = snapshot.blockers?.[action.id] ?? snapshot.blockers?.[canonicalId];
  if (blocker !== undefined) return unavailable("blocked", blocker);
  if (typeof handlerFor(action, handlers) !== "function") {
    return unavailable("missing-handler", "This action is not connected to the current view.");
  }
  if (action.service !== undefined) {
    const service = snapshot.services?.[action.service];
    if (service === undefined)
      return unavailable("service-unverified", "The required service has not been checked.");
    if (service.status !== "ready") {
      return unavailable(
        service.status === "unavailable" ? "service-unavailable" : "service-unverified",
        service.reason,
      );
    }
    if (
      typeof service.verifiedBy !== "string" ||
      service.verifiedBy.trim().length === 0 ||
      !Array.isArray(service.supportedActions)
    ) {
      return unavailable("service-unverified", "The required service has not been checked.");
    }
    if (!service.supportedActions.includes(canonicalId)) {
      return unavailable("unsupported", "The connected service does not support this action.");
    }
  }
  if (action.permission === "required") {
    const request =
      snapshot.permissionRequests?.[action.id] ?? snapshot.permissionRequests?.[canonicalId];
    if (request === undefined || snapshot.evaluatePermission === undefined) {
      return unavailable(
        "permission-unverified",
        "Choose an action target and check its permissions first.",
      );
    }
    let decision: Decision;
    try {
      decision = snapshot.evaluatePermission(request, canonicalId);
    } catch {
      return unavailable("permission-unverified", "Permissions could not be checked.");
    }
    if (decision.effect === "deny") return unavailable("permission-denied", decision.reason);
    if (decision.effect === "prompt") return unavailable("approval-required", decision.reason);
    if (decision.effect !== "allow")
      return unavailable("permission-unverified", "Permissions could not be checked.");
  }
  return { available: true };
}

export type CapabilityExecution =
  | { status: "executed" }
  | { status: "blocked"; availability: Exclude<CapabilityAvailability, { available: true }> }
  | { status: "failed"; reason: string };

/** Read live state at selection time, not a cached availability result from a previous render. */
export async function runCapability(
  id: string,
  getEnvironment: () => CapabilityEnvironment,
): Promise<CapabilityExecution> {
  try {
    const environment = getEnvironment();
    const availability = capabilityAvailability(id, environment);
    if (!availability.available) return { status: "blocked", availability };
    const action = capabilityById(id);
    const handler = action === undefined ? undefined : handlerFor(action, environment.handlers);
    if (handler === undefined) {
      return {
        status: "blocked",
        availability: {
          available: false,
          code: "missing-handler",
          reason: "This action is no longer connected.",
        },
      };
    }
    await handler();
    return { status: "executed" };
  } catch (error) {
    return {
      status: "failed",
      reason: error instanceof Error ? error.message : "The action could not complete.",
    };
  }
}
