/** Pure keyboard formatting and matching grammar shared by both command registries. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const p = `${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
  return p.includes("mac");
}

/** Pretty-print a normalized keybinding for display (⌘⇧P / Ctrl+Shift+P). */
export function formatKeybinding(kb: string | undefined, mac = isMacPlatform()): string {
  if (!kb) return "";
  const parts = kb.split("+");
  const out = parts.map((part) => {
    switch (part) {
      case "mod":
        return mac ? "⌘" : "Ctrl";
      case "ctrl":
        return mac ? "⌃" : "Ctrl";
      case "shift":
        return mac ? "⇧" : "Shift";
      case "alt":
        return mac ? "⌥" : "Alt";
      case ",":
        return ",";
      default:
        return part.length === 1 ? part.toUpperCase() : part;
    }
  });
  return mac ? out.join("") : out.join("+");
}

/** Normalize a KeyboardEvent into the same grammar the registry uses, or null
 *  when no modifier that we bind on is held. */
export function eventToKeybinding(e: KeyboardEvent): string | null {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return null;
  const key = e.key.toLowerCase();
  // Ignore bare modifier presses.
  if (key === "control" || key === "meta" || key === "shift" || key === "alt") return null;
  const parts = ["mod"];
  if (e.shiftKey) parts.push("shift");
  if (e.altKey) parts.push("alt");
  parts.push(key);
  return parts.join("+");
}
