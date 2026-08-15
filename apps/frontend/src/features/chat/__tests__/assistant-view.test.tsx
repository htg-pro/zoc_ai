/**
 * The Assistant view — ui-rebuild UR13.1, UR13.2.
 *
 * Feature: zoc-agent-chat-rebuild, R1.3 (task 25.6's host at full window width).
 *
 * Two facts, and both are structural rather than cosmetic. There is exactly **one** chat panel on
 * this surface: `Shell` renders the same `ChatPanelHost` in its right panel, and two instances on one
 * Session would construct two transports and race each other's reconnect. And the Session rail is
 * present, because it is what replaces the side panel this view suppresses — losing it silently would
 * leave no way to reach another Session.
 */
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

import { AssistantView } from "@/features/chat/AssistantView";
import { useApp } from "@/lib/store";

afterEach(() => {
  cleanup();
});

/**
 * Mount and let the panel's two boot probes settle.
 *
 * `ChatPanelHost` asks Desktop_Core for the secrets backend and the provider key states, and both
 * resolve after the first commit. Without the flush every assertion here races an `act(...)` warning
 * that is about this test's ordering rather than about the component.
 */
async function mount(): Promise<void> {
  await act(async () => {
    render(<AssistantView />);
    await Promise.resolve();
  });
}

describe("Feature: zoc-agent-chat-rebuild, R1.3: the Assistant at full window width", () => {
  it("mounts one chat panel beside one Session rail", async () => {
    await mount();
    expect(document.querySelectorAll("[data-zoc-chat-panel]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-zoc-assistant-rail]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-zoc-session-list]")).toHaveLength(1);
  });

  it("holds the conversation column to the measure token rather than the window", async () => {
    // The class, not a computed width: `vitest.config.ts` sets `css: false`, so jsdom holds no
    // stylesheet and a `getComputedStyle` assertion here would read `""` and pass for ever.
    await mount();
    const panel = document.querySelector("[data-zoc-chat-panel]");
    expect(panel?.className).toContain("max-w-[var(--zoc-measure)]");
  });

  it("offers no way to create a Session without a workspace root", async () => {
    // The same rule the two sessions surfaces use. A "New chat" that cannot mint one is a control
    // that refuses, which is worse than its absence.
    useApp.setState({ workspaceRoot: null });
    await mount();
    expect(document.querySelector("[data-zoc-assistant-new-session]")).toBeNull();

    cleanup();
    useApp.setState({ workspaceRoot: "/home/dev/archivezip" });
    await mount();
    expect(document.querySelector("[data-zoc-assistant-new-session]")).not.toBeNull();
    expect(document.querySelector("[data-zoc-assistant-rail-root]")?.textContent).toBe(
      "archivezip",
    );
  });
});
