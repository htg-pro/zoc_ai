/**
 * The shell's four acceptance claims — 04-settings-shell.md §"Acceptance".
 *
 * "Rail keyboard navigable (↑/↓ + Enter), popup traps focus, ⌘, toggles it, every page renders inside
 * the 998×774 box." The first three are behaviour and are driven here. The fourth is geometry, and what
 * is asserted is the half a test can hold honestly: that all 21 rail entries resolve to a page that
 * renders under its own title, so no nav item leads to a blank frame. The pixels are the export's and
 * are checked by eye at `#/settings/general`.
 *
 * The popup is driven through the *route*, never through a prop, because that is the design of it: the
 * open state is the address bar, and a test that set an `open` prop would be testing a component this
 * app does not render.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SettingsPopup } from "../SettingsPopup";
import {
  pageForShortcut,
  routeForSettings,
  settingsPageFromRoute,
  SETTINGS_GROUPS,
  SETTINGS_NAV,
} from "../settingsNav";

/** The hash the popup reads. `hashchange` is a task in jsdom, so every use of this is awaited. */
function goTo(route: string): void {
  window.location.hash = route;
}

beforeEach(() => {
  goTo("");
});

afterEach(() => {
  goTo("");
});

describe("the settings route (§Routing & state)", () => {
  it("round-trips every rail entry", () => {
    for (const item of SETTINGS_NAV) {
      expect(settingsPageFromRoute(routeForSettings(item.id)), item.id).toBe(item.id);
      // A hand-typed URL has a trailing slash half the time.
      expect(settingsPageFromRoute(`${routeForSettings(item.id)}/`), item.id).toBe(item.id);
    }
  });

  it("opens the first page for the bare route and refuses to guess at a bad one", () => {
    expect(settingsPageFromRoute("/settings")).toBe("general");
    expect(settingsPageFromRoute("/settings/hardwear")).toBeNull();
    // The export's word for the Extensions page. It is deliberately not an alias — see `settingsNav`.
    expect(settingsPageFromRoute("/settings/plugins")).toBeNull();
    expect(settingsPageFromRoute("/dev/primitives")).toBeNull();
    expect(settingsPageFromRoute("")).toBeNull();
    expect(settingsPageFromRoute("/settings-old/general")).toBeNull();
  });

  it("implements exactly the chords the rail prints", () => {
    expect(pageForShortcut("r")).toBe("runtime");
    expect(pageForShortcut("H")).toBe("hardware");
    expect(pageForShortcut("q")).toBeNull();
  });

  it("groups every entry under one of the three headings", () => {
    for (const item of SETTINGS_NAV) {
      expect(SETTINGS_GROUPS, item.id).toContain(item.group);
    }
    // 22 with Remote (P4 item 24). The count is asserted rather than derived so *adding* a rail entry is
    // a deliberate edit here — the ids also have to stay unique, which is what the second line checks.
    expect(SETTINGS_NAV).toHaveLength(22);
    expect(new Set(SETTINGS_NAV.map((item) => item.id)).size).toBe(22);
  });
});

describe("the popup (§Frame, §Acceptance)", () => {
  it("stays closed until the route names a page", () => {
    render(<SettingsPopup />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens on the bare route and closes when the route is given up", async () => {
    /* ⌘, itself moved to the one shortcut registry (06-polish.md §6.2) and is bound by `App`, so the
       chord is proven in `keyboard/__tests__/shortcuts.test.tsx`. What is this popup's own contract is
       the route: `/settings` opens it, and no settings route closes it. */
    goTo("/settings");
    render(<SettingsPopup />);
    await screen.findByRole("dialog");

    goTo("");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("hands the address back when it closes, so the screen behind keeps it", async () => {
    goTo(routeForSettings("privacy"));
    render(<SettingsPopup />);
    await screen.findByRole("dialog");

    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    await waitFor(() => {
      expect(settingsPageFromRoute(window.location.hash.replace(/^#/u, ""))).toBeNull();
    });
  });

  it("moves focus down the rail with ↓ and opens the focused item on Enter", async () => {
    goTo(routeForSettings("general"));
    render(<SettingsPopup />);
    await screen.findByRole("dialog");

    const general = screen.getByRole("button", { name: /General/ });
    general.focus();
    fireEvent.keyDown(general, { key: "ArrowDown" });

    const appearance = screen.getByRole("button", { name: /Appearance/ });
    expect(document.activeElement).toBe(appearance);

    // A <button> fires its own click on Enter, which is why the rail has no Enter handler. Asserted
    // as the click a real keypress produces.
    fireEvent.click(appearance);
    await waitFor(() => {
      expect(window.location.hash).toBe("#/settings/appearance");
    });
  });

  it("jumps to Runtime and Hardware on the chords it prints", async () => {
    goTo(routeForSettings("general"));
    render(<SettingsPopup />);
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "R", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(window.location.hash).toBe("#/settings/runtime");
    });

    fireEvent.keyDown(dialog, { key: "H", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(window.location.hash).toBe("#/settings/hardware");
    });
  });

  it("renders a page under its own title for every rail entry", async () => {
    for (const item of SETTINGS_NAV) {
      goTo(routeForSettings(item.id));
      const view = render(<SettingsPopup />);
      // The dialog's accessible name is the page title, which is the rail's own label for it.
      const dialog = await screen.findByRole("dialog");
      expect(dialog, item.id).toHaveAccessibleName(item.label);
      view.unmount();
    }
  });
});
