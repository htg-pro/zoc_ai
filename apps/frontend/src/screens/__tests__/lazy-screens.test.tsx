/**
 * Switching to a lazy screen must not blank the window — 06-polish.md §6.4's "Startup" clause, and the
 * worst bug the browser pass found.
 *
 * Activity was code-split first, and the first version switched to it with a plain `setState`. React 18
 * throws "A component suspended while responding to synchronous input" for that, and because a suspense
 * violation is not a render error **no error boundary catches it**: the entire tree unmounted and the app
 * went blank with nothing on screen and no way back. `startTransition` does not help either —
 * `screens/nav.ts` is an external store, and React cannot mark those updates as transitions.
 *
 * The fix is ordering: `goToScreen` resolves the chunk, *then* moves the store. These are the assertions
 * that keep it that way, and they matter more now than when only Activity was split: Agent Chat, Review
 * Diff and the Working Page went the same way to get the entry chunk from 813 kB to 582 kB, so three more
 * screens now depend on this ordering being right.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { goToScreen, resetNav, useScreen } from "../nav";
import { LazyActivity, preloadScreen } from "../lazy";

beforeEach(() => {
  act(resetNav);
});

afterEach(() => {
  act(resetNav);
});

describe("goToScreen resolves a lazy chunk before it moves the store", () => {
  it("stays on the previous screen until the module is in hand", async () => {
    const probe = mountProbe();

    // Synchronous read: the store must not have moved yet, because the import has not resolved.
    act(() => {
      goToScreen("activity");
    });
    expect(probe.textContent).toBe("overview");

    await waitFor(() => {
      expect(probe.textContent).toBe("activity");
    });
  });

  it("moves synchronously for a screen that is already in the chunk", async () => {
    const probe = mountProbe();
    // Get onto a lazy screen first: with §6.4's split widened to the three heavy screens, Overview is the
    // only eager one left, and switching to the screen you are already on would prove nothing.
    act(() => {
      goToScreen("activity");
    });
    await waitFor(() => {
      expect(probe.textContent).toBe("activity");
    });

    // The eager case must not cost a microtask, or every navigation to Overview would land a frame late.
    act(() => {
      goToScreen("overview");
    });
    expect(probe.textContent).toBe("overview");
  });

  it("names a preloader for exactly the screens that are lazy", () => {
    // The four chunks App renders through `screens/lazy.ts`. A screen made lazy without a line here is the
    // blank-window bug in the file header, so this list is the contract, not a mirror of the code.
    for (const lazyScreen of ["activity", "agent-chat", "review", "new-session"]) {
      expect(preloadScreen(lazyScreen), lazyScreen).not.toBeNull();
    }
    // §6.4: "keep the shell and Overview in the initial chunk."
    expect(preloadScreen("overview")).toBeNull();
  });
});

describe("the lazy screen renders without suspending after the preload", () => {
  it("mounts Activity with no Suspense fallback left on screen", async () => {
    // Mirrors what `App` does: await the switch, then render. Nothing should suspend at this point.
    const probe = mountProbe();
    act(() => {
      goToScreen("activity");
    });
    await waitFor(() => {
      expect(probe.textContent).toBe("activity");
    });

    render(<LazyActivity />);
    await waitFor(() => {
      expect(screen.getByText("Activity")).toBeInTheDocument();
    });
  });
});

/**
 * One mounted reader of the store, whose text is the current screen.
 *
 * Mounted once and then only read, rather than rendered per assertion: `waitFor` polls, and a render in
 * the poll body means a React tree per poll — which is how the first version of this file exhausted the
 * worker's heap instead of failing.
 */
function mountProbe(): HTMLElement {
  function Probe() {
    return <span data-testid="screen">{useScreen()}</span>;
  }
  render(<Probe />);
  return screen.getByTestId("screen");
}

// `Activity` reads its own store on mount and draws from it; nothing here needs the network. The mock is
// only so a missing bridge export cannot turn an ordering failure into an unrelated one.
vi.mock("@/lib/tauri-bridge", () => ({ isTauri: () => false }));
