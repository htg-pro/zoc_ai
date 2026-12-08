/** Feature: zoc-agent-chat-rebuild, R15.2, R27.1, R27.4 — restored, pending, incomplete, and bounded receipt presentation. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import InferenceReceipt from "../InferenceReceipt";
import { restoreConversation } from "../restore-conversation";
import { message, receipt, terminal } from "./inference-receipt-fixtures";

function openReceipt(): HTMLElement {
  const region = screen.getByRole("region", { name: "Inference receipts" });
  const outer = region.querySelector("details")!;
  act(() => {
    outer.open = true;
    fireEvent(outer, new Event("toggle"));
  });
  return region;
}

describe("inference receipt disclosure", () => {
  it("renders restored metadata with exact owning scope and only mounts details on expansion", () => {
    const restored = restoreConversation([
      { id: "user-r1", role: "user", parts: [{ type: "text", text: "Explain" }] },
      message("r1", [receipt()], [terminal("r1")]),
    ]);
    render(
      <InferenceReceipt
        message={restored.turns[0]?.message}
        runId="r1"
        sessionId="session-1"
        workspaceRoot="/repo"
        pending={false}
      />,
    );
    expect(screen.queryByText("Runtime-observed first output")).not.toBeInTheDocument();
    const region = openReceipt();
    expect(region).toHaveAttribute("data-run-id", "r1");
    expect(region).toHaveAttribute("data-session-id", "session-1");
    expect(region).toHaveAttribute("data-workspace-root", "/repo");
    expect(within(region).getByText("1.500 ms")).toBeInTheDocument();
    expect(within(region).getByText("100.0 tok/s")).toBeInTheDocument();
  });

  it("explains pending and missing historical measurements without fabricating counters", () => {
    const { rerender } = render(
      <InferenceReceipt
        message={undefined}
        runId="r1"
        sessionId={null}
        workspaceRoot={null}
        pending
      />,
    );
    expect(screen.getByText("Inference receipts · pending")).toBeInTheDocument();
    openReceipt();
    expect(screen.getByText(/Waiting for a completed model request/)).toBeInTheDocument();
    rerender(
      <InferenceReceipt
        message={message("r1", [])}
        runId="r1"
        sessionId={null}
        workspaceRoot={null}
        pending={false}
      />,
    );
    expect(
      screen.getByText("No inference measurements were saved for this run."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/tok\/s/)).not.toBeInTheDocument();
  });

  it("shows a failed request's observed output and error while refusing incomplete throughput", () => {
    render(
      <InferenceReceipt
        message={message("r1", [
          receipt({
            status: "failed",
            usageComplete: false,
            outputTokens: 3,
            error: { code: "connection_lost", message: "Provider connection closed" },
          }),
        ])}
        runId="r1"
        sessionId="s"
        workspaceRoot="/repo"
        pending={false}
      />,
    );
    openReceipt();
    expect(screen.getByText("connection_lost: Provider connection closed")).toBeInTheDocument();
    expect(screen.getByText("Unavailable — the request did not complete.")).toBeInTheDocument();
    expect(screen.getByText("3 · incomplete")).toBeInTheDocument();
  });

  it("preserves runtime figures while refusing hand-edited restored native timing", () => {
    const edited = receipt({
      providerId: "local-llamacpp",
      providerResponseId: "response-1",
      nativeTimings: {
        source: "llama-server-timings",
        promptTokens: 20,
        promptMs: 2000,
        predictedTokens: 100,
        predictedMs: 50,
      },
    });
    const restored = restoreConversation([message("r1", [edited], [terminal("r1")])]);
    render(
      <InferenceReceipt
        message={restored.turns[0]?.message}
        runId="r1"
        sessionId="saved"
        workspaceRoot="/repo"
        pending={false}
      />,
    );
    openReceipt();
    expect(screen.getByText("100.0 tok/s")).toBeInTheDocument();
    expect(screen.queryByText("Provider-reported native generation rate")).not.toBeInTheDocument();
    expect(screen.getByText(/Native generation timing unavailable/)).toBeInTheDocument();
  });

  it("renders a bounded page and lets readers inspect older requests", () => {
    const receipts = Array.from({ length: 25 }, (_, index) =>
      receipt({ requestId: `request-${index}`, modelId: `model-${index}` }),
    );
    render(
      <InferenceReceipt
        message={message("r1", receipts)}
        runId="r1"
        sessionId="s"
        workspaceRoot="/repo"
        pending={false}
      />,
    );
    const region = openReceipt();
    expect(within(region).getAllByText(/openai · model-/)).toHaveLength(20);
    expect(within(region).queryByText("openai · model-0 · completed")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Older requests" }));
    expect(within(region).getAllByText(/openai · model-/)).toHaveLength(5);
    expect(screen.getByText("openai · model-0 · completed")).toBeInTheDocument();
  });

  it("labels validated native timing separately and reports a missing native producer field", () => {
    const local = receipt({
      providerId: "local-llamacpp",
      providerResponseId: "llama-response-1",
      nativeTimings: {
        source: "llama-server-timings",
        promptTokens: 20,
        promptMs: 5,
        predictedTokens: 100,
        predictedMs: 50,
      },
    });
    const { rerender } = render(
      <InferenceReceipt
        message={message("r1", [local])}
        runId="r1"
        sessionId="s"
        workspaceRoot="/repo"
        pending={false}
      />,
    );
    openReceipt();
    expect(screen.getByText("Provider-reported native generation rate")).toBeInTheDocument();
    expect(screen.getByText("2000.0 tok/s")).toBeInTheDocument();
    rerender(
      <InferenceReceipt
        message={message("r1", [
          {
            ...local,
            nativeTimings: null,
            nativeTimingsUnavailableReason: "The server omitted generation timing.",
          },
        ])}
        runId="r1"
        sessionId="s"
        workspaceRoot="/repo"
        pending={false}
      />,
    );
    expect(screen.queryByText("2000.0 tok/s")).not.toBeInTheDocument();
    expect(
      screen.getByText(/Native generation timing unavailable: The server omitted/),
    ).toBeInTheDocument();
  });
});
