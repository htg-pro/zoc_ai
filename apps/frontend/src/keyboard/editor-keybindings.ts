import { isMacPlatform } from "@/lib/keybinding-format";
import { chordFor, SHORTCUTS } from "./shortcuts";
import type { KeybindingOverrides } from "@/lib/keybinding-overrides";

/** Monaco consumes the same persisted chords shown by Keyboard settings and the command palette. */
export function editorKeybinding(
  id: string,
  overrides: KeybindingOverrides,
  monaco: {
    KeyMod: { CtrlCmd: number; WinCtrl: number; Shift: number; Alt: number };
    KeyCode: Record<string, unknown>;
  },
): number | null {
  const shortcut = SHORTCUTS.find((entry) => entry.id === id);
  const chord = shortcut ? chordFor(shortcut, overrides) : null;
  if (!chord) return null;
  let binding = 0;
  const parts = chord.split("+");
  for (const modifier of parts.slice(0, -1)) {
    if (modifier === "mod") binding |= monaco.KeyMod.CtrlCmd;
    else if (modifier === "ctrl")
      binding |= isMacPlatform() ? monaco.KeyMod.WinCtrl : monaco.KeyMod.CtrlCmd;
    else if (modifier === "meta")
      binding |= isMacPlatform() ? monaco.KeyMod.CtrlCmd : monaco.KeyMod.WinCtrl;
    else if (modifier === "shift") binding |= monaco.KeyMod.Shift;
    else if (modifier === "alt") binding |= monaco.KeyMod.Alt;
    else return null;
  }
  const key = parts.at(-1)!;
  const name = /^[a-z]$/.test(key)
    ? `Key${key.toUpperCase()}`
    : /^\d$/.test(key)
      ? `Digit${key}`
      : /^f(?:[1-9]|1\d|2[0-4])$/.test(key)
        ? key.toUpperCase()
        : (
            {
              enter: "Enter",
              escape: "Escape",
              tab: "Tab",
              backspace: "Backspace",
              delete: "Delete",
              space: "Space",
              arrowleft: "LeftArrow",
              arrowright: "RightArrow",
              arrowup: "UpArrow",
              arrowdown: "DownArrow",
              home: "Home",
              end: "End",
              pageup: "PageUp",
              pagedown: "PageDown",
              insert: "Insert",
              ",": "Comma",
              ".": "Period",
              "/": "Slash",
              "[": "BracketLeft",
              "]": "BracketRight",
              "-": "Minus",
              "=": "Equal",
              ";": "Semicolon",
              "'": "Quote",
              "\\": "Backslash",
              "`": "Backquote",
            } as Record<string, string>
          )[key];
  const code = name ? monaco.KeyCode[name] : undefined;
  return typeof code === "number" ? binding | code : null;
}
