/**
 * Extensions presents the operations the host performs — ui-rebuild UR5.5 (task 7.4).
 *
 * `lib/__tests__/plugins.test.ts` already proves the host installs, persists, enables, disables,
 * uninstalls and logs. Nothing proved the *section* reaches any of it, which is the only claim UR5.5
 * makes — and the audit that opened this phase (task 6.1) found a settings section whose controls
 * were held in `useState` and did nothing, so "a control is on screen" is not the assertion.
 *
 * So each test here goes through the rendered control and reads the **host** afterwards, and the
 * enablement one reads it again after a reset — a value that survives the module's in-memory list
 * being thrown away came off the store, which is the difference between a switch and a decoration.
 *
 * `localStorage` is the fake `plugins.test.ts` uses, for the same reason: the host persists on every
 * mutation, and a suite sharing the real one would inherit whatever another file installed.
 *
 * `toast` is mocked because sonner renders into a `<Toaster>` no test here mounts — the same
 * decision, and the same reason, as `features/editor/__tests__/overlay-editor.test.tsx`.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExtensionsSection } from "@/features/settings/sections/Extensions";
import { toast } from "@/components/ui/toast";
import {
  __resetPluginHostForTests,
  getPlugin,
  getPluginLogs,
  getPlugins,
  installPlugin,
  registerPluginCommand,
  reportPluginError,
  setPluginEnabled,
} from "@/lib/plugins";

vi.mock("@/components/ui/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

const realLocalStorage = globalThis.localStorage;

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

/** A version nobody would type by accident, so a badge that reads it can be told from one that does not. */
const PLUGIN = {
  id: "hello",
  name: "Hello",
  version: "2.4.1",
  description: "A sample plugin.",
  contributes: {
    commands: [{ id: "hello.say", title: "Hello: Say Hi" }],
    views: [{ id: "hello.view", name: "Hello", location: "sidebar" }],
    // A third point, from the four the host parses and nothing reads — so the activation chips are
    // asserted over more than the one contribution the host does implement.
    tasks: [{ id: "hello.task", label: "Say hi in a terminal", command: "hello.say" }],
  },
};

const CODE = "zoc.commands.register('hello.say', () => undefined);";

const card = () => document.querySelector<HTMLElement>(`[data-zoc-plugin="${PLUGIN.id}"]`);
const logRows = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-zoc-plugin-log] li")).map(
    (li) => li.textContent ?? "",
  );

beforeEach(() => {
  vi.stubGlobal("localStorage", fakeStorage());
  __resetPluginHostForTests();
  vi.mocked(toast.success).mockClear();
  installPlugin(PLUGIN, "folder", CODE);
});

afterEach(() => {
  cleanup();
  __resetPluginHostForTests();
});

afterAll(() => {
  vi.stubGlobal("localStorage", realLocalStorage);
});

