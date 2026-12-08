/**
 * Terminal manager (develop.md Phase 8).
 * Feature: zoc-agent-chat-rebuild.
 *
 * Owns the live xterm.js instances + their PTY sessions (via the agent
 * sidecar) OUTSIDE React, keyed by the store's terminal id. Each instance keeps
 * a detached container <div> that the `TerminalPane` mounts/unmounts as the user
 * switches bottom-dock tabs — so scrollback and the running shell persist across
 * tab switches and only go away on an explicit close.
 *
 * The store holds the serializable session metadata (title/profile/status); this
 * module holds everything that can't live in a store (DOM nodes, sockets).
 */
import { getAgentClient, type TerminalStreamEvent } from "./agent-client";
import { ErrorCodes, formatUserError, normalizeError } from "./errors";
import { getTerminalScrollback } from "./settings";
import { resolveTerminalCwd, terminalMatchesWorkspace } from "./terminal-cwd";
import type { TerminalProfile } from "./store";

interface Instance {
  id: string;
  container: HTMLDivElement;
  // Loosely typed to avoid a hard dependency on xterm types in the lib layer.
  term: {
    write: (d: string) => void;
    dispose: () => void;
    onData: (cb: (d: string) => void) => void;
    cols: number;
    rows: number;
    focus: () => void;
    clear: () => void;
  } & Record<string, unknown>;
  fit: { fit: () => void };
  abort: AbortController | null;
  backendId: string | null;
  observer: ResizeObserver | null;
  client: Awaited<ReturnType<typeof getAgentClient>> | null;
  state: TerminalConnectionState;
  output: string;
  /** Workspace root this PTY was started in; drives reuse across workspaces. */
  cwd: string | null;
}

type ExitCb = (id: string, code: number | null) => void;
type OpenLinkCb = (path: string, line?: number) => void;

const instances = new Map<string, Instance>();
const pendingCreations = new Map<string, Promise<void>>();
const reconciliations = new Map<string, Promise<void>>();
const requestedRoots = new Map<string, string | null>();
const pendingOutput = new Map<string, { cwd: string | null; text: string }>();
const terminalOutputListeners = new Map<string, Set<() => void>>();
const terminalStateListeners = new Map<string, Set<() => void>>();
export interface TerminalConnectionState {
  status: "starting" | "running" | "exited" | "unavailable";
  message: string | null;
}
const NOT_STARTED: TerminalConnectionState = { status: "starting", message: null };
export function getTerminalState(id: string): TerminalConnectionState {
  return instances.get(id)?.state ?? NOT_STARTED;
}
export function subscribeTerminalState(id: string, listener: () => void): () => void {
  const listeners = terminalStateListeners.get(id) ?? new Set<() => void>();
  listeners.add(listener);
  terminalStateListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) terminalStateListeners.delete(id);
  };
}
function connectionState(inst: Instance, state: TerminalConnectionState): void {
  if (instances.get(inst.id) !== inst) return;
  inst.state = state;
  for (const listener of terminalStateListeners.get(inst.id) ?? []) listener();
}
function reportUnavailable(inst: Instance, cause: unknown): void {
  if (instances.get(inst.id) !== inst || inst.state.status === "unavailable") return;
  const message = formatUserError(normalizeError(cause, ErrorCodes.terminalSpawnFailed));
  connectionState(inst, { status: "unavailable", message });
  const text = `\r\n[Terminal unavailable: ${message}]\r\n`;
  inst.term.write(text);
  appendCapturedOutput(inst, text);
}
const MAX_CAPTURED_OUTPUT = 64 * 1024;
const ANSI_OSC_RE = new RegExp("\\x1B\\][^\\x07]*(?:\\x07|\\x1B\\\\)", "g");
const ANSI_CSI_RE = new RegExp("\\x1B\\[[0-?]*[ -/]*[@-~]", "g");
let onExit: ExitCb = () => undefined;
let onOpenLink: OpenLinkCb = () => undefined;

export function setTerminalCallbacks(cbs: { onExit?: ExitCb; onOpenLink?: OpenLinkCb }): void {
  if (cbs.onExit) onExit = cbs.onExit;
  if (cbs.onOpenLink) onOpenLink = cbs.onOpenLink;
}

export function hasTerminal(id: string): boolean {
  return instances.has(id);
}

function appendCapturedOutput(instance: Instance, data: string): void {
  const plain = data
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(/\u0000/g, "");
  if (!plain) return;
  instance.output = (instance.output + plain).slice(-MAX_CAPTURED_OUTPUT);
  for (const listener of terminalOutputListeners.get(instance.id) ?? []) listener();
}

