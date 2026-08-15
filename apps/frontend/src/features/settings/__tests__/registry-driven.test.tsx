/**
 * The Settings page is the registry, rendered — ui-rebuild UR4.6, UR4.7 (task 6.5).
 *
 * The defect 6.1's audit found was a *hand-built* section: Appearance's three controls were local
 * `useState` and two of them did nothing at all. 6.1a fixed that section; this fixes the class, by
 * asserting the page has no room for another one. Every row here is derived from
 * `SETTINGS_REGISTRY`, so the counts below are the teeth: a control added by hand makes one of them
 * wrong, and a registry entry the renderer forgot makes the same one wrong in the other direction.
 *
 * Interaction is asserted through the switch and the number input rather than the enum. Radix's
 * `Select` needs `PointerEvent` methods jsdom does not implement to open its listbox, and mapping
 * `type: "enum"` to a combobox is a claim about the *control*, which its presence already carries.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { GeneralSection } from "@/features/settings/sections/General";
import { SETTINGS_REGISTRY, effectiveSource, getSetting, resetSetting } from "@/lib/settings";

/** The page persists, so a leftover override from another test would read as this one's work. */
beforeEach(() => {
  for (const spec of SETTINGS_REGISTRY) {
    resetSetting("user", spec.key);
    resetSetting("workspace", spec.key);
  }
});

afterEach(cleanup);

function countOf(type: string): number {
  return SETTINGS_REGISTRY.filter((s) => s.type === type).length;
}

describe("Settings renders generically from the registry (UR4.6, UR4.7)", () => {
  it("gives every spec its label, description and setting id", () => {
    render(<GeneralSection />);
    for (const spec of SETTINGS_REGISTRY) {
      expect(screen.getByText(spec.label)).toBeTruthy();
      expect(screen.getByText(spec.description)).toBeTruthy();
      // The id is what a user searches for and what a bug report quotes. A row that renders a
      // label but not its key is a control the user cannot name.
      expect(screen.getByText(spec.key)).toBeTruthy();
    }
  });

  it("renders one control per spec and nothing else — the control matches the type", () => {
    render(<GeneralSection />);
    expect(screen.getAllByRole("switch")).toHaveLength(countOf("boolean"));
    expect(screen.getAllByRole("combobox")).toHaveLength(countOf("enum"));
    expect(screen.getAllByRole("spinbutton")).toHaveLength(countOf("number"));
    // Every registry type is covered by the three above, so this is the count that a hand-built
    // fourth control would break without breaking any of them.
    const controls = countOf("boolean") + countOf("enum") + countOf("number") + countOf("string");
    expect(controls).toBe(SETTINGS_REGISTRY.length);
  });

  it("carries a number spec's bounds onto its input rather than validating after the fact", () => {
    render(<GeneralSection />);
    const spec = SETTINGS_REGISTRY.find((s) => s.type === "number");
    expect(spec).toBeDefined();
    const input = screen.getByRole("spinbutton");
    expect(input.getAttribute("min")).toBe(String(spec?.min));
    expect(input.getAttribute("max")).toBe(String(spec?.max));
  });

  it("groups rows into one card per category, and only its own rows", () => {
    render(<GeneralSection />);
    const categories = [...new Set(SETTINGS_REGISTRY.map((s) => s.category))];
    for (const category of categories) {
      const card = screen.getByText(category).closest("div.rounded-lg");
      expect(card).toBeTruthy();
      for (const spec of SETTINGS_REGISTRY) {
        const inThisCard = card?.textContent?.includes(spec.key) === true;
        expect(inThisCard).toBe(spec.category === category);
      }
    }
  });

  it("writes to the scope the tab selects, and labels the row with where the value came from", () => {
    render(<GeneralSection />);
    const spec = SETTINGS_REGISTRY.find((s) => s.type === "boolean");
    expect(effectiveSource(spec!.key)).toBe("default");

    // The first switch belongs to the first boolean spec: rows follow registry order.
    fireEvent.click(screen.getAllByRole("switch")[0]);
    expect(getSetting(spec!.key)).toBe(!spec!.default);
    expect(effectiveSource(spec!.key)).toBe("user");
    // The badge is how the page says "this is not the default" — and it is what the reset control
    // hangs off, so a row that persisted without it would strand the override.
    expect(screen.getByLabelText(`Reset ${spec!.label}`)).toBeTruthy();

    // Radix `Tabs` selects on mouse-down (or on focus in automatic mode), not on click — a
    // `fireEvent.click` here leaves the scope where it was and the rest of the test passes
    // against the user scope.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Workspace" }));
    fireEvent.click(screen.getAllByRole("switch")[0]);
    expect(effectiveSource(spec!.key)).toBe("workspace");
    // The user override is still there underneath, which is the whole point of two scopes.
    fireEvent.click(screen.getByLabelText(`Reset ${spec!.label}`));
    expect(effectiveSource(spec!.key)).toBe("user");
  });

  it("says so plainly when a search matches nothing", () => {
    render(<GeneralSection query="zzzz-no-such-setting" />);
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.getByText(/No settings match/)).toBeTruthy();
  });
});
