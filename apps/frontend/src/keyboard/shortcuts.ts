/**
 * Every keyboard shortcut in ZOC AI, once — 06-polish.md §6.2.
 *
 * "`src/keyboard/shortcuts.ts` is the single registry: `{id, keys, scope, label, run}`. Settings →
 * Keyboard renders it, the command palette searches it, and no component may attach a raw key listener
 * that is not in it."
 *
 * ## How a shortcut gets its behaviour
 *
 * The registry is **data**: it can be rendered and searched without importing a single screen. Behaviour
 * arrives one of two ways:
 *
 *   - `run` in the entry, for actions that are module-level functions (open settings, toggle the dock).
 *     {@link useShortcuts} binds these for the `global` scope, so they work wherever the app is.
 *   - a handler passed by the mounted surface — `useShortcuts("review", { "review.keep": keepFile })`.
 *     A scope is active exactly while a surface that owns it is mounted, which is what makes `j` mean
 *     "next file" on Review and nothing anywhere else.
 *
 * ## `where: "element"`
 *
 * Three of §6.2's shortcuts are not window shortcuts and must not be: Enter in a composer, Enter on an
 * onboarding form, ⌘P inside the file popup. A window listener for Enter would fire for every focused
 * button in the app. Those entries are declared here — so the page and the palette still list them, and
 * so this file remains the answer to "what does Enter do" — and their surfaces implement them locally
 * with the native mechanism (a form's implicit submit, a textarea's own handler).
 *
 * ## What is deliberately absent
 *
 * §6.2 lists ⌘1…9 "jump to session". The sidebar's session list is still `fixtures/sessions` and its
 * `onSelect` has no wiring, so a jump would select a fixture and change nothing on screen. A shortcut
 * that does nothing is worse than a missing one: it teaches a key that will later mean something else.
 * It lands with the session list's real producer.
 */

import { bindCommands } from "./command-registry";
import { useEffect, useRef } from "react";

import { formatKeybinding, isMacPlatform } from "@/lib/keybinding-format";
import {
  effectiveKeybinding,
  loadOverrides,
  type KeybindingOverrides,
} from "@/lib/keybinding-overrides";

export type ShortcutScope =
  | "global"
  | "chat"
  | "terminal"
  | "review"
  | "onboarding"
  | "popup"
  | "editor";

export interface Shortcut {
  /** Stable id. The handler map and the override store both key off this. */
  id: string;
  /** Normalized chord in `lib/commands.ts`'s grammar: `mod+k`, `shift+enter`, `j`, `mod+alt+b`. */
  keys: string;
  scope: ShortcutScope;
  /** Sentence case, as Settings → Keyboard and the palette render it. */
  label: string;
  /** Where the key is heard. `window` (default) is bound by `useShortcuts`. */
  where?: "window" | "element";
  /** Module-level action. Global entries with one work without a mounted owner. */
  run?: () => void;
}

/**
 * The registry.
 *
 * `run` is deliberately absent from most entries: filling it here would mean this module importing the
 * screens, and the palette would then pull every screen into its chunk. The surfaces pass handlers.
 */
