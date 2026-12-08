/**
 * The flow's two-way binding between the hash and the store — 03-onboarding.md §3.0.
 *
 * §3.0 asks for two things that pull against each other: "every step is reachable by URL" and "a refresh
 * keeps progress". `steps.test.ts` proves the pure half (routes round-trip, the download hole is stepped
 * over). This file drives the container, because the bug that shipped past those tests lived in the wiring
 * rather than in the functions:
 *
 *   navigate to a second step, and the address was rewritten back to the first one.
 *
 * Both effects compared before writing, which is not enough — in a single commit the URL→store effect
 * schedules a state update while the store→URL effect runs with the stale `step` and republishes the
 * origin. The browser showed it on the second navigation of a session; nothing in the unit tests could.
 * So the regression is asserted the way it was found: navigate twice.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/tauri-bridge", async (original) => ({
  ...(await original<typeof import("@/lib/tauri-bridge")>()),
  isTauri: () => false,
  probeHardware: vi.fn(async () => null),
  settingsScopeGet: vi.fn(async () => null),
  settingsScopeSet: vi.fn(async () => undefined),
  pickDirectory: vi.fn(async () => null),
  setWorkspaceRoot: vi.fn(async () => true),
  gitStatus: vi.fn(async () => null),
  fsListDir: vi.fn(async () => []),
  localModelHardwareFit: vi.fn(async () => null),
  llamacppStatus: vi.fn(async () => null),
  // The store reads these on mount; the mock has to answer every one it touches.
  desktopConfigGet: vi.fn(async () => ({
    workspace_root: null,
    first_run_done: false,
    telemetry_opt_in: false,
    legacy_imported: false,
  })),
  desktopConfigSet: vi.fn(async (config: unknown) => config),
  localModelsGet: vi.fn(async () => null),
  localModelsSet: vi.fn(async () => undefined),
  offlineStatus: vi.fn(async () => ({
    enabled: false,
    enforced_by_env: false,
    allow_list: [],
    blocked_categories: [],
  })),
}));

const { OnboardingFlow } = await import("../OnboardingFlow");
const { useOnboarding } = await import("../store");

/** jsdom fires `hashchange` as a task, so every navigation is awaited through the render it causes. */
async function goTo(route: string): Promise<void> {
  await act(async () => {
    window.location.hash = route;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  window.location.hash = "";
  act(() => {
    useOnboarding.getState().reset();
  });
});

afterEach(() => {
  window.location.hash = "";
  act(() => {
    useOnboarding.getState().reset();
  });
});

describe("every step is reachable by URL, more than once (§3.0)", () => {
  it("adopts a second navigation instead of republishing the first step", async () => {
    await goTo("/onboarding/welcome");
    render(<OnboardingFlow />);
    await waitFor(() => {
      expect(useOnboarding.getState().step).toBe("welcome");
    });

    // The navigation that used to be reverted.
    await goTo("/onboarding/approvals");
    await waitFor(() => {
      expect(useOnboarding.getState().step).toBe("approvals");
    });
    expect(window.location.hash).toBe("#/onboarding/approvals");
    expect(screen.getByText("How much should it ask?")).toBeInTheDocument();

    // And a third, backwards, because the failure only appeared after the first hop.
    await goTo("/onboarding/hardware");
    await waitFor(() => {
      expect(useOnboarding.getState().step).toBe("hardware");
    });
    expect(window.location.hash).toBe("#/onboarding/hardware");
  });

  it("keeps the address on the step a button moved to", async () => {
    await goTo("/onboarding/welcome");
    render(<OnboardingFlow />);
    await waitFor(() => {
      expect(window.location.hash).toBe("#/onboarding/welcome");
    });

    // What Continue does — the store moves and the address has to follow.
    await act(async () => {
      useOnboarding.getState().goTo("hardware");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => {
      expect(window.location.hash).toBe("#/onboarding/hardware");
    });
    expect(useOnboarding.getState().step).toBe("hardware");
  });

  it("claims the address when there is none, from the step the draft kept", async () => {
    act(() => {
      useOnboarding.getState().goTo("workspace");
    });
    render(<OnboardingFlow />);
    // §3.0's "resumable after restart": no hash, so the draft decides and the address is published.
    await waitFor(() => {
      expect(window.location.hash).toBe("#/onboarding/workspace");
    });
  });

  it("lets the hash win over the draft on the first paint", async () => {
    act(() => {
      useOnboarding.getState().goTo("workspace");
    });
    await goTo("/onboarding/model");
    render(<OnboardingFlow />);

    // The hash is the more recent explicit act, which is the precedence §3.0's header argues for.
    await waitFor(() => {
      expect(useOnboarding.getState().step).toBe("model");
    });
    expect(window.location.hash).toBe("#/onboarding/model");
  });

  it("ignores a route that is not a step, and keeps the flow where it was", async () => {
    act(() => {
      useOnboarding.getState().goTo("approvals");
    });
    render(<OnboardingFlow />);
    await waitFor(() => {
      expect(window.location.hash).toBe("#/onboarding/approvals");
    });

    // A typo must not silently move the user, and the flow re-publishes its own address.
    await goTo("/onboarding/hardwear");
    await waitFor(() => {
      expect(window.location.hash).toBe("#/onboarding/approvals");
    });
    expect(useOnboarding.getState().step).toBe("approvals");
  });
});
