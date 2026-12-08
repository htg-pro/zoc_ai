import { describe, expect, it } from "vitest";
import { editorKeybinding } from "../editor-keybindings";
const monaco = {
  KeyMod: { CtrlCmd: 2048, WinCtrl: 256, Shift: 1024, Alt: 512 },
  KeyCode: { KeyS: 49, KeyX: 54, KeyP: 46, KeyZ: 56, KeyF: 36, KeyG: 37, KeyO: 45 },
};
describe("Monaco chords use the product registry", () => {
  it("keeps the default save chord and applies an override", () => {
    expect(editorKeybinding("editor.save", {}, monaco)).toBe(2048 | 49);
    expect(editorKeybinding("editor.save", { "editor.save": "mod+shift+x" }, monaco)).toBe(
      2048 | 1024 | 54,
    );
  });
  it("supports disabling a shortcut and safely rejects unmapped keys", () => {
    expect(editorKeybinding("editor.save", { "editor.save": null }, monaco)).toBeNull();
    expect(editorKeybinding("editor.save", { "editor.save": "mod+f99" }, monaco)).toBeNull();
    expect(editorKeybinding("not-an-editor-command", {}, monaco)).toBeNull();
  });
});
