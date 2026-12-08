/**
 * Settings system (develop.md Phase 10, ui-rebuild UR4).
 *
 * A small, typed settings registry with two persisted scopes — **user**
 * (applies across every workspace) and **workspace** (overrides the user value
 * for the current project). The effective value of a setting is computed as
 *
 *     default  <  user  <  workspace
 *
 * The resolution above the store is pure and unit-tests without a DOM. *Where* a
 * scope is stored is one seam below it ({@link ScopeStore}), and in the desktop
 * shell that is disk: the user scope is a field in `~/.zoc-studio/desktop.json`,
 * the workspace scope is the project's own `.zoc/settings.json`. See
 * {@link hydrateSettings} for why a synchronous cache still sits in front.
 *
 * A tiny pub/sub lets React surfaces re-render when a value changes.
 */

import { formatKeybinding } from "./keybinding-format";
import { isTauri, settingsScopeGet, settingsScopeSet } from "./tauri-bridge";

export type SettingScope = "user" | "workspace";
export type SettingValue = boolean | string | number;
export type SettingType = "boolean" | "enum" | "number" | "string";

export interface SettingSpec {
  key: string;
  label: string;
  description: string;
  category: string;
  type: SettingType;
  default: SettingValue;
  /** Allowed values for an `enum` setting. */
  options?: { value: string; label: string }[];
  /** Bounds for a `number` setting. */
  min?: number;
  max?: number;
}

/**
 * The registry. Only settings that are actually wired into the running app are
 * listed — `applyEffectiveSettings()` (in the store) pushes these into runtime
 * state, so every entry here does something real.
 */
