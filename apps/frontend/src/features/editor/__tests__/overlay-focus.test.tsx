/**
 * The peek traps focus and gives it back — ui-rebuild UR5.3 (task 7.2).
 *
 * Follows `features/chat/__tests__/focus-trapping.property.test.tsx` rather than reinventing it,
 * including its two hard-won decisions:
 *
 * * **Modality, not a Tab walk.** jsdom implements no native Tab traversal, so a synthesised
 *   `keydown` moves focus nowhere and a "press Tab past the end, assert focus stayed inside" test
 *   passes whether the surface traps or not. What jsdom *does* model is the switch that produces
 *   the trap: Radix marks the body `pointer-events: none` for a modal layer, and modality is
 *   exactly what turns `FocusScope`'s trapping on.
 * * **Escape, not an outside click.** Escape is the dismissal that matters here — a user who
 *   dismissed with the keyboard has nowhere to go if focus is not returned — and it is the one
 *   jsdom models faithfully.
 *
 * ## Why the second half renders the Explorer
 *
 * "Focus returns to the invoker" is where a dialog test lies most easily. Radix restores focus to
 * whatever held it when the layer mounted; with a stand-in `<button>` in the harness that is
 * trivially the button, and the assertion passes while the real app strands the user. The real
 * invoker is a context-menu item that has *unmounted* by the time the overlay opens. So the second
 * half opens the peek the way a user does — right-click a row, click "Peek" — and asserts focus
 * lands back on the row. That is what the two lines in `FileTree` (focus the row on right-click,
 * and let no menu item steal it) exist for.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OverlayEditor } from "@/features/editor/OverlayEditor";
import { FileTree } from "@/features/files/FileTree";
import { useApp, type OpenFile } from "@/lib/store";

vi.mock("@/features/editor/MonacoView", async () => {
  const React = await import("react");
  return {
    MonacoView: ({ file }: { file: OpenFile }) =>
      React.createElement("textarea", { "data-testid": "editor", defaultValue: file.content }),
  };
});

/** In `MOCK_FILE_CONTENT`, so the store's web fallback can load it with no backend. */
const PEEKED = "/src/components/Button.tsx";

vi.mock("@/lib/tauri-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-bridge")>();
  return {
    ...actual,
    // One directory, one file: enough for a row to right-click.
    fsListDir: vi.fn(async () => [
      { name: "Button.tsx", path: PEEKED, kind: "file" as const, children: null },
    ]),
    fsWatchStart: vi.fn(async () => undefined),
    fsWatchStop: vi.fn(async () => undefined),
    onFsChanged: vi.fn(async () => () => undefined),
  };
});

const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const overlay = () => query("[data-zoc-overlay-editor]");

/**
 * jsdom reports `offsetWidth`/`offsetHeight` as 0 for every element and `src/__tests__/setup.ts`'s
 * `ResizeObserver` shim never reports a size, so `useVirtualizer` reads `outerSize === 0`, treats its
 * range as empty (`virtual-core` returns `null` for a zero-height scroller), and the Explorer renders
 * **no rows at all** — the third test would then hunt for a row the real app draws. Giving elements a
 * size keeps the real virtualiser in the loop here; the rows' *contents* are
 * `features/files/__tests__/file-tree-rows.test.ts`'s subject, not this file's.
 */
function sizeElements(height: number): () => void {
  const owned = ["offsetHeight", "offsetWidth"] as const;
  const originals = owned.map((name) =>
    Object.getOwnPropertyDescriptor(HTMLElement.prototype, name),
  );
  for (const name of owned) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get: () => (name === "offsetHeight" ? height : 320),
    });
  }
  return () => {
    owned.forEach((name, index) => {
      const original = originals[index];
      if (original) Object.defineProperty(HTMLElement.prototype, name, original);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    });
  };
}

let unsize = () => {};

/**
 * Radix restores focus from a `setTimeout(…, 0)` in `FocusScope`'s cleanup, not from the Escape
 * handler and not on a microtask. Awaiting `Promise.resolve()` here reads `document.body` and
 * reports a stranded focus that is about to be corrected — a false failure saying "no restoration"
 * when what happened is "not yet".
 */