/** Bounded plain-text output used by terminal annotation affordances. */
export function getTerminalOutput(id: string): string {
  return instances.get(id)?.output ?? "";
}

export function subscribeTerminalOutput(id: string, listener: () => void): () => void {
  const listeners = terminalOutputListeners.get(id) ?? new Set<() => void>();
  listeners.add(listener);
  terminalOutputListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) terminalOutputListeners.delete(id);
  };
}

/**
 * Create the xterm + PTY for `id` if it doesn't exist yet (idempotent).
 *
 * `cwd` is the active workspace root. It is passed explicitly and is *not*
 * optional in practice: a spawn request without one used to make the sidecar
 * start the shell in its own directory, which in a packaged build is the
 * application's install/bin path. With no workspace open the terminal now
 * reports that instead of starting somewhere arbitrary.
 */
export async function createTerminal(
  id: string,
  profile: TerminalProfile,
  cwd?: string | null,
): Promise<void> {
  if (instances.has(id)) return;
  const pending = pendingCreations.get(id);
  if (pending) return pending;
  const creation = createTerminalInstance(id, profile, cwd);
  pendingCreations.set(id, creation);
  try {
    await creation;
  } finally {
    if (pendingCreations.get(id) === creation) pendingCreations.delete(id);
  }
}

/** The workspace root a live terminal was started in, if any. */
export function getTerminalCwd(id: string): string | null {
  return instances.get(id)?.cwd ?? null;
}

/**
 * Ensure `id`'s terminal is rooted in `cwd`, recreating it when it is not.
 *
 * Switching workspaces used to leave the existing PTY untouched, because the
 * reconciling effect skipped any pane that already had an instance. The shell
 * stayed in the previous project's directory, so `pwd` — and every command the
 * user or the agent ran — silently targeted the wrong tree.
 */
export async function ensureTerminalCwd(
  id: string,
  profile: TerminalProfile,
  cwd: string | null,
): Promise<void> {
  requestedRoots.set(id, cwd);
  const previous = reconciliations.get(id);
  const next = (async () => {
    await previous?.catch(() => undefined);
    if (requestedRoots.get(id) !== cwd) return;
    await pendingCreations.get(id)?.catch(() => undefined);
    const existing = instances.get(id);
    if (
      existing &&
      terminalMatchesWorkspace(existing.cwd, cwd) &&
      existing.state.status !== "unavailable"
    )
      return;
    if (existing) await disposeTerminal(id, true);
    if (requestedRoots.get(id) !== cwd) return;
    await createTerminal(id, profile, cwd);
  })();
  reconciliations.set(id, next);
  try {
    await next;
  } finally {
    if (reconciliations.get(id) === next) reconciliations.delete(id);
  }
}

/** Explicit retry also stops any unreachable old process before starting a new one. */
export async function restartTerminal(
  id: string,
  profile: TerminalProfile,
  cwd: string | null,
): Promise<void> {
  const previous = instances.get(id);
  const output = previous && terminalMatchesWorkspace(previous.cwd, cwd) ? previous.output : "";
  await disposeTerminal(id);
  if (output) pendingOutput.set(id, { cwd, text: output });
  await ensureTerminalCwd(id, profile, cwd);
}