export const SHORTCUTS: readonly Shortcut[] = [
  // ── Global ──────────────────────────────────────────────────────────────
  { id: "palette.open", keys: "mod+k", scope: "global", label: "Command palette" },
  { id: "session.new", keys: "mod+n", scope: "global", label: "New session" },
  { id: "settings.open", keys: "mod+,", scope: "global", label: "Open settings" },
  { id: "workspace.switch", keys: "mod+shift+p", scope: "global", label: "Switch workspace" },
  { id: "sidebar.toggle", keys: "mod+b", scope: "global", label: "Toggle the sidebar" },
  { id: "terminal.toggle", keys: "mod+j", scope: "global", label: "Toggle the terminal dock" },
  { id: "rightPanel.toggle", keys: "mod+alt+b", scope: "global", label: "Toggle the right panel" },

  {
    id: "editor.save",
    keys: "mod+s",
    scope: "editor",
    label: "Save the current file",
    where: "element",
  },
  {
    id: "editor.open",
    keys: "mod+p",
    scope: "editor",
    label: "Open workspace file",
    where: "element",
  },
  {
    id: "editor.undo",
    keys: "mod+z",
    scope: "editor",
    label: "Undo editor change",
    where: "element",
  },
  {
    id: "editor.redo",
    keys: "mod+shift+z",
    scope: "editor",
    label: "Redo editor change",
    where: "element",
  },
  {
    id: "editor.format",
    keys: "alt+shift+f",
    scope: "editor",
    label: "Format the current file",
    where: "element",
  },
  { id: "editor.gotoLine", keys: "mod+g", scope: "editor", label: "Go to line", where: "element" },
  {
    id: "editor.gotoSymbol",
    keys: "mod+shift+o",
    scope: "editor",
    label: "Go to symbol in file",
    where: "element",
  },

  // ── Chat (§2.3) ─────────────────────────────────────────────────────────
  {
    id: "chat.send",
    keys: "enter",
    scope: "chat",
    label: "Send the message",
    where: "element",
  },
  {
    id: "chat.newline",
    keys: "shift+enter",
    scope: "chat",
    label: "Insert a newline",
    where: "element",
  },
  { id: "chat.interrupt", keys: "escape", scope: "chat", label: "Interrupt the run" },
  { id: "chat.attach", keys: "mod+shift+a", scope: "chat", label: "Attach files" },

  // ── Review (§2.4) ───────────────────────────────────────────────────────
  /* The dock's four, `where: "element"` for a reason the legacy `useTerminalPaneShortcuts` got wrong: it
   * attached a raw window listener, so ⌘W closed a terminal pane anywhere in the app — including over the
   * settings popup, and in a packaged window where ⌘W is "close window". Bound on the dock's own section,
   * they only fire while focus is in the dock, which is the only place they mean anything. */
  {
    id: "terminal.split",
    keys: "mod+d",
    scope: "terminal",
    label: "Split the terminal",
    where: "element",
  },
  {
    id: "terminal.closePane",
    keys: "mod+w",
    scope: "terminal",
    label: "Close this terminal pane",
    where: "element",
  },
  {
    id: "terminal.nextPane",
    keys: "mod+]",
    scope: "terminal",
    label: "Next terminal pane",
    where: "element",
  },
  {
    id: "terminal.prevPane",
    keys: "mod+[",
    scope: "terminal",
    label: "Previous terminal pane",
    where: "element",
  },

  { id: "review.next", keys: "j", scope: "review", label: "Next file in the queue" },
  { id: "review.prev", keys: "k", scope: "review", label: "Previous file in the queue" },
  {
    id: "review.open",
    keys: "enter",
    scope: "review",
    label: "Open the selected diff",
    // Element, for the same reason as the composer's Enter: a window listener would also fire while a
    // Keep or Revert button has focus, and the row would open behind the click the user just made.
    where: "element",
  },
  { id: "review.keep", keys: "a", scope: "review", label: "Keep the selected file" },
  { id: "review.revert", keys: "x", scope: "review", label: "Revert the selected file" },

  // ── Onboarding (§3.0) ───────────────────────────────────────────────────
  {
    id: "onboarding.primary",
    keys: "enter",
    scope: "onboarding",
    label: "Continue",
    where: "element",
  },
  { id: "onboarding.back", keys: "mod+arrowleft", scope: "onboarding", label: "Back a step" },

  // ── Popups (§6.2's focus rules) ─────────────────────────────────────────
  { id: "popup.close", keys: "escape", scope: "popup", label: "Close the popup" },
  {
    id: "codePopup.jumpFile",
    keys: "mod+p",
    scope: "popup",
    label: "Jump to a file in the viewer",
    where: "element",
  },
  { id: "settings.runtime", keys: "ctrl+shift+r", scope: "popup", label: "Settings → Runtime" },
  { id: "settings.hardware", keys: "ctrl+shift+h", scope: "popup", label: "Settings → Hardware" },
];

const BY_ID = new Map(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));

export function shortcutById(id: string): Shortcut | undefined {
  return BY_ID.get(id);
}

export function shortcutsInScope(scope: ShortcutScope): readonly Shortcut[] {
  return SHORTCUTS.filter((shortcut) => shortcut.scope === scope);
}

/**
 * The chord this shortcut is bound to *now* — the user's override if they set one.
 *
 * `lib/keybinding-overrides.ts` is the persisted map Settings → Keyboard writes, and routing both the
 * dispatcher and the display through it is what makes rebinding real: without this the page would store
 * a chord that nothing listened for.
 */
export function chordFor(
  shortcut: Shortcut,
  overrides: KeybindingOverrides = loadOverrides(),
): string | null {
  return effectiveKeybinding({ id: shortcut.id, keybinding: shortcut.keys }, overrides) ?? null;
}

/** ⌘⇧A / Ctrl+Shift+A, from the one platform-aware formatter §5.6 also uses. */
export function formatShortcut(shortcut: Shortcut, mac = isMacPlatform()): string {
  return formatKeybinding(chordFor(shortcut) ?? undefined, mac);
}

