import { waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const { preloadScreen, loadActivity, reopenSession, loadReview } = vi.hoisted(() => ({
  preloadScreen: vi.fn(),
  loadActivity: vi.fn(),
  reopenSession: vi.fn(),
  loadReview: vi.fn(),
}));
vi.mock("../lazy", () => ({ preloadScreen }));
vi.mock("../activity-actions", () => ({ loadActivity }));
vi.mock("../agent-chat-actions", () => ({ reopenAgentChatSession: reopenSession }));
vi.mock("../review-actions", () => ({ loadReview, reviewRunId: () => "run-a" }));

import {
  goToConversation,
  goToScreen,
  moveNavigation,
  resetNav,
  setNavigationWorkspace,
  useNavigation,
} from "../nav";
import { patchAgentChat, resetAgentChat } from "../agent-chat-store";
import { patchWorkingPage, resetWorkingPage } from "../working-page-store";

beforeEach(() => {
  vi.resetAllMocks();
  resetAgentChat();
  resetWorkingPage();
  patchWorkingPage({ workspaceRoot: "/workspace" });
  resetNav();
  preloadScreen.mockImplementation((screen: string) =>
    screen === "overview" ? null : Promise.resolve(),
  );
  reopenSession.mockImplementation(async (sessionId: string) => {
    patchAgentChat({ sessionId, restoration: null, turns: [] });
  });
});

it("restores the exact conversation in each direction and clears history on a workspace switch", async () => {
  const first = { sessionId: "session-a", runId: "run-a" };
  const second = { sessionId: "session-b", runId: "run-b" };
  const current = () => useNavigation.getState().current.conversation?.sessionId;
  goToConversation(first);
  await waitFor(() => expect(current()).toBe(first.sessionId));
  goToConversation(second);
  await waitFor(() => expect(current()).toBe(second.sessionId));

  moveNavigation("back");
  await waitFor(() => expect(current()).toBe(first.sessionId));
  expect(reopenSession).toHaveBeenLastCalledWith(
    first.sessionId,
    first.runId,
    expect.any(Function),
  );
  moveNavigation("forward");
  await waitFor(() => expect(current()).toBe(second.sessionId));

  setNavigationWorkspace("/different-workspace");
  expect(useNavigation.getState()).toMatchObject({
    current: { screen: "overview" },
    back: [],
    forward: [],
  });
});

it("keeps the last view open and retries a failed lazy screen", async () => {
  preloadScreen.mockImplementationOnce(() => Promise.reject(new Error("Failed to fetch module")));
  goToScreen("activity");
  await waitFor(() =>
    expect(useNavigation.getState().failure?.message).toBe("Could not open this view. Try again."),
  );
  expect(useNavigation.getState().current.screen).toBe("overview");
  expect(loadActivity).not.toHaveBeenCalled();

  useNavigation.getState().failure?.retry();
  await waitFor(() => expect(useNavigation.getState().current.screen).toBe("activity"));
  expect(loadActivity).toHaveBeenCalledOnce();
});