export const SETTINGS_REGISTRY: SettingSpec[] = [
  {
    key: "editor.minimap",
    label: "Editor: Minimap",
    description: "Show the minimap overview on the right edge of the editor.",
    category: "Editor",
    type: "boolean",
    default: false,
  },
  {
    key: "editor.stickyScroll",
    label: "Editor: Sticky Scroll",
    description: "Pin enclosing scopes (class/function headers) to the top while scrolling.",
    category: "Editor",
    type: "boolean",
    default: false,
  },
  {
    key: "editor.breadcrumbs",
    label: "Editor: Breadcrumbs",
    description: "Show the path + symbol breadcrumbs bar above the editor.",
    category: "Editor",
    type: "boolean",
    default: true,
  },
  {
    key: "editor.fontSize",
    label: "Editor: Font Size",
    description: "Controls the editor font size in pixels.",
    category: "Editor",
    type: "number",
    default: 13,
    min: 8,
    max: 32,
  },
  {
    key: "agent.defaultMode",
    label: "Agent: Default Mode",
    description: "The conversation mode new sessions start in.",
    category: "Agent",
    type: "enum",
    default: "agent",
    options: [
      { value: "ask", label: "Ask (read-only)" },
      { value: "plan", label: "Plan (review before apply)" },
      { value: "agent", label: "Agent (full autonomy)" },
    ],
  },
  {
    key: "agent.reasoningEffort",
    label: "Agent: Reasoning Effort",
    description:
      "How much reasoning budget a run uses. Higher trades speed for depth. Ignored by models with no reasoning-effort parameter.",
    category: "Agent",
    type: "enum",
    default: "medium",
    options: [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
    ],
  },
  {
    key: "agent.autonomy",
    label: "Agent: Autonomy",
    description: "How much the agent may do before pausing for approval.",
    category: "Agent",
    type: "enum",
    default: "High",
    options: [
      { value: "Low", label: "Low" },
      { value: "Medium", label: "Medium" },
      { value: "High", label: "High" },
    ],
  },
  {
    key: "agent.transcriptionBackend",
    label: "Agent: Voice Transcription",
    description: "Choose the transcription backend used by the chat composer microphone control.",
    category: "Agent",
    type: "enum",
    default: "none",
    options: [
      { value: "none", label: "Off" },
      { value: "browser", label: "Browser speech recognition" },
    ],
  },
  {
    /**
     * ui-rebuild UR4.6, UR4.8. Added **with** its consumer: `lib/reduced-motion.ts`'s
     * `useReducedMotion` reads it, and every animated surface in the app already resolves through
     * that hook. Registry entries whose value nothing reads are the defect UR4.8 is about, so this
     * one arrived in the same change as the code that obeys it.
     *
     * Three values rather than a switch, because "off" is genuinely different from "follow the OS":
     * a user whose system asks for reduced motion and who wants animation here has no way to say so
     * with a boolean.
     */
    key: "ui.reduceMotion",
    label: "Appearance: Reduce Motion",
    description:
      "Replace animations with a static state. Follow system uses your OS accessibility setting.",
    category: "Appearance",
    type: "enum",
    default: "system",
    options: [
      { value: "system", label: "Follow system" },
      { value: "always", label: "Always reduce" },
      { value: "never", label: "Never reduce" },
    ],
  },
  /* ── 05-settings-pages.md §5.3 Chat ─────────────────────────────────────
   *
   * "These settings must visibly change Agent Chat (2.3) — assert that in tests." Each of the four is
   * read by `screens/AgentChat.tsx` or `features/chat/markdown/Markdown.tsx`, and
   * `features/settings/__tests__/chat-settings.test.tsx` drives the screen to prove it.
   */
  {
    key: "chat.sendWith",
    label: "Send message with",
    description: "The other chord inserts a newline instead.",
    category: "Chat",
    type: "enum",
    default: "enter",
    options: [
      { value: "enter", label: "Enter" },
      { value: "mod-enter", label: sendShortcutLabel("mod-enter") },
    ],
  },
  {
    key: "git.newSessionWorktree",
    label: "Create a Git worktree for new Agent sessions",
    description: "Start new Agent sessions in a separate worktree for this workspace.",
    category: "Git & Worktrees",
    type: "boolean",
    default: true,
  },
  {
    key: "chat.showTokenCounts",
    label: "Show token counts",
    description: "The run header's prompt and completion totals.",
    category: "Chat",
    type: "boolean",
    default: true,
  },
  {
    key: "chat.showThinking",
    label: "Show thinking blocks",
    description: "Reasoning arrives collapsed either way; off hides the block entirely.",
    category: "Chat",
    type: "boolean",
    default: true,
  },
  {
    key: "chat.wrapCode",
    label: "Wrap long code blocks",
    description: "Off scrolls a long line sideways inside its block.",
    category: "Chat",
    type: "boolean",
    default: false,
  },
  /* ── 05-settings-pages.md §5.2 Appearance ───────────────────────────────
   *
   * Six keys, one consumer: `lib/appearance.ts` applies all of them to the document root, so a
   * surface never reads them. That is why they are CSS-shaped values rather than component props —
   * "that is why tokens are CSS variables", as §5.2 puts it.
   */
  {
    key: "appearance.theme",
    label: "Theme",
    description: "Dark is the design's own palette. Light re-declares the same token names.",
    category: "Appearance",
    type: "enum",
    default: "dark",
    options: [
      { value: "dark", label: "Dark" },
      { value: "light", label: "Light" },
      { value: "system", label: "Follow system" },
    ],
  },
  {
    key: "appearance.accent",
    label: "Accent",
    description: "Recolours actions and highlights only. Surfaces and text stay as they are.",
    category: "Appearance",
    type: "enum",
    default: "mint",
    options: [
      { value: "mint", label: "Mint" },
      { value: "blue", label: "Blue" },
      { value: "violet", label: "Violet" },
      { value: "amber", label: "Amber" },
      { value: "rose", label: "Rose" },
      { value: "green", label: "Green" },
      { value: "grey", label: "Grey" },
    ],
  },
  {
    key: "appearance.density",
    label: "Density",
    description: "Compact tightens row heights across every list and settings card.",
    category: "Appearance",
    type: "enum",
    default: "comfortable",
    options: [
      { value: "comfortable", label: "Comfortable" },
      { value: "compact", label: "Compact" },
    ],
  },
  {
    key: "appearance.uiFont",
    label: "Interface font",
    description:
      "Inter is the design's own face. System uses whatever this machine calls its UI font.",
    category: "Appearance",
    type: "enum",
    default: "inter",
    options: [
      { value: "inter", label: "Inter" },
      { value: "system", label: "System UI" },
    ],
  },
  {
    key: "appearance.monoFont",
    label: "Editor font",
    description: "Applies to every mono value, the diff and the terminal.",
    category: "Appearance",
    type: "enum",
    default: "jetbrains",
    options: [
      { value: "jetbrains", label: "JetBrains Mono" },
      { value: "system", label: "System monospace" },
    ],
  },
  {
    key: "appearance.zoom",
    label: "Zoom",
    description: "Scales the whole window. ⌘+ and ⌘− write this same value.",
    category: "Appearance",
    type: "enum",
    default: "100",
    options: [
      { value: "90", label: "90%" },
      { value: "100", label: "100%" },
      { value: "110", label: "110%" },
      { value: "120", label: "120%" },
      { value: "130", label: "130%" },
    ],
  },
  /* ── §5.5 Editor & Terminal ─────────────────────────────────────────── */
  {
    key: "editor.wordWrap",
    label: "Word wrap",
    description: "Wrap instead of scrolling long lines sideways.",
    category: "Editor",
    type: "boolean",
    default: false,
  },
  {
    key: "terminal.dockHeight",
    label: "Docked height",
    description: "How much room the bottom dock takes when open.",
    category: "Terminal",
    type: "enum",
    default: "238",
    options: [
      { value: "180", label: "180 px" },
      { value: "238", label: "238 px" },
      { value: "320", label: "320 px" },
    ],
  },
  {
    key: "terminal.scrollback",
    label: "Scrollback",
    description: "Older lines are dropped once the buffer is full.",
    category: "Terminal",
    type: "enum",
    default: "10000",
    options: [
      { value: "2000", label: "2,000 lines" },
      { value: "10000", label: "10,000 lines" },
      { value: "50000", label: "50,000 lines" },
    ],
  },
  {
    /**
     * 03-onboarding.md §3.0/§3.8: "On finish persist `onboarded: true`".
     *
     * In the registry rather than a bare `localStorage` flag because it must survive the way every
     * other durable preference does — `settingsScopeGet`/`Set` put the user scope on disk, and a
     * flag living only in web storage would re-run the wizard after a cache clear on a machine
     * that has already been set up. Its reader is `App.tsx`, which gates the whole shell on it.
     *
     * Its own category rather than Agent or Appearance: "Setup" is where §3.8's "Rerun this setup
     * any time from Settings → About" will look for it.
     *
     * The approval posture §3.7 collects is deliberately **not** here. `lib/trust.ts` already owns
     * it as `PermissionConfig.runMode`, whose four values are §3.7's four cards, and whose value the
     * permission engine actually enforces. A second copy in this registry is precisely the duplicate
     * state §3.7 forbids.
     */
    key: "app.onboarded",
    label: "Setup: Completed",
    description: "Whether first-run setup has finished. Turn this off to run it again.",
    category: "Setup",
    type: "boolean",
    default: false,
  },
];