describe("Feature: zoc-ui-rebuild, task 7.4: the four operations the host performs (UR5.5)", () => {
  it("shows the installed plugin with its version, a switch, uninstall, and the host's log", () => {
    render(<ExtensionsSection />);

    expect(card()).not.toBeNull();
    expect(document.querySelector("[data-zoc-plugin-version]")?.textContent).toBe("v2.4.1");
    expect(screen.getByRole("switch", { name: /Hello/u })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Uninstall Hello" })).toBeInTheDocument();
    // The log is the host's, not a local list: this line was written by `installPlugin`.
    expect(logRows().join("\n")).toContain("Installed v2.4.1");
  });

  it("follows the host when a version changes underneath it", () => {
    render(<ExtensionsSection />);

    // An update installed from anywhere else — the Marketplace, a reload of a folder plugin. The
    // badge tracks it only because the section subscribes; a version read once at mount, or one
    // written as a literal, both pass the test above and fail this one.
    act(() => {
      installPlugin({ ...PLUGIN, version: "3.0.0" }, "folder", CODE);
    });

    expect(document.querySelector("[data-zoc-plugin-version]")?.textContent).toBe("v3.0.0");
  });

  it("switches enablement in the host, and the host still knows after a reload", () => {
    render(<ExtensionsSection />);
    act(() => {
      fireEvent.click(screen.getByRole("switch", { name: /Hello/u }));
    });

    expect(getPlugin(PLUGIN.id)?.enabled).toBe(false);
    expect(screen.getByText("Disabled")).toBeInTheDocument();
    // The 6.1 defect in one line: a control held in `useState` shows "Disabled" too. Only a value
    // that survives the in-memory list being discarded was actually written down.
    cleanup();
    __resetPluginHostForTests();
    expect(getPlugin(PLUGIN.id)?.enabled).toBe(false);
  });

  it("keeps a disabled plugin legible instead of dimming the card", () => {
    // Asserted on the class, not on a computed style: `vitest.config.ts` sets `css: false`, so jsdom
    // holds no stylesheet and every computed value is `""` — the check would pass for ever. The card
    // was drawn at 60% opacity, which takes every string on it below the contrast its own tokens are
    // audited at (UR5.7), and the switch beside it already carries the state.
    act(() => {
      setPluginEnabled(PLUGIN.id, false);
    });
    render(<ExtensionsSection />);

    expect(card()?.className).not.toMatch(/opacity-/u);
  });

  it("uninstalls through the host, and offers the manifest back", () => {
    render(<ExtensionsSection />);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Uninstall Hello" }));
    });

    expect(getPlugins()).toHaveLength(0);
    expect(card()).toBeNull();

    // A pasted manifest exists nowhere else, so the click has to be recoverable.
    const [, options] = vi.mocked(toast.success).mock.calls.at(-1) ?? [];
    const action = options?.action as { label: string; onClick: () => void } | undefined;
    expect(action?.label).toBe("Undo");
    act(() => {
      action?.onClick();
    });

    expect(getPlugin(PLUGIN.id)?.manifest.version).toBe("2.4.1");
    expect(card()).not.toBeNull();
    // The code came back with it, or the plugin returns as metadata a worker can never activate.
    expect(getPlugin(PLUGIN.id)?.code).toBe(CODE);
  });

  it("brings a plugin back switched off if that is how it was removed", () => {
    act(() => {
      setPluginEnabled(PLUGIN.id, false);
    });
    render(<ExtensionsSection />);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Uninstall Hello" }));
    });

    const [, options] = vi.mocked(toast.success).mock.calls.at(-1) ?? [];
    act(() => {
      (options?.action as { onClick: () => void } | undefined)?.onClick();
    });

    // `installPlugin` defaults a fresh record to enabled, so an undo that only re-installs hands
    // back a plugin the user had switched off — running its contributions again.
    expect(getPlugin(PLUGIN.id)?.enabled).toBe(false);
  });

  it("puts the newest host line first, and clears the log on request", () => {
    render(<ExtensionsSection />);
    act(() => {
      setPluginEnabled(PLUGIN.id, false);
    });

    // The scroller shows about fourteen rows of up to two hundred entries, and the host appends. In
    // the other order the user reads the oldest fourteen lines and never the one they came for.
    const rows = logRows();
    expect(rows[0]).toContain("Disabled.");
    expect(rows.at(-1)).toContain("Installed v2.4.1");

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    });
    expect(getPluginLogs()).toHaveLength(0);
    expect(screen.getByText("No host activity yet.")).toBeInTheDocument();
  });
});

/**
 * Task 7.5 — per-contribution-point activation (UR5.6).
 *
 * The state has to come from the host's own admission rule, not from a second copy of it in the
 * view: `commandBlocker` is what `registerPluginCommand` refuses on, so a chip cannot claim a command
 * is live that the host would reject, and cannot invent a reason the host does not act on. These
 * tests drive the host through the transitions and read the chips.
 */
