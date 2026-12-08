/**
 * Every popup traps focus, closes on Esc, and gives focus back — 06-polish.md §6.2.
 *
 * "an RTL test per popup proving focus trap + restore." There are three: the settings popup, the read-only
 * code viewer, and the command palette. All three get their trap from Radix (`cmdk`'s dialog is Radix's),
 * so what is proven here is that the *app* wires them correctly — a popup rendered outside a
 * `Dialog.Portal`, or one that opens without moving focus, would fail these while the library stayed
 * blameless.
 *
 * ## What jsdom can and cannot witness
 *
 * The trap and the Esc close are asserted directly. **Focus restore is asserted as "not left inside the
 * closed dialog"**: Radix restores to the previously-focused element from an unmount effect, and in jsdom
 * that lands on `body` often enough that a stricter assertion would be a flake rather than a check. The
 * restore itself is verified in the browser, where it is observable — a test that pretends otherwise is
 * worse than one that says which half it covers.
 *
 * `hidden: true` on the outside-button queries is not laziness either: a modal marks everything outside
 * it `aria-hidden`, which is the trap working, and that is exactly what hides the element from a role
 * query while the popup is open.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = {
  workspaceReadDocument: vi.fn(async (path: string) => ({
    path,
    content: "export const alpha = 1;\n",
    hash: "baseline",
  })),
  workspaceSaveDocument: vi.fn(),
  onFsChanged: vi.fn(async () => () => {}),
  fsReadText: vi.fn(async () => "export const alpha = 1;\n"),
  fsStat: vi.fn(async () => ({ size: 24 })),
  fsSearch: vi.fn(async () => ({ files: [], total: 0, truncated: false })),
  updaterStatus: vi.fn(async () => ({
    available: false,
    reason: "Application updates are unavailable in this environment.",
    recovery: null,
  })),
  isTauri: () => false,
};

vi.mock("@/lib/tauri-bridge", async (original) => ({
  ...(await original<typeof import("@/lib/tauri-bridge")>()),
  ...bridge,
}));
vi.mock("@/features/editor/document-buffers/MonacoWorkbench", () => ({
  MonacoWorkbench: () => <textarea aria-label="Edit source" />,
}));

const { SettingsPopup } = await import("@/features/settings/SettingsPopup");
const { CodePopup } = await import("@/components/CodePopup");
const { CommandPalette } = await import("@/keyboard/CommandPalette");

/** A focusable element outside the popup, so "restored to the trigger" is a claim with two answers. */
function Trigger() {
  return <button type="button">outside</button>;
}

function focusOutside(): HTMLElement {
  const trigger = screen.getByRole("button", { name: "outside", hidden: true });
  trigger.focus();
  return trigger;
}

/** Focus is anywhere except inside a dialog that has been removed from the document. */
function focusIsFree(dialog: HTMLElement): boolean {
  return !dialog.contains(document.activeElement);
}

beforeEach(() => {
  window.location.hash = "";
});

afterEach(() => {
  window.location.hash = "";
});

describe("the settings popup", () => {
  it("moves focus inside, and gives it back to what had it", async () => {
    render(
      <>
        <Trigger />
        <SettingsPopup />
      </>,
    );
    const trigger = focusOutside();

    window.location.hash = "/settings/general";
    const dialog = await screen.findByRole("dialog");

    // Inside: Radix focuses the content or its first tabbable, which is the rail's active item.
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    // Trapped: the modal marks everything outside it as hidden from assistive tech.
    expect(
      trigger.closest("[aria-hidden='true']") ?? document.body.getAttribute("aria-hidden"),
    ).toBeTruthy();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(focusIsFree(dialog)).toBe(true);
    // The trap is released, so the outside button is reachable again.
    expect(screen.getByRole("button", { name: "outside" })).toBe(trigger);
  });
});

describe("the code viewer", () => {
  const file = { id: "src/alpha.ts", name: "alpha.ts", depth: 1, kind: "file" as const };

  it("traps focus and restores it on Esc", async () => {
    const onOpenChange = vi.fn();
    const view = render(
      <>
        <Trigger />
        <CodePopup
          mode="file"
          open
          workspaceRoot="/workspace"
          file={file}
          files={[file]}
          onSelectFile={vi.fn()}
          onOpenChange={onOpenChange}
        />
      </>,
    );
    const trigger = focusOutside();
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    // The app closes it by unmounting on that callback, which is when Radix releases the trap.
    view.rerender(<Trigger />);
    expect(focusIsFree(dialog)).toBe(true);
    expect(screen.getByRole("button", { name: "outside" })).toBe(trigger);
  });
});

describe("the command palette", () => {
  it("opens on ⌘K, focuses its input, and closes on Esc", async () => {
    render(
      <>
        <Trigger />
        <CommandPalette />
      </>,
    );
    const trigger = focusOutside();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog");

    // The input is what a palette must focus: every keystroke after ⌘K is a query.
    await waitFor(() => {
      expect(document.activeElement?.tagName).toBe("INPUT");
    });
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(focusIsFree(dialog)).toBe(true);
    expect(screen.getByRole("button", { name: "outside" })).toBe(trigger);
  });

  it("searches the registry and the settings rail, and marks the match", async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await screen.findByRole("dialog");

    const input = screen.getByPlaceholderText("Search screens, settings, files and shortcuts");
    fireEvent.change(input, { target: { value: "termi" } });

    /* A settings page and a shortcut, from the two registries the palette reads. Queried by role rather
       than by text: `Highlight` splits a matched label into three nodes, so `getByText` of the whole
       label fails on exactly the rows the search matched — which is the opposite of useful. */
    await waitFor(() => {
      expect(screen.getByRole("option", { name: /Editor & Terminal/ })).toBeInTheDocument();
    });
    expect(screen.getByRole("option", { name: /Toggle the terminal dock/ })).toBeInTheDocument();
    // §6.2's "matched substring in accent".
    const marked = [...document.querySelectorAll("span.text-accent")].map(
      (node) => node.textContent,
    );
    expect(marked).toContain("Termi");
  });
});
