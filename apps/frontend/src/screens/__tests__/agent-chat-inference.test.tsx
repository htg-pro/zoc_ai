/** Feature: zoc-agent-chat-rebuild, R15.2, R27.4 — mounted receipt ownership for out-of-order restored turns. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { message, receipt, terminal } from "@/features/chat/__tests__/inference-receipt-fixtures";
import { restoreConversation } from "@/features/chat/restore-conversation";

vi.mock("@/screens/agent-chat-actions", () => ({
  allowAlways: vi.fn(),
  attachReplyFiles: vi.fn(),
  decideApproval: vi.fn(),
  dismissFeedback: vi.fn(),
  interruptRun: vi.fn(),
  rateResponse: vi.fn(),
  removeReplyAttachment: vi.fn(),
  retryTurn: vi.fn(),
  sendFeedback: vi.fn(),
  sendReply: vi.fn(),
  setFeedbackNote: vi.fn(),
  setReply: vi.fn(),
  toggleFeedbackReason: vi.fn(),
}));

const { AgentChat } = await import("../AgentChat");
const { patchAgentChat, resetAgentChat } = await import("../agent-chat-store");
const { resetWorkingPage } = await import("../working-page-store");
afterEach(() => {
  act(resetAgentChat);
  act(resetWorkingPage);
});

it("keeps each lazy receipt under its restored turn and exposes the exact collector scope", async () => {
  const user = (runId: string) => ({
    id: `user-${runId}`,
    role: "user",
    parts: [{ type: "text", text: `Prompt ${runId}` }],
  });
  const restored = restoreConversation([
    user("r1"),
    user("r2"),
    message(
      "r2",
      [receipt({ requestId: "r2-request", providerId: "anthropic", modelId: "second-model" })],
      [terminal("r2")],
    ),
    message("r1", [receipt({ requestId: "r1-request", modelId: "first-model" })], [terminal("r1")]),
  ]);
  act(() =>
    patchAgentChat({
      turns: restored.turns,
      status: "closed",
      sessionId: "saved-session",
      workspaceRoot: "/repo",
    }),
  );
  render(<AgentChat />);
  const regions = await screen.findAllByRole("region", { name: "Inference receipts" });
  expect(regions.map((region) => region.dataset.runId)).toEqual(["r1", "r2"]);
  for (const region of regions) {
    expect(region).toHaveAttribute("data-session-id", "saved-session");
    expect(region).toHaveAttribute("data-workspace-root", "/repo");
    const details = region.querySelector("details")!;
    act(() => {
      details.open = true;
      fireEvent(details, new Event("toggle"));
    });
  }
  expect(within(regions[0]!).getByText("openai · first-model · completed")).toBeInTheDocument();
  expect(
    within(regions[0]!).queryByText("anthropic · second-model · completed"),
  ).not.toBeInTheDocument();
  expect(within(regions[1]!).getByText("anthropic · second-model · completed")).toBeInTheDocument();
  expect(
    within(regions[1]!).queryByText("openai · first-model · completed"),
  ).not.toBeInTheDocument();
});