async function createTerminalInstance(
  id: string,
  profile: TerminalProfile,
  cwd?: string | null,
): Promise<void> {
  if (instances.has(id)) return;
  const [{ Terminal }, { FitAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
  ]);
  const container = document.createElement("div");
  container.className = "h-full w-full min-h-0";
  const colors = getComputedStyle(document.documentElement);
  const color = (token: string) => colors.getPropertyValue(token).trim() || undefined;
  const term = new Terminal({
    fontFamily: "JetBrains Mono, ui-monospace, monospace",
    fontSize: 12,
    // 05-settings-pages.md §5.5's "Scrollback — older lines are dropped once the buffer is full".
    // Read at construction because xterm takes it as an option; a pane already open keeps its buffer,
    // which is the honest behaviour for a setting that decides how much history to allocate.
    scrollback: getTerminalScrollback(),
    cursorBlink: true,
    theme: {
      background: color("--color-bg-0"),
      foreground: color("--color-text-1"),
      cursor: color("--color-accent"),
    },
    convertEol: true,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(container);

  const inst: Instance = {
    id,
    container,
    term: term as unknown as Instance["term"],
    fit,
    abort: null,
    backendId: null,
    observer: null,
    client: null,
    state: { status: "starting", message: null },
    output: "",
    cwd: null,
  };
  instances.set(id, inst);
  connectionState(inst, inst.state);

  registerLinks(term);

  // Decide the working directory before touching the transport. Omitting `cwd`
  // is what let the sidecar fall back to its own directory.
  const decision = resolveTerminalCwd(cwd);
  if (!decision.ok) {
    pendingOutput.delete(id);
    const line = `# ${decision.message}\n`;
    term.writeln(`\x1b[38;5;141m$ \x1b[0m\x1b[2m${decision.message}\x1b[0m`);
    appendCapturedOutput(inst, line);
    connectionState(inst, { status: "unavailable", message: decision.message });
    return;
  }
  inst.cwd = decision.cwd;
  const queued = pendingOutput.get(id);
  pendingOutput.delete(id);
  if (queued && (queued.cwd === null || terminalMatchesWorkspace(queued.cwd, decision.cwd))) {
    inst.term.write(queued.text);
    appendCapturedOutput(inst, queued.text);
  }

  // Input is forwarded only after a real process was accepted.
  try {
    const client = await getAgentClient();
    const session = await client.spawnTerminal(profile.command, {
      cols: term.cols,
      rows: term.rows,
      args: profile.args,
      cwd: decision.cwd,
    });
    if (typeof session.id !== "string" || !session.id.trim())
      throw new Error("Terminal services returned no valid process identity.");
    if (!terminalMatchesWorkspace(session.cwd, decision.cwd)) {
      await client.stopTerminal(session.id).catch(() => undefined);
      throw new Error(
        "Terminal services did not confirm the requested workspace. Wait for workspace services to synchronize, then retry.",
      );
    }
    if (instances.get(id) !== inst) {
      await client.stopTerminal(session.id).catch(() => undefined);
      return;
    }
    inst.client = client;
    inst.backendId = session.id;
    connectionState(inst, { status: "running", message: null });
    const abort = new AbortController();
    inst.abort = abort;
    void streamInto(client, session.id, inst, abort.signal);
    term.onData((data: string) => {
      if (inst.backendId && inst.state.status === "running")
        void client
          .writeTerminal(inst.backendId, data)
          .catch((cause: unknown) => reportUnavailable(inst, cause));
    });
  } catch (err) {
    reportUnavailable(inst, err);
  }
}

async function streamInto(
  client: Awaited<ReturnType<typeof getAgentClient>>,
  backendId: string,
  inst: Instance,
  signal: AbortSignal,
): Promise<void> {
  try {
    for await (const ev of client.terminalStream(
      backendId,
      signal,
    ) as AsyncIterable<TerminalStreamEvent>) {
      if (instances.get(inst.id) !== inst || signal.aborted) return;
      if (ev.type === "data") {
        inst.term.write(ev.chunk);
        appendCapturedOutput(inst, ev.chunk);
      } else if (ev.type === "exit") {
        // The sidecar tags *why* the process ended, so an expected exit, a
        // requested stop and a crash read differently instead of all showing
        // the same bare code.
        const reason = (ev as { reason?: string }).reason;
        const label =
          reason === "stopped"
            ? "[terminal stopped]"
            : reason === "crashed"
              ? "[terminal exited unexpectedly]"
              : `[process exited with code ${ev.code ?? "?"}]`;
        inst.term.write(`\r\n\x1b[2m${label}\x1b[0m\r\n`);
        appendCapturedOutput(inst, `\r\n${label}\r\n`);
        connectionState(inst, { status: "exited", message: label });
        onExit(inst.id, ev.code ?? null);
        return;
      } else if (ev.type === "error") {
        reportUnavailable(inst, ev.message);
        return;
      }
    }
    if (!signal.aborted)
      reportUnavailable(
        inst,
        "The terminal output connection closed. Retry to start a new process.",
      );
  } catch (cause) {
    if (!signal.aborted) reportUnavailable(inst, cause);
  }
}

const FILE_LINK_RE = /([\w./\\-]+\.[A-Za-z]{1,6}):(\d+)(?::(\d+))?/;

function registerLinks(term: unknown): void {
  const t = term as {
    registerLinkProvider?: (p: unknown) => void;
    buffer?: {
      active?: { getLine?: (i: number) => { translateToString?: () => string } | undefined };
    };
  };
  if (typeof t.registerLinkProvider !== "function") return;
  try {
    t.registerLinkProvider({
      provideLinks(lineNumber: number, callback: (links: unknown[] | undefined) => void) {
        const text = t.buffer?.active?.getLine?.(lineNumber - 1)?.translateToString?.() ?? "";
        const m = FILE_LINK_RE.exec(text);
        if (!m || m.index < 0) {
          callback(undefined);
          return;
        }
        const start = m.index + 1;
        callback([
          {
            range: {
              start: { x: start, y: lineNumber },
              end: { x: start + m[0].length, y: lineNumber },
            },
            text: m[0],
            activate: () => onOpenLink(m[1], Number(m[2])),
          },
        ]);
      },
    });
  } catch {
    /* link provider API mismatch — links are a nice-to-have */
  }
}

export function mountTerminal(id: string, parent: HTMLElement): void {
  const inst = instances.get(id);
  if (!inst) return;
  parent.appendChild(inst.container);
  inst.fit.fit();
  inst.term.focus();
  const onResize = () => {
    inst.fit.fit();
    if (inst.backendId && inst.client && inst.state.status === "running") {
      void inst.client
        .resizeTerminal(inst.backendId, inst.term.cols, inst.term.rows)
        .catch((cause: unknown) => reportUnavailable(inst, cause));
    }
  };
  inst.observer?.disconnect();
  inst.observer = new ResizeObserver(onResize);
  inst.observer.observe(parent);
  onResize();
}

export function unmountTerminal(id: string): void {
  const inst = instances.get(id);
  if (!inst) return;
  inst.observer?.disconnect();
  inst.observer = null;
  inst.container.remove();
}

export function findInTerminal(id: string, query: string, dir: "next" | "prev" = "next"): boolean {
  const inst = instances.get(id);
  if (!inst || !query) return false;
  // Dependency-free find: scan the buffer for the query and scroll to it.
  const term = inst.term as unknown as {
    buffer?: {
      active?: {
        length: number;
        getLine?: (i: number) => { translateToString?: () => string } | undefined;
      };
    };
    scrollToLine?: (n: number) => void;
  };
  const len = term.buffer?.active?.length ?? 0;
  const q = query.toLowerCase();
  const order = dir === "next" ? range(0, len) : range(len - 1, -1, -1);
  for (const i of order) {
    const line = term.buffer?.active?.getLine?.(i)?.translateToString?.() ?? "";
    if (line.toLowerCase().includes(q)) {
      term.scrollToLine?.(i);
      return true;
    }
  }
  return false;
}

function range(start: number, end: number, step = 1): number[] {
  const out: number[] = [];
  for (let i = start; step > 0 ? i < end : i > end; i += step) out.push(i);
  return out;
}

export function clearTerminal(id: string): void {
  instances.get(id)?.term.clear();
}

/** Write raw text to a terminal's xterm view (used to stream agent
 *  `run_command` output into the live pane). No-op if the instance is gone. */
export function writeToTerminal(id: string, data: string, expectedCwd?: string | null): void {
  const instance = instances.get(id);
  if (!instance) {
    if (!expectedCwd) return;
    const queued = pendingOutput.get(id);
    pendingOutput.set(id, {
      cwd: expectedCwd ?? null,
      text: ((queued?.cwd === (expectedCwd ?? null) ? queued.text : "") + data).slice(
        -MAX_CAPTURED_OUTPUT,
      ),
    });
    return;
  }
  if (expectedCwd && !terminalMatchesWorkspace(instance.cwd, expectedCwd)) return;
  instance.term.write(data);
  appendCapturedOutput(instance, data);
}

/** Kill the backend PTY for `id` but keep the xterm (so scrollback stays). */
export async function killTerminal(id: string): Promise<void> {
  const inst = instances.get(id);
  if (!inst?.backendId) return;
  try {
    await inst.client?.stopTerminal(inst.backendId);
  } catch {
    /* already gone */
  }
}

/** Fully dispose: kill the backend, abort the stream, destroy the xterm. */
export async function disposeTerminal(id: string, preserveRequest = false): Promise<void> {
  if (!preserveRequest) requestedRoots.delete(id);
  const pending = pendingCreations.get(id);
  if (pending) await pending.catch(() => undefined);
  pendingOutput.delete(id);
  const inst = instances.get(id);
  if (!inst) return;
  instances.delete(id);
  for (const listener of terminalStateListeners.get(id) ?? []) listener();
  pendingOutput.delete(id);
  inst.abort?.abort();
  inst.observer?.disconnect();
  if (inst.backendId) {
    try {
      await inst.client?.stopTerminal(inst.backendId);
    } catch {
      /* ignore */
    }
  }
  try {
    inst.term.dispose();
  } catch {
    /* ignore */
  }
  inst.container.remove();
}
