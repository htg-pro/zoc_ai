/**
 * The Appearance keys change the document, not a component — 05-settings-pages.md §5.2.
 *
 * §5.2's acceptance is "changing accent or density updates the whole app instantly without reload", and
 * `lib/appearance.ts` delivers that by writing the custom properties every surface already reads. So
 * this is the consumer test task 6.6 asks for on all six Appearance keys plus the dock height: each one
 * is set, then the root element is measured.
 *
 * The key literals appear here on purpose. `registry-has-readers.test.ts` matches a named test against
 * the key it claims to prove, and the constants live in `lib/appearance.ts` rather than `lib/settings.ts`
 * — so the literal is asserted against the constant, which also catches a rename that would silently
 * detach the applier from the registry entry.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ACCENT_KEY,
  ACCENTS,
  applyAppearance,
  darken,
  DENSITY_KEY,
  DOCK_HEIGHT_KEY,
  MONO_FONT_KEY,
  nextZoom,
  resolvedTheme,
  THEME_KEY,
  UI_FONT_KEY,
  ZOOM_KEY,
} from "@/lib/appearance";
import {
  getTerminalScrollback,
  REDUCE_MOTION_KEY,
  resetSetting,
  setSetting,
  TERMINAL_SCROLLBACK_KEY,
  WORD_WRAP_KEY,
} from "@/lib/settings";

const KEYS = [
  REDUCE_MOTION_KEY,
  THEME_KEY,
  ACCENT_KEY,
  DENSITY_KEY,
  UI_FONT_KEY,
  MONO_FONT_KEY,
  ZOOM_KEY,
  DOCK_HEIGHT_KEY,
  TERMINAL_SCROLLBACK_KEY,
  WORD_WRAP_KEY,
];

function clear(): void {
  for (const key of KEYS) resetSetting("user", key);
  const root = document.documentElement;
  root.removeAttribute("style");
  delete root.dataset.theme;
  delete root.dataset.density;
  delete root.dataset.reduceMotion;
}

beforeEach(clear);
afterEach(clear);

describe("the registry keys this module owns", () => {
  it("are the keys the registry declares", () => {
    expect(THEME_KEY).toBe("appearance.theme");
    expect(ACCENT_KEY).toBe("appearance.accent");
    expect(DENSITY_KEY).toBe("appearance.density");
    expect(UI_FONT_KEY).toBe("appearance.uiFont");
    expect(MONO_FONT_KEY).toBe("appearance.monoFont");
    expect(ZOOM_KEY).toBe("appearance.zoom");
    expect(DOCK_HEIGHT_KEY).toBe("terminal.dockHeight");
    expect(TERMINAL_SCROLLBACK_KEY).toBe("terminal.scrollback");
    expect(WORD_WRAP_KEY).toBe("editor.wordWrap");
    expect(REDUCE_MOTION_KEY).toBe("ui.reduceMotion");
  });
});

describe("applyAppearance writes what each key promises (§5.2)", () => {
  it("puts the theme and the density on the root, where the CSS reads them", () => {
    setSetting("user", THEME_KEY, "light");
    setSetting("user", DENSITY_KEY, "compact");
    applyAppearance();

    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.density).toBe("compact");
  });

  it("recolours the accent trio, and darkens the swatch for light mode", () => {
    setSetting("user", ACCENT_KEY, "violet");
    applyAppearance();

    const root = document.documentElement;
    expect(root.style.getPropertyValue("--color-accent")).toBe(ACCENTS.violet);
    expect(root.style.getPropertyValue("--color-accent-soft")).toBe(`${ACCENTS.violet!}22`);
    // Dark theme keeps the palette's dark glyph on an accent fill.
    expect(root.style.getPropertyValue("--color-on-accent")).toBe("#07130f");

    setSetting("user", THEME_KEY, "light");
    applyAppearance();
    // The same pick, darkened — #A277FF on white is not text.
    expect(root.style.getPropertyValue("--color-accent")).toBe(darken(ACCENTS.violet!, 0.58));
    expect(root.style.getPropertyValue("--color-on-accent")).toBe("#f7fffb");
  });

  it("swaps both font stacks", () => {
    setSetting("user", UI_FONT_KEY, "system");
    setSetting("user", MONO_FONT_KEY, "system");
    applyAppearance();

    const root = document.documentElement;
    expect(root.style.getPropertyValue("--font-ui")).toContain("system-ui");
    expect(root.style.getPropertyValue("--font-ui")).not.toContain("Inter");
    expect(root.style.getPropertyValue("--font-mono")).toContain("ui-monospace");
    expect(root.style.getPropertyValue("--font-mono")).not.toContain("JetBrains");
  });

  it("scales the window from the zoom step", () => {
    setSetting("user", ZOOM_KEY, "120");
    applyAppearance();
    expect(document.documentElement.style.zoom).toBe("1.2");
  });

  it("resizes the terminal dock through the token TerminalDock already uses", () => {
    setSetting("user", DOCK_HEIGHT_KEY, "320");
    applyAppearance();
    expect(document.documentElement.style.getPropertyValue("--h-terminal-dock")).toBe("320px");
  });

  it("falls back to the registry defaults when nothing is stored", () => {
    applyAppearance();
    const root = document.documentElement;
    expect(root.dataset.theme).toBe("dark");
    expect(root.dataset.density).toBe("comfortable");
    expect(root.style.getPropertyValue("--color-accent")).toBe(ACCENTS.mint);
    expect(root.style.getPropertyValue("--h-terminal-dock")).toBe("238px");
    expect(root.style.zoom).toBe("1");
  });
});

describe("reduce motion, which had no reader before this module (§5.2, 06-polish §6.4)", () => {
  it("resolves the three-way preference onto the root", () => {
    // The matchMedia shim answers `matches: false`, so `system` is "do not reduce" here.
    applyAppearance();
    expect(document.documentElement.dataset.reduceMotion).toBe("false");

    setSetting("user", REDUCE_MOTION_KEY, "always");
    applyAppearance();
    expect(document.documentElement.dataset.reduceMotion).toBe("true");

    // "never" outranks a system preference, which is why the setting is not a boolean.
    setSetting("user", REDUCE_MOTION_KEY, "never");
    applyAppearance();
    expect(document.documentElement.dataset.reduceMotion).toBe("false");
  });
});

describe("the two values read outside this module", () => {
  it("hands the terminal its scrollback, and a sane floor for a broken one", () => {
    expect(getTerminalScrollback()).toBe(10_000);
    setSetting("user", TERMINAL_SCROLLBACK_KEY, "50000");
    expect(getTerminalScrollback()).toBe(50_000);
  });

  it("refuses a scrollback the registry never offered", () => {
    // `coerce` rejects an unlisted enum value, which is why the pick-lists are enums of digit strings.
    setSetting("user", TERMINAL_SCROLLBACK_KEY, "7");
    expect(getTerminalScrollback()).toBe(10_000);
  });
});

describe("theme resolution and the zoom chords", () => {
  it("resolves an explicit choice without asking the OS", () => {
    expect(resolvedTheme("light")).toBe("light");
    expect(resolvedTheme("dark")).toBe("dark");
  });

  it("falls back to dark when the OS reports no light preference", () => {
    // `__tests__/setup.ts`'s matchMedia shim answers `matches: false` for every query.
    expect(resolvedTheme("system")).toBe("dark");
  });

  it("steps zoom without leaving the list", () => {
    expect(nextZoom("100", 1)).toBe("110");
    expect(nextZoom("100", -1)).toBe("90");
    expect(nextZoom("90", -1)).toBe("90");
    expect(nextZoom("130", 1)).toBe("130");
    // An unknown stored value steps from 100 rather than off the end.
    expect(nextZoom("77", 1)).toBe("110");
  });
});
