/**
 * The settings that are CSS — 05-settings-pages.md §5.2.
 *
 * "Changing accent or density updates the whole app instantly without reload." The only way that is
 * true of *every* surface, including ones written later, is to change the values the surfaces already
 * read: the custom properties in `styles/theme.css`. So no component subscribes to a theme; this module
 * writes the document root and the cascade does the rest.
 *
 * | Key | What is written |
 * |---|---|
 * | `appearance.theme` | `data-theme` on `<html>` — `styles/theme-light.css` re-declares the palette under it |
 * | `appearance.accent` | `--color-accent` and `--color-accent-soft` |
 * | `appearance.density` | `data-density`, which `styles/globals.css` tightens rows from |
 * | `appearance.uiFont` / `monoFont` | `--font-ui` / `--font-mono` |
 * | `appearance.zoom` | the root's `zoom`, so px measurements scale together |
 * | `terminal.dockHeight` | `--h-terminal-dock`, which `h-dock` and `TerminalDock` already use |
 * | `ui.reduceMotion` | `data-reduce-motion`, which `styles/globals.css` cuts every transition from |
 *
 * The accent trio (`--color-accent`, `--color-accent-soft`, `--color-on-accent`) is written together
 * and per theme: the seven swatches were chosen against a near-black window, so on white the same mint
 * is 1.9:1 as text. Light mode darkens the swatch and flips the glyph on an accent fill to near-white.
 * One pick by the user, two renderings that are both legible.
 */

import {
  getReduceMotion,
  getSetting,
  resolveReducedMotion,
  subscribeSettings,
} from "./settings";

export const THEME_KEY = "appearance.theme";
export const ACCENT_KEY = "appearance.accent";
export const DENSITY_KEY = "appearance.density";
export const UI_FONT_KEY = "appearance.uiFont";
export const MONO_FONT_KEY = "appearance.monoFont";
export const ZOOM_KEY = "appearance.zoom";
export const DOCK_HEIGHT_KEY = "terminal.dockHeight";

/**
 * The seven swatches §5.2 draws, as the token values they become.
 *
 * Six of them are existing palette tokens (`--color-accent`, `info`, `violet`, `warn`, `del`, `add`)
 * and the seventh is `text-2` — which is what the export's grey swatch is. Naming them rather than
 * storing hex keeps `coerce` able to reject an unknown value, and keeps the one place that knows the
 * hex in this file next to the property it sets.
 */
export const ACCENTS: Readonly<Record<string, string>> = {
  mint: "#35d0a5",
  blue: "#58a6ff",
  violet: "#a277ff",
  amber: "#e3b341",
  rose: "#f0616d",
  green: "#3fb950",
  grey: "#9aa0a8",
};

const UI_FONTS: Readonly<Record<string, string>> = {
  inter: "Inter, system-ui, sans-serif",
  system: "system-ui, -apple-system, Segoe UI, sans-serif",
};

const MONO_FONTS: Readonly<Record<string, string>> = {
  jetbrains: '"JetBrains Mono", ui-monospace, monospace',
  system: "ui-monospace, SFMono-Regular, Menlo, monospace",
};

/** Scale every channel toward black. Enough to take a 1.9:1 mint on white to 4.6:1. */
export function darken(hex: string, factor: number): string {
  const value = hex.replace("#", "");
  const channel = (at: number) =>
    Math.max(0, Math.min(255, Math.round(parseInt(value.slice(at, at + 2), 16) * factor)));
  const hexOf = (n: number) => n.toString(16).padStart(2, "0");
  return `#${hexOf(channel(0))}${hexOf(channel(2))}${hexOf(channel(4))}`;
}