const USER_KEY = "zoc.settings.user";
const WORKSPACE_KEY = "zoc.settings.workspace";

export function specFor(key: string): SettingSpec | undefined {
  return SETTINGS_REGISTRY.find((s) => s.key === key);
}

/** Coerce a raw value to a valid one for `spec`, or `undefined` when invalid. */
export function coerce(spec: SettingSpec, value: unknown): SettingValue | undefined {
  switch (spec.type) {
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "number": {
      if (typeof value !== "number" || Number.isNaN(value)) return undefined;
      if (spec.min !== undefined && value < spec.min) return undefined;
      if (spec.max !== undefined && value > spec.max) return undefined;
      return value;
    }
    case "enum":
      return typeof value === "string" && (spec.options ?? []).some((o) => o.value === value)
        ? value
        : undefined;
    case "string":
      return typeof value === "string" ? value : undefined;
    default:
      return undefined;
  }
}

/** Keep only known, valid keys from a raw stored object. */
export function sanitizeScope(raw: unknown): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const spec of SETTINGS_REGISTRY) {
    const v = coerce(spec, (raw as Record<string, unknown>)[spec.key]);
    if (v !== undefined) out[spec.key] = v;
  }
  return out;
}

/**
 * Where the two scopes are stored — ui-rebuild UR4.5.
 *
 * One indirection, and it exists because the browser's `Storage` is not always there. Node 22
 * exposes a `localStorage` global that is not a `Storage` unless the process was started with
 * `--localstorage-file`, so in the Vitest environment `localStorage.getItem` is **not a function**.
 * The old guard returned `null` for that case, which made every read resolve to the registry default
 * and every write a silent no-op: the whole settings system was untested by construction, and a test
 * that set a value and read it back would have passed while asserting the default.
 *
 * So the fallback is a real store rather than an absence. Three backends, chosen once per process:
 * a working `Storage`, then this in-memory map. `designs.md` §5's Settings_Store is this seam — the
 * Tauri adapter joins it as a third case, and the pure resolution above it never learns which one
 * answered.
 */
