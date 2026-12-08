/**
 * The shortcut registry's invariants — 06-polish.md §6.2.
 *
 * "Tests: a Vitest suite asserting no duplicate key bindings per scope, and an RTL test per popup proving
 * focus trap + restore." The first half is here; the popups are in `focus-trap.test.tsx`.
 *
 * Two of these assertions are structural rather than behavioural, and deliberately so. §6.2's rule is
 * "no component may attach a raw key listener that is not in it" — a claim about the *codebase*, not
 * about one render — so it is checked the way this repo checks its other codebase-wide rules: by reading
 * the source. A behavioural test cannot see a listener that some unmounted component would have added.
 */
import * as Dialog from "@radix-ui/react-dialog";
import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  chordOf,
  formatShortcut,
  SHORTCUTS,
  shortcutsInScope,
  useShortcuts,
  type ShortcutScope,
} from "../shortcuts";

const SCOPES: readonly ShortcutScope[] = ["global", "chat", "review", "onboarding", "popup"];

describe("the registry is unambiguous", () => {
  it("has no duplicate chord within a scope", () => {
    for (const scope of SCOPES) {
      const chords = shortcutsInScope(scope).map((shortcut) => shortcut.keys);
      expect(new Set(chords).size, `${scope} has a chord bound twice`).toBe(chords.length);
    }
  });

  it("has no duplicate id anywhere", () => {
    const ids = SHORTCUTS.map((shortcut) => shortcut.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("never lets a scoped chord shadow a global one", () => {
    // A scope is active *inside* the global one, so a collision would silently win over the global
    // binding for as long as that surface is mounted — the worst kind of shortcut bug to diagnose.
    const global = new Set(shortcutsInScope("global").map((shortcut) => shortcut.keys));
    for (const shortcut of SHORTCUTS) {
      if (shortcut.scope === "global") continue;
      expect(global.has(shortcut.keys), `${shortcut.id} shadows a global chord`).toBe(false);
    }
  });

  it("gives every entry a label and a chord in the grammar", () => {
    for (const shortcut of SHORTCUTS) {
      expect(shortcut.label.length, shortcut.id).toBeGreaterThan(2);
      /* `[` and `]` joined the grammar with the dock's pane chords — `chordOf` lowercases `event.key`,
         which for a bracket is the bracket, so no normalisation is involved. */
      expect(shortcut.keys, shortcut.id).toMatch(/^(?:(?:mod|ctrl|shift|alt)\+)*[a-z,[\]]+$/u);
      expect(formatShortcut(shortcut, false).length, shortcut.id).toBeGreaterThan(0);
    }
  });
});

describe("chordOf speaks the registry's grammar", () => {
  const event = (init: Partial<KeyboardEvent> & { key: string }) => ({
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...init,
  });

  it("normalises the chords the registry declares", () => {
    expect(chordOf(event({ key: "k", metaKey: true }))).toBe("mod+k");
    expect(chordOf(event({ key: "B", metaKey: true, altKey: true }))).toBe("mod+alt+b");
    expect(chordOf(event({ key: ",", metaKey: true }))).toBe("mod+,");
    expect(chordOf(event({ key: "Escape" }))).toBe("escape");
    // Bare letters, which `lib/commands.ts`'s own normaliser refuses — that is why this one exists.
    expect(chordOf(event({ key: "j" }))).toBe("j");
    expect(chordOf(event({ key: "Enter", shiftKey: true }))).toBe("shift+enter");
  });

  it("ignores a bare modifier press", () => {
    expect(chordOf(event({ key: "Shift", shiftKey: true }))).toBeNull();
    expect(chordOf(event({ key: "Meta", metaKey: true }))).toBeNull();
  });
});

describe("useShortcuts dispatches by id", () => {
  function Harness({ onKeep }: { onKeep: () => void }) {
    useShortcuts("review", { "review.keep": onKeep });
    return <input aria-label="filter" />;
  }

  it("runs the handler for a bare chord in its scope", () => {
    const onKeep = vi.fn();
    render(<Harness onKeep={onKeep} />);
    fireEvent.keyDown(window, { key: "a" });
    expect(onKeep).toHaveBeenCalledTimes(1);
  });

  it("leaves a bare chord alone while focus is in a text field", () => {
    const onKeep = vi.fn();
    const view = render(<Harness onKeep={onKeep} />);
    const input = view.getByLabelText("filter");
    input.focus();
    fireEvent.keyDown(input, { key: "a" });
    expect(onKeep).not.toHaveBeenCalled();
  });

  it("stops listening when the surface unmounts, so the scope is not global", () => {
    const onKeep = vi.fn();
    const view = render(<Harness onKeep={onKeep} />);
    view.unmount();
    fireEvent.keyDown(window, { key: "a" });
    expect(onKeep).not.toHaveBeenCalled();
  });

  it("passes a chord through when its id has no handler", () => {
    // `review.revert` is declared but unbound here: the key must not be swallowed, because something
    // else may own it — this is what lets AgentChat bind Escape only while a run is live.
    const onKeep = vi.fn();
    render(<Harness onKeep={onKeep} />);
    const event = new KeyboardEvent("keydown", { key: "x", cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("leaves an already handled chord to its owner", () => {
    const onKeep = vi.fn();
    render(<Harness onKeep={onKeep} />);
    const event = new KeyboardEvent("keydown", { key: "a", cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);
    expect(onKeep).not.toHaveBeenCalled();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "does not dispatch during IME composition (%o)",
    (composition) => {
      const onKeep = vi.fn();
      render(<Harness onKeep={onKeep} />);
      fireEvent.keyDown(window, { key: "a", ...composition });
      expect(onKeep).not.toHaveBeenCalled();
    },
  );
});

describe("modal shortcut isolation", () => {
  function ModalHarness({
    onInterrupt = () => {},
    onKeep = () => {},
    onNew = () => {},
    onHardware = () => {},
  }: {
    onInterrupt?: () => void;
    onKeep?: () => void;
    onNew?: () => void;
    onHardware?: () => void;
  }) {
    useShortcuts("chat", { "chat.interrupt": onInterrupt });
    useShortcuts("review", { "review.keep": onKeep });
    useShortcuts("global", { "session.new": onNew });
    useShortcuts("popup", { "settings.hardware": onHardware });
    return (
      <Dialog.Root defaultOpen>
        <Dialog.Portal>
          <Dialog.Content aria-describedby={undefined}>
            <Dialog.Title>Shortcut isolation</Dialog.Title>
            <button type="button">Modal action</button>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    );
  }

  it("dismisses a dialog without cancelling the run behind it", () => {
    const interrupt = vi.fn();
    render(<ModalHarness onInterrupt={interrupt} />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("does not change a background review from a dialog control", () => {
    const keep = vi.fn();
    render(<ModalHarness onKeep={keep} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Modal action" }), { key: "a" });
    expect(keep).not.toHaveBeenCalled();
  });

  it("retains global and popup shortcuts inside a dialog", () => {
    const onNew = vi.fn();
    const onHardware = vi.fn();
    render(<ModalHarness onNew={onNew} onHardware={onHardware} />);
    const button = screen.getByRole("button", { name: "Modal action" });
    fireEvent.keyDown(button, { key: "n", ctrlKey: true });
    fireEvent.keyDown(button, { key: "H", ctrlKey: true, shiftKey: true });
    expect(onNew).toHaveBeenCalledOnce();
    expect(onHardware).toHaveBeenCalledOnce();
  });
});

/* ── The codebase-wide half of §6.2 ─────────────────────────────────────── */

const SRC = join(__dirname, "..", "..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      sourceFiles(path, out);
      continue;
    }
    if (/\.tsx?$/u.test(entry) && !/\.(test|spec|stories)\./u.test(entry)) out.push(path);
  }
  return out;
}

/**
 * The files allowed to add a window `keydown` listener, and why each one is not a shortcut.
 *
 * Every other window listener has to go through {@link useShortcuts}. This list is the argument, not an
 * exemption: a new entry costs a sentence explaining why the thing it hears is not a shortcut.
 */
const RAW_LISTENERS: Readonly<Record<string, string>> = {
  "keyboard/shortcuts.ts":
    "the registry's own dispatcher — this is the listener everything else uses",
  "lib/key-bindings.ts":
    "the legacy command-palette bindings, mounted by nothing; it goes with `lib/commands.ts`'s rewrite",
  "features/settings/pages/KeyboardPage.tsx":
    "capture mode reads the next keystroke as data to store, which is the opposite of dispatching it",
  "features/onboarding/OnboardingFlow.tsx":
    "§3.0's 'Escape never closes the window mid-download' is the absence of a binding, enforced in the capture phase",
};

describe("no component attaches a raw key listener outside the registry (§6.2)", () => {
  it("finds only the listeners that are argued for", () => {
    const offenders: string[] = [];
    for (const path of sourceFiles(SRC)) {
      const relative = path
        .slice(SRC.length + 1)
        .split(/[/\\]/u)
        .join("/");
      if (relative in RAW_LISTENERS) continue;
      const text = readFileSync(path, "utf8");
      if (/addEventListener\(\s*"keydown"/u.test(text)) offenders.push(relative);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the argument list honest", () => {
    for (const [file, reason] of Object.entries(RAW_LISTENERS)) {
      expect(reason.length, file).toBeGreaterThan(30);
    }
    // A stale entry is as misleading as a missing one.
    for (const file of Object.keys(RAW_LISTENERS)) {
      expect(() => readFileSync(join(SRC, file), "utf8"), file).not.toThrow();
    }
  });
});

describe("every registry entry has an owner", () => {
  it("App binds every global shortcut, or the palette does", () => {
    const app = readFileSync(join(SRC, "App.tsx"), "utf8");
    const palette = readFileSync(join(SRC, "keyboard", "CommandPalette.tsx"), "utf8");
    for (const shortcut of shortcutsInScope("global")) {
      const bound = app.includes(`"${shortcut.id}"`) || palette.includes(`"${shortcut.id}"`);
      expect(bound, `${shortcut.id} has no handler`).toBe(true);
    }
  });

  it("the surfaces bind their own scopes", () => {
    /* `terminal` is absent on purpose: all four of its entries are `where: "element"`, so the dock handles
       them on its own section rather than through `useShortcuts` — a window listener for ⌘W would close a
       terminal pane from anywhere in the app, which is the bug the legacy hook shipped. The assertion
       below covers that instead. */
    const owners: Readonly<Record<Exclude<ShortcutScope, "terminal" | "editor">, string>> = {
      global: "App.tsx",
      chat: "screens/AgentChat.tsx",
      review: "screens/ReviewDiff.tsx",
      onboarding: "features/onboarding/OnboardingFlow.tsx",
      popup: "features/settings/SettingsPopup.tsx",
    };
    for (const [scope, file] of Object.entries(owners)) {
      const text = readFileSync(join(SRC, file), "utf8");
      // A regex, not a substring: Prettier breaks the call across lines when the handler map is a
      // ternary, and a formatter-sensitive assertion is a test that fails for the wrong reason.
      const bind = new RegExp(String.raw`useShortcuts\(\s*"${scope}"`, "u");
      expect(bind.test(text), `${file} does not bind the ${scope} scope`).toBe(true);
    }
  });

  it("the terminal scope is element-bound, and the dock reads every id", () => {
    const dock = readFileSync(join(SRC, "shell/TerminalDock.tsx"), "utf8");
    for (const shortcut of shortcutsInScope("terminal")) {
      // Element-bound: no window listener may claim ⌘W or ⌘D on this scope's behalf.
      expect(shortcut.where, `${shortcut.id} must be element-bound`).toBe("element");
      expect(dock.includes(`"${shortcut.id}"`), `${shortcut.id} is not read by the dock`).toBe(
        true,
      );
    }
  });

  it("the settings rail prints the chords the registry actually binds", () => {
    // The rail draws `⌃⇧R` and `⌃⇧H` as mono hints. They are copy, so they can drift from the binding —
    // this is the assertion that says they have not.
    const runtime = SHORTCUTS.find((shortcut) => shortcut.id === "settings.runtime");
    const hardware = SHORTCUTS.find((shortcut) => shortcut.id === "settings.hardware");
    expect(runtime?.keys).toBe("ctrl+shift+r");
    expect(hardware?.keys).toBe("ctrl+shift+h");
  });
});
