/**
 * The hooks the user configured — Settings → Hooks, P2 item 17.
 *
 * ## Why this is not a `SETTINGS_REGISTRY` entry
 *
 * `lib/settings.ts` stores scalars (`boolean | string | number`) and sanitises a scope against the
 * registry's specs. A hook is a record with six fields and there are many of them, so the only way it
 * would fit is as a JSON string in one setting — a blob no `coerce` could check, sitting in a page that
 * renders every registry key as a text box. So this is its own store, kept to the smallest shape that
 * `zoc-transport.ts` can put on the wire.
 *
 * ## Why the renderer holds them at all
 *
 * Agent_Runtime is a separate process; the run request is the boundary a hook's command crosses, and
 * `hooks/runner.ts` takes it from there and nowhere else. That is the whole security argument: a hook
 * is arbitrary shell, so it must come from a store only the user writes — never from model output, and
 * never from a tool's arguments.
 *
 * Sanitised on read, like `trust.ts` does with its policy. Not because web storage is hostile, but
 * because a half-written or hand-edited entry would otherwise reach the runtime's closed schema and
 * turn *every* run into a 422 — a broken hook must cost the hook, not the app.
 */

/** Matches `hooks/runner.ts`'s `HookEvent`; the runtime's schema is the enforcing copy. */
export type HookEvent = "PreToolUse" | "PostToolUse";

export interface HookConfig {
  /** Stable across edits, so a React key and a removal do not depend on the command text. */
  readonly id: string;
  readonly event: HookEvent;
  /** An exact tool name, or `"*"`/empty for every tool. A literal, never a pattern. */
  readonly matcher: string;
  readonly command: string;
  readonly args: readonly string[];
  /** `PreToolUse` only. The runner ignores it on a post-hook rather than honouring it. */
  readonly blocking: boolean;
  /** Off means configured but not sent, so a hook can be parked without being deleted. */
  readonly enabled: boolean;
}

const KEY = "zoc.hooks";

/** The runtime caps the list at 50 and each command at 512; refuse locally rather than 422 later. */
export const MAX_HOOKS = 50;
export const MAX_COMMAND_LENGTH = 512;

let cache: HookConfig[] | null = null;

function storage(): Storage | null {
  if (typeof localStorage === "undefined" || localStorage === null) return null;
  // Both, for the reason `settings.ts` gives: Node exposes a partial `localStorage` shim whose
  // `getItem` is not a function, and a guard that only checks existence makes every write a silent
  // no-op. Absent means the list lives in `cache` for the session, which is the honest degradation.
  if (typeof localStorage.getItem !== "function" || typeof localStorage.setItem !== "function") {
    return null;
  }
  return localStorage;
}

/** Exported for its own test: this is the decision, and the CRUD around it is bookkeeping. */
export function sanitizeHooks(raw: unknown): HookConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: HookConfig[] = [];
  for (const entry of raw.slice(0, MAX_HOOKS)) {
    const hook = entry as Partial<HookConfig> | null;
    if (typeof hook?.command !== "string" || hook.command.trim().length === 0) continue;
    if (hook.event !== "PreToolUse" && hook.event !== "PostToolUse") continue;
    out.push({
      id: typeof hook.id === "string" && hook.id.length > 0 ? hook.id : newHookId(),
      event: hook.event,
      matcher: typeof hook.matcher === "string" ? hook.matcher : "*",
      command: hook.command.trim().slice(0, MAX_COMMAND_LENGTH),
      args: Array.isArray(hook.args)
        ? hook.args.filter((arg): arg is string => typeof arg === "string").slice(0, 64)
        : [],
      // Both default to the safer reading of a malformed entry: a hook that does not block, and one
      // that is on only because it says so.
      blocking: hook.blocking === true,
      enabled: hook.enabled !== false,
    });
  }
  return out;
}

export function newHookId(): string {
  return `hook_${Math.random().toString(36).slice(2, 10)}`;
}

export function getHooks(): readonly HookConfig[] {
  if (cache !== null) return cache;
  const store = storage();
  if (store === null) {
    cache = [];
    return cache;
  }
  try {
    const raw = store.getItem(KEY);
    cache = sanitizeHooks(raw === null ? null : JSON.parse(raw));
  } catch {
    cache = [];
  }
  return cache;
}

function save(next: HookConfig[]): void {
  cache = next;
  const store = storage();
  if (store !== null) {
    try {
      store.setItem(KEY, JSON.stringify(next));
    } catch {
      /* quota or private mode — the in-memory list still governs this session */
    }
  }
  emit();
}

export function addHook(hook: Omit<HookConfig, "id">): void {
  const current = getHooks();
  if (current.length >= MAX_HOOKS) return;
  save([...current, { ...hook, id: newHookId() }]);
}

export function removeHook(id: string): void {
  save(getHooks().filter((hook) => hook.id !== id));
}

export function setHookEnabled(id: string, enabled: boolean): void {
  save(getHooks().map((hook) => (hook.id === id ? { ...hook, enabled } : hook)));
}

/**
 * The run request's `hooks`, which is the disabled ones dropped and `id` left behind.
 *
 * `id` is a renderer concern — the runtime keys nothing by it — and its schema is closed, so sending
 * one would be a 422 on every run.
 */
export function hooksForRun(): Array<{
  event: HookEvent;
  matcher?: string;
  command: string;
  args: string[];
  blocking: boolean;
  timeoutMs?: number;
}> {
  return getHooks()
    .filter((hook) => hook.enabled)
    .map((hook) => ({
      event: hook.event,
      ...(hook.matcher.trim() === "" || hook.matcher.trim() === "*"
        ? {}
        : { matcher: hook.matcher.trim() }),
      command: hook.command,
      args: [...hook.args],
      blocking: hook.blocking,
    }));
}

// ── pub/sub ───────────────────────────────────────────────────────────────
const listeners = new Set<() => void>();
function emit(): void {
  for (const fn of listeners) fn();
}

export function subscribeHooks(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Test-only reset of the in-memory list. */
export function __resetHooksForTests(): void {
  cache = null;
}