async function pressEscape() {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  unsize = sizeElements(600);
  useApp.setState((s) => ({
    mainView: "chat",
    activeFile: "/src/App.tsx",
    peekPath: null,
    workspaceRoot: "/src",
    openFiles: s.openFiles.filter((f) => f.path !== PEEKED),
  }));
});

afterEach(() => {
  cleanup();
  unsize();
  useApp.setState({ peekPath: null });
  document.body.style.pointerEvents = "";
});

describe("Feature: zoc-ui-rebuild, task 7.2: the peek's focus contract (UR5.3)", () => {
  it("moves focus into the peek and makes the layer modal, which is what traps it", async () => {
    render(
      <>
        <button type="button" data-outside="">
          Outside
        </button>
        <OverlayEditor />
      </>,
    );
    expect(document.body.style.pointerEvents).not.toBe("none");

    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });

    const content = overlay();
    expect(content).not.toBeNull();
    expect(
      content?.contains(document.activeElement) || content === document.activeElement,
      "focus stayed outside the opened peek",
    ).toBe(true);
    expect(
      document.body.style.pointerEvents,
      "the peek opened as a non-modal layer, so Tab walks straight out of it into the workspace " +
        "behind (UR5.3)",
    ).toBe("none");
  });

  it("closes on Escape and returns focus to the control that opened it", async () => {
    render(
      <>
        <button type="button" data-invoker="">
          Peek
        </button>
        <OverlayEditor />
      </>,
    );
    const invoker = query("[data-invoker]");
    act(() => invoker?.focus());

    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });
    expect(overlay()).not.toBeNull();

    await pressEscape();

    expect(overlay(), "Escape did not dismiss the peek").toBeNull();
    expect(useApp.getState().peekPath, "the store still thinks a file is peeked").toBeNull();
    expect(document.activeElement, "focus was stranded instead of returning to the invoker").toBe(
      invoker,
    );
  });

  it("returns focus to the Explorer row, not to the menu item that has unmounted", async () => {
    render(
      <>
        <FileTree root="/src" />
        <OverlayEditor />
      </>,
    );

    const row = await waitFor(() => screen.getByRole("button", { name: /Button\.tsx/u }));
    // Right-click is what opens the menu, and it is where the row takes focus.
    act(() => {
      fireEvent.contextMenu(row);
    });
    expect(document.activeElement, "the row did not take focus when its menu opened").toBe(row);

    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Peek" }));
    });
    await waitFor(() => {
      expect(overlay()).not.toBeNull();
    });
    // The menu is gone, so Radix's stored "previously focused" element has to be the row.
    expect(screen.queryByRole("menuitem", { name: "Peek" })).toBeNull();

    await pressEscape();

    expect(overlay()).toBeNull();
    expect(document.activeElement, "focus did not return to the file row").toBe(row);
  });

  it("cancels mousedown on a menu item, so the item never takes focus from the row", async () => {
    /*
     * ## Why this asserts the cancellation and not `document.activeElement`
     *
     * In a browser, mousedown on a `<button>` focuses it — so "Peek" would hold focus at the moment
     * the peek records its invoker, and the item unmounts a tick later, leaving the record pointing
     * at a detached node and the user back on `<body>`. jsdom implements none of that: it moves focus
     * on no mousedown at all, so an `activeElement` assertion here holds identically with the guard
     * removed. That is a test which cannot fail, and the test above already covers the outcome for
     * every path jsdom does model. What jsdom models faithfully is `preventDefault`, so the mechanism
     * is what gets pinned.
     *
     * ponytail: the focus consequence itself belongs in a browser-driven test; promote this if the
     * menu ever strands focus with the cancellation still in place.
     */
    render(
      <>
        <FileTree root="/src" />
        <OverlayEditor />
      </>,
    );
    const row = await waitFor(() => screen.getByRole("button", { name: /Button\.tsx/u }));
    act(() => {
      fireEvent.contextMenu(row);
    });

    const item = screen.getByRole("menuitem", { name: "Peek" });
    expect(
      fireEvent.mouseDown(item),
      "the menu item let mousedown through, so a browser focuses it and the peek it opens records a " +
        "node that is about to unmount (UR5.3)",
    ).toBe(false);
  });
});