interface ScopeStore {
  read(scope: SettingScope): Record<string, SettingValue>;
  write(scope: SettingScope, values: Record<string, SettingValue>): void;
}

function keyFor(scope: SettingScope): string {
  return scope === "user" ? USER_KEY : WORKSPACE_KEY;
}

function webStorage(): Storage | null {
  if (typeof localStorage === "undefined" || localStorage === null) return null;
  // Both, because a partial shim is the case that produced the silent no-op above.
  if (typeof localStorage.getItem !== "function" || typeof localStorage.setItem !== "function") {
    return null;
  }
  return localStorage;
}

function createStore(): ScopeStore {
  const web = webStorage();
  if (web !== null) {
    return {
      read(scope) {
        try {
          const raw = web.getItem(keyFor(scope));
          return raw === null ? {} : sanitizeScope(JSON.parse(raw));
        } catch {
          return {};
        }
      },
      write(scope, values) {
        try {
          web.setItem(keyFor(scope), JSON.stringify(sanitizeScope(values)));
        } catch {
          /* quota etc — nothing to do, and the in-memory read below is not a substitute */
        }
      },
    };
  }

  // No usable Storage: jsdom under Node 22, Ladle in some hosts, a locked-down webview.
  const memory = new Map<SettingScope, Record<string, SettingValue>>();
  return {
    read(scope) {
      return memory.get(scope) ?? {};
    },
    write(scope, values) {
      memory.set(scope, sanitizeScope(values));
    },
  };
}

let store: ScopeStore | null = null;

function scopeStore(): ScopeStore {
  store ??= createStore();
  return store;
}

export function loadScope(scope: SettingScope): Record<string, SettingValue> {
  return scopeStore().read(scope);
}

export function saveScope(scope: SettingScope, values: Record<string, SettingValue>): void {
  scopeStore().write(scope, values);
  // Persist the copy the store actually holds rather than the caller's argument,
  // so the durable file and the cache can never disagree about what was sanitized.
  schedulePersist(scope, scopeStore().read(scope));
  emit();
}

/* ── Disk-backed durability (ui-rebuild UR4.1, UR4.3, UR4.4, task 6.2) ─────
 *
 * The store above stays synchronous because it has to: `getSetting` is called from
 * render, and `applyEffectiveSettings` runs before the first frame. Tauri's
 * `invoke` is async. So this mirrors `lib/local-models.ts`'s arrangement rather
 * than inventing a second one — the cache answers *now*, disk is what is *true*,
 * and boot reconciles the two:
 *
 *   - {@link hydrateSettings} reads both scopes off disk and seeds the cache. Disk
 *     wins, which is what makes a cleared `localStorage` survivable.
 *   - A scope that exists only in the cache is written **up** to disk rather than
 *     discarded — an install from before 6.2 has its settings in `localStorage`
 *     and nowhere else.
 *   - Writes are debounced and whole-scope: a number input fires one `setSetting`
 *     per keystroke, and each would otherwise be a file write.
 */

/** How long a write waits for its neighbours. Long enough to coalesce a drag on a slider. */
const PERSIST_DEBOUNCE_MS = 250;

const pendingWrites = new Map<SettingScope, Record<string, SettingValue>>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistInFlight: Promise<void> | null = null;

function schedulePersist(scope: SettingScope, values: Record<string, SettingValue>): void {
  if (!isTauri()) return;
  pendingWrites.set(scope, values);
  persistTimer ??= setTimeout(() => {
    persistTimer = null;
    void flushSettings().catch(() => {
      // Keep failed writes queued for the next edit or an explicit flush before switching roots.
    });
  }, PERSIST_DEBOUNCE_MS);
}

/**
 * Write every pending scope now, and resolve when disk has it.
 *
 * Exported for the caller that cannot wait out a debounce: a test asserting
 * durability, and a shutdown path that must not lose the last keystroke.
 */
export async function flushSettings(): Promise<void> {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  // A debounce may already have taken the queue. Switching roots must still wait for that write,
  // including its failure, rather than mistake the temporarily empty queue for durable settings.
  if (persistInFlight !== null) {
    await persistInFlight;
    if (pendingWrites.size > 0) await flushSettings();
    return;
  }
  if (pendingWrites.size === 0) return;
  const write = persistPendingWrites();
  persistInFlight = write;
  try {
    await write;
  } finally {
    if (persistInFlight === write) persistInFlight = null;
  }
  if (pendingWrites.size > 0) await flushSettings();
}