describe("Feature: zoc-ui-rebuild, task 7.5: what actually activated (UR5.6)", () => {
  const chip = (id: string) =>
    document.querySelector<HTMLElement>(`[data-zoc-contribution="${id}"]`);

  it("marks a declared command inactive until its worker registers a handler", () => {
    render(<ExtensionsSection />);

    // The case UR5.6 names outright: the manifest declares it, the host never registered it, and
    // until 7.5 the card listed it beside a "1 commands" badge as though it worked.
    expect(chip("hello.say")?.textContent).toContain("Inactive");
    expect(chip("hello.say")?.textContent).toContain("no worker handler registered it");

    act(() => {
      expect(registerPluginCommand(PLUGIN.id, "hello.say")).toBe(true);
    });
    expect(chip("hello.say")?.getAttribute("data-zoc-contribution-active")).toBe("true");
    expect(chip("hello.say")?.textContent).toContain("Active");
  });

  it("gives the host's own reason when the plugin is off, errored, or metadata-only", () => {
    render(<ExtensionsSection />);
    act(() => {
      registerPluginCommand(PLUGIN.id, "hello.say");
    });

    act(() => {
      setPluginEnabled(PLUGIN.id, false);
    });
    // Switching a plugin off drops its registrations, so "Active" here would be a chip describing a
    // command the palette no longer offers.
    expect(chip("hello.say")?.textContent).toContain("switched off");

    act(() => {
      setPluginEnabled(PLUGIN.id, true);
      reportPluginError(PLUGIN.id, "activation threw");
    });
    expect(chip("hello.say")?.textContent).toContain("failed to activate");
  });

  it("says metadata-only when the manifest arrived without worker code", () => {
    // The Install form's own path: `installPlugin(text, "folder")` with no code. Started from an
    // empty host and an empty store, because a re-install keeps the code the record already had.
    __resetPluginHostForTests();
    localStorage.clear();
    installPlugin(PLUGIN, "folder");
    render(<ExtensionsSection />);

    expect(chip("hello.say")?.textContent).toContain("metadata only");
  });

  it("says the other five contribution points are read by nothing", () => {
    render(<ExtensionsSection />);

    // Not a hedge: `activeContributedViews()` has no caller in the app, and tasks, themes, languages
    // and snippets have no consumer at all. The old card showed "1 views" next to "1 commands", which
    // said the opposite.
    expect(chip("hello.view")?.textContent).toContain("Inactive");
    expect(chip("hello.view")?.textContent).toContain("nothing in the app reads");
    expect(chip("hello.task")?.textContent).toContain("nothing in the app reads");

    // Every declared contribution gets a row — a manifest point silently omitted is the same defect
    // in a quieter form.
    expect(document.querySelectorAll("[data-zoc-contribution]")).toHaveLength(3);
  });

  it("logs the reason it rejected a registration, in the words the chip uses", () => {
    render(<ExtensionsSection />);
    act(() => {
      setPluginEnabled(PLUGIN.id, false);
      expect(registerPluginCommand(PLUGIN.id, "hello.say")).toBe(false);
    });

    // The log line and the chip come from one function, so the host log a user pastes into an issue
    // and the surface they are looking at cannot say different things.
    expect(logRows()[0]).toContain("switched off");
  });

  it("names the plugin the install button is about to install (UR6.8, task 8.5)", () => {
    render(<ExtensionsSection />);
    fireEvent.click(screen.getByRole("button", { name: /^install$/i }));
    const box = screen.getByRole("textbox");

    // A bare "Install" until the paste says what it is — the manifest is on screen, so there is
    // nothing yet to state, and the box is deliberately usable while the JSON is still invalid.
    fireEvent.change(box, { target: { value: '{"id":"x","name":' } });
    expect(screen.getAllByRole("button", { name: /^install$/i }).length).toBeGreaterThan(0);

    fireEvent.change(box, {
      target: { value: JSON.stringify({ ...PLUGIN, id: "sql-tools", name: "SQL Tools" }) },
    });
    expect(screen.getByRole("button", { name: "Install SQL Tools" })).toBeEnabled();
    // Not a count of contributions, which is the other magnitude UR6.8 would accept: 7.5 deleted
    // exactly that badge, because a declared command is live only once a worker registers a handler.
    expect(screen.queryByRole("button", { name: /command|view/i })).toBeNull();
  });
});