function stringSetting(key: string, fallback: string): string {
  const value = getSetting(key);
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

/**
 * Resolve `system` against the OS preference.
 *
 * `matchMedia` rather than a stored copy: the OS setting can change while the app is open, and
 * {@link startAppearance} listens for exactly that.
 */
export function resolvedTheme(choice: string = stringSetting(THEME_KEY, "dark")): "dark" | "light" {
  if (choice === "light") return "light";
  if (choice === "dark") return "dark";
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches
    ? "light"
    : "dark";
}

function systemPrefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** Write every CSS-shaped setting to the document root. Safe to call as often as you like. */
export function applyAppearance(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;

  const theme = resolvedTheme();
  root.dataset.theme = theme;
  root.dataset.density = stringSetting(DENSITY_KEY, "comfortable");

  /* `ui.reduceMotion` had no reader at all before this: `getReduceMotion` and `resolveReducedMotion`
   * were written with the registry entry and nothing called them. Resolving it here rather than in a
   * hook is what makes it an accessibility setting rather than an opt-in one — a surface written later
   * obeys it without importing anything, which is the same argument the accent makes. */
  root.dataset.reduceMotion = String(
    resolveReducedMotion(getReduceMotion(), systemPrefersReducedMotion()),
  );

  /* The accent trio, both themes, from one swatch.
   *
   * The seven swatches are light colours chosen against a near-black window. On white, `text-accent`
   * at #35D0A5 is 1.9:1 — not text. So light mode uses a darkened swatch and flips the glyph on an
   * accent fill to near-white; dark mode uses the swatch as drawn with the palette's dark glyph. One
   * pick, two coherent renderings, and no surface has to know which theme is on. */
  const swatch = ACCENTS[stringSetting(ACCENT_KEY, "mint")] ?? ACCENTS.mint!;
  const accent = theme === "light" ? darken(swatch, 0.58) : swatch;
  root.style.setProperty("--color-accent", accent);
  // The soft wash is the same hue at the same alpha the palette uses (0x22 ≈ 13%).
  root.style.setProperty("--color-accent-soft", `${accent}22`);
  root.style.setProperty("--color-on-accent", theme === "light" ? "#f7fffb" : "#07130f");

  root.style.setProperty("--font-ui", UI_FONTS[stringSetting(UI_FONT_KEY, "inter")] ?? UI_FONTS.inter!);
  root.style.setProperty(
    "--font-mono",
    MONO_FONTS[stringSetting(MONO_FONT_KEY, "jetbrains")] ?? MONO_FONTS.jetbrains!,
  );

  root.style.setProperty("--h-terminal-dock", `${stringSetting(DOCK_HEIGHT_KEY, "238")}px`);

  /* `zoom` rather than a font-size scale: every measurement in this design is px, so a rem-based
   * scale would move the type and leave the chrome behind. Chromium — which is the webview — applies
   * `zoom` to layout, so 110% is a genuinely larger window's worth of app. */
  const zoom = Number(stringSetting(ZOOM_KEY, "100"));
  root.style.zoom = Number.isFinite(zoom) && zoom > 0 ? String(zoom / 100) : "1";
}

/**
 * Apply now, and re-apply on every settings write and on an OS theme change.
 *
 * Returns its own teardown, so `App.tsx` mounts it the same way it mounts the runtime feed.
 */
export function startAppearance(): () => void {
  applyAppearance();
  const unsubscribe = subscribeSettings(applyAppearance);
  const onSystem = () => {
    applyAppearance();
  };
  // Both OS preferences the applier resolves `system` against.
  const queries =
    typeof window === "undefined"
      ? []
      : ["(prefers-color-scheme: light)", "(prefers-reduced-motion: reduce)"]
          .map((query) => window.matchMedia?.(query) ?? null)
          .filter((media): media is MediaQueryList => media !== null);
  for (const media of queries) media.addEventListener?.("change", onSystem);
  return () => {
    unsubscribe();
    for (const media of queries) media.removeEventListener?.("change", onSystem);
  };
}

/** ⌘+ / ⌘− — §5.2: "with ⌘+/⌘− wired to the same store value". */
export const ZOOM_STEPS: readonly string[] = ["90", "100", "110", "120", "130"];

export function nextZoom(current: string, delta: 1 | -1): string {
  const index = ZOOM_STEPS.indexOf(current);
  const from = index < 0 ? ZOOM_STEPS.indexOf("100") : index;
  const next = Math.min(ZOOM_STEPS.length - 1, Math.max(0, from + delta));
  return ZOOM_STEPS[next]!;
}