async function persistPendingWrites(): Promise<void> {
  while (pendingWrites.size > 0) {
    const batch = [...pendingWrites];
    pendingWrites.clear();
    // Wait for both scopes to settle, and drain edits that arrived while writing, before a caller
    // can re-point Desktop_Core at another root. A failed workspace batch remains on its old root.
    const outcomes = await Promise.allSettled(
      batch.map(async ([scope, values]) => {
        try {
          await settingsScopeSet(scope, values);
        } catch (cause) {
          // A newer edit wins; otherwise retain this batch so a retry cannot silently lose it.
          if (!pendingWrites.has(scope)) pendingWrites.set(scope, values);
          throw cause;
        }
      }),
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

/**
 * Reconcile the synchronous cache with disk. Called once, at boot.
 *
 * Returns whether anything changed, so the caller can re-apply the effective
 * settings without doing so unconditionally — `applyEffectiveSettings` has already
 * run by the time this resolves, and re-running it for no reason would reset a
 * conversation mode the user may have changed in between.
 */
export async function hydrateSettings(): Promise<boolean> {
  if (!isTauri()) return false;
  const changed = await Promise.all([hydrateScope("user"), hydrateScope("workspace")]);
  const anyChanged = changed.some(Boolean);
  if (anyChanged) emit();
  return anyChanged;
}

async function hydrateScope(scope: SettingScope): Promise<boolean> {
  const stored = await settingsScopeGet(scope);
  // `null` is "Desktop_Core could not answer", which is not the same as "no
  // overrides": treating it as empty would blank the cache on a transient failure.
  if (stored === null) return false;

  const cached = scopeStore().read(scope);
  const disk = sanitizeScope(stored);
  if (Object.keys(disk).length === 0) {
    // Nothing on disk. A cache with content is a pre-6.2 install, whose settings
    // exist only in `localStorage`; write them up rather than lose them.
    if (Object.keys(cached).length > 0) await settingsScopeSet(scope, cached);
    return false;
  }

  if (JSON.stringify(disk) === JSON.stringify(cached)) return false;
  scopeStore().write(scope, disk);
  return true;
}

/**
 * Re-read the workspace scope after the workspace root changes (ui-rebuild UR4.4).
 *
 * Not {@link hydrateSettings}, and the difference is the whole reason this exists. Boot's rule is
 * "disk wins, and a cache-only scope migrates *up*" — correct when the cache and the file are two
 * copies of one project's settings. After a project switch they are two *different* projects, so
 * migrating up would write the previous project's overrides into the new project's
 * `.zoc/settings.json`, and an empty new project would keep inheriting the old one's values. Here
 * the file is the only authority and an empty one means "no overrides", including when that clears
 * the cache.
 *
 * Callers must have flushed pending writes *before* re-pointing the root: `settings_scope_set`
 * resolves the path from Desktop_Core's current workspace, so a debounced write in flight would
 * land in the wrong project. {@link store}'s `setWorkspaceRoot` is the one caller and does both.
 */
export async function reloadWorkspaceScope(clearPrevious = false): Promise<boolean> {
  if (!isTauri()) return false;
  if (clearPrevious) {
    scopeStore().write("workspace", {});
    emit();
  }
  const stored = await settingsScopeGet("workspace");
  if (stored === null) {
    if (clearPrevious) throw new Error("The new workspace's settings are unavailable.");
    return false;
  }
  const next = sanitizeScope(stored);
  if (JSON.stringify(next) === JSON.stringify(scopeStore().read("workspace"))) return false;
  scopeStore().write("workspace", next);
  emit();
  return true;
}

/** Merge default < user < workspace into the effective settings map. */
export function mergeSettings(
  user: Record<string, SettingValue>,
  workspace: Record<string, SettingValue>,
): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const spec of SETTINGS_REGISTRY) {
    out[spec.key] = spec.default;
    if (spec.key in user) out[spec.key] = user[spec.key];
    if (spec.key in workspace) out[spec.key] = workspace[spec.key];
  }
  return out;
}

/** The effective settings using whatever is persisted right now. */
export function effectiveSettings(): Record<string, SettingValue> {
  return mergeSettings(loadScope("user"), loadScope("workspace"));
}

export function getSetting(key: string): SettingValue | undefined {
  return effectiveSettings()[key];
}

/** Which scope a setting's effective value currently comes from. */
export function effectiveSource(key: string): "default" | SettingScope {
  if (key in loadScope("workspace")) return "workspace";
  if (key in loadScope("user")) return "user";
  return "default";
}

export function setSetting(scope: SettingScope, key: string, value: SettingValue): void {
  const spec = specFor(key);
  if (!spec) return;
  const v = coerce(spec, value);
  if (v === undefined) return;
  const current = loadScope(scope);
  saveScope(scope, { ...current, [key]: v });
}

/** Remove an explicit override so the setting falls back to the next scope. */
export function resetSetting(scope: SettingScope, key: string): void {
  const current = loadScope(scope);
  if (!(key in current)) return;
  const next = { ...current };
  delete next[key];
  saveScope(scope, next);
}

/** Substring search over label / key / description / category. */
export function searchSettings(query: string): SettingSpec[] {
  const q = query.trim().toLowerCase();
  if (!q) return SETTINGS_REGISTRY;
  return SETTINGS_REGISTRY.filter((s) =>
    `${s.label} ${s.key} ${s.description} ${s.category}`.toLowerCase().includes(q),
  );
}

// ── pub/sub ──────────────────────────────────────────────────────────────
const listeners = new Set<() => void>();
function emit(): void {
  for (const fn of listeners) fn();
}
export function subscribeSettings(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ── typed accessors ────────────────────────────────────────────────────────

/**
 * Keys read outside `features/settings`, exported so the consumer names the constant rather than a
 * string literal — the same reason {@link REDUCE_MOTION_KEY} exists.
 */
export const WORD_WRAP_KEY = "editor.wordWrap";
export const SEND_WITH_KEY = "chat.sendWith";
export const NEW_SESSION_WORKTREE_KEY = "git.newSessionWorktree";
export const SHOW_TOKEN_COUNTS_KEY = "chat.showTokenCounts";
export const SHOW_THINKING_KEY = "chat.showThinking";
export const WRAP_CODE_KEY = "chat.wrapCode";

export function sendShortcutLabel(setting: string): string {
  return setting === "mod-enter" ? formatKeybinding("mod+Enter") : "Enter";
}

/**
 * Does this keystroke send the turn? — §5.3's "Send message with".
 *
 * Pure and exported so the precedence is assertable without a DOM: with `mod-enter` a bare Enter is a
 * newline, and Shift+Enter is always a newline in both settings.
 */
export function sendsOnKey(event: {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}): boolean {
  if (event.key !== "Enter" || event.shiftKey) return false;
  const chord = getSetting(SEND_WITH_KEY);
  return chord === "mod-enter" ? event.metaKey || event.ctrlKey : !(event.metaKey || event.ctrlKey);
}
export const TERMINAL_SCROLLBACK_KEY = "terminal.scrollback";

/** The scrollback line count the terminal is constructed with. */
export function getTerminalScrollback(): number {
  const value = Number(getSetting(TERMINAL_SCROLLBACK_KEY));
  return Number.isFinite(value) && value > 0 ? value : 10_000;
}

/** The persisted key for the Reasoning_Effort selection (R17.3). */
export const REASONING_EFFORT_KEY = "agent.reasoningEffort";

export type ReasoningEffort = "low" | "medium" | "high";

/** The persisted Reasoning_Effort level, defaulting to `medium`. */
export function getReasoningEffort(): ReasoningEffort {
  const value = getSetting(REASONING_EFFORT_KEY);
  return value === "low" || value === "medium" || value === "high" ? value : "medium";
}

/** Persist the Reasoning_Effort level to the user scope (R17.3). */
export function setReasoningEffort(effort: ReasoningEffort): void {
  setSetting("user", REASONING_EFFORT_KEY, effort);
}

/** The persisted reduced-motion preference (ui-rebuild UR4.6). */
export const REDUCE_MOTION_KEY = "ui.reduceMotion";

export type ReduceMotionPreference = "system" | "always" | "never";

export function getReduceMotion(): ReduceMotionPreference {
  const value = getSetting(REDUCE_MOTION_KEY);
  return value === "always" || value === "never" ? value : "system";
}

/**
 * Resolve the preference against the OS query.
 *
 * Pure and exported so the precedence is assertable without a `matchMedia` stub: the interesting
 * case is a user who asks for animation on a system that asks for less, and that is a claim about
 * two booleans rather than about a hook.
 */
export function resolveReducedMotion(
  preference: ReduceMotionPreference,
  systemPrefersReduced: boolean,
): boolean {
  if (preference === "always") return true;
  if (preference === "never") return false;
  return systemPrefersReduced;
}