/**
 * A keystroke in the registry's grammar.
 *
 * `lib/commands.ts`'s `eventToKeybinding` returns `null` without a modifier, which is correct for a
 * VS-Code-style command registry and wrong here: §6.2's Review scope is bare `j`, `k`, `a`, `x`, and
 * Chat's interrupt is bare Escape. So the grammar is the same and the modifier is not required.
 *
 * `ctrl` is distinct from `mod` on purpose. The settings rail prints `⌃⇧R`, which is Control on every
 * platform — folding it into `mod` would make it Cmd on a Mac and collide with nothing on Linux.
 */
export function chordOf(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): string | null {
  const key = event.key.toLowerCase();
  if (key === "control" || key === "meta" || key === "shift" || key === "alt") return null;
  const parts: string[] = [];
  if (event.metaKey) parts.push("mod");
  else if (event.ctrlKey) parts.push(isMacPlatform() ? "ctrl" : "mod");
  if (event.shiftKey) parts.push("shift");
  if (event.altKey) parts.push("alt");
  parts.push(key);
  return parts.join("+");
}

/** The same, accepting the `ctrl+` spelling on a non-Mac where `mod` is also Control. */
function matches(bound: string, chord: string): boolean {
  if (bound === chord) return true;
  // On Linux and Windows `mod` *is* Control, so `ctrl+shift+r` and `mod+shift+r` are one keystroke.
  return !isMacPlatform() && bound.replace(/^ctrl\+/u, "mod+") === chord;
}

/** True when the keystroke belongs to a text field, where a bare letter is typing rather than a chord. */
function isTextEntry(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (element === null || typeof element.tagName !== "string") return false;
  return (
    element.tagName === "TEXTAREA" ||
    element.tagName === "INPUT" ||
    element.isContentEditable === true
  );
}

export interface ShortcutHandlers {
  [id: string]: (() => void) | undefined;
}

/**
 * Bind one scope's window shortcuts for as long as the calling surface is mounted.
 *
 * One listener per scope rather than one per shortcut, and the dispatch is a lookup — so a surface that
 * owns six shortcuts costs one listener, and the set it binds is visible in one object at the call site.
 *
 * A bare-letter chord is ignored while focus is in a text field. Anything with a modifier is not: ⌘K has
 * to open the palette from inside the composer, which is where the user usually is.
 */
export function useShortcuts(scope: ShortcutScope, handlers: ShortcutHandlers = {}): void {
  /* The handler map is an object literal at every call site, so it is a new reference on every render.
   * Held in a ref and read at keystroke time: depending on it would tear down and re-add the listener on
   * each render, and leaving it out of the deps would freeze the first render's closures. */
  const latest = useRef(handlers);
  latest.current = handlers;

  const handlerIds = Object.keys(handlers).filter((id) => typeof handlers[id] === "function").sort().join("\0");
  useEffect(
    () =>
      bindCommands(
        handlerIds
          .split("\0")
          .filter(Boolean)
          .map((id) => ({
            id,
            label: SHORTCUTS.find((shortcut) => shortcut.id === id)?.label ?? id,
            run: () => latest.current[id]?.(),
          })),
      ),
    [scope, handlerIds],
  );

  useEffect(() => {
    const bound = SHORTCUTS.filter(
      (shortcut) => shortcut.scope === scope && (shortcut.where ?? "window") === "window",
    );
    if (bound.length === 0) return;

    const onKey = (event: KeyboardEvent) => {
      // Dialog dismissal and editor controls consume their keys before they reach the window.
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      // A dialog owns its focused controls. Background screen shortcuts must not edit a review or
      // interrupt a run through that overlay; global and popup shortcuts keep their existing scope.
      if (
        scope !== "global" &&
        scope !== "popup" &&
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [role="alertdialog"]') !== null
      )
        return;
      const chord = chordOf(event);
      if (chord === null) return;
      const bare = !event.metaKey && !event.ctrlKey && !event.altKey;
      if (bare && isTextEntry(event.target)) return;

      // Read once per keystroke rather than per shortcut: `loadOverrides` parses a JSON blob.
      const overrides = loadOverrides();
      for (const shortcut of bound) {
        const keys = chordFor(shortcut, overrides);
        if (keys === null || !matches(keys, chord)) continue;
        const run = latest.current[shortcut.id] ?? shortcut.run;
        if (run === undefined) return;
        event.preventDefault();
        run();
        return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [scope]);
}
