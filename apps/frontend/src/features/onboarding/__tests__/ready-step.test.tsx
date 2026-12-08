import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  modelName: null,
  localPath: "/models/manual-q4.gguf",
  tuning: { gpuLayers: 0, contextTokens: 8192 },
  runtime: "cpu",
  workspacePath: "/workspace",
  runMode: "allowlist",
  download: null,
  finishState: "idle",
  finishError: null as string | null,
  cancelFinish: vi.fn(),
  inferenceVerified: false,
  verifiedBackend: null,
}));
vi.mock("../store", () => ({
  useOnboarding: () => state,
  modelByName: () => null,
  localModelName: () => "manual-q4",
  RUNTIME_LABEL: { cpu: "CPU only" },
}));
import { ReadyStep } from "../ReadyStep";

beforeEach(() => {
  state.finishState = "idle";
  state.finishError = null;
  vi.clearAllMocks();
});
describe("setup confirmation controls", () => {
  it("shows manual weights and allows an explicit choice to continue without AI", () => {
    const skip = vi.fn();
    render(<ReadyStep onFinish={vi.fn()} onWithoutAI={skip} onBack={vi.fn()} onJumpTo={vi.fn()} />);
    expect(screen.getByText(/manual-q4/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue without AI" }));
    expect(skip).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Local inference verified.")).toBeNull();
  });

  it("presents a retry after failure and a cancellation while loading", () => {
    const finish = vi.fn();
    state.finishState = "failed";
    state.finishError = "The local model returned no generated text.";
    const props = { onFinish: finish, onWithoutAI: vi.fn(), onBack: vi.fn(), onJumpTo: vi.fn() };
    const view = render(<ReadyStep {...props} />);
    expect(screen.getByRole("alert").textContent).toContain("no generated text");
    fireEvent.click(screen.getByRole("button", { name: "Retry setup" }));
    expect(finish).toHaveBeenCalledTimes(1);
    state.finishState = "loading";
    state.finishError = null;
    view.rerender(<ReadyStep {...props} />);
    expect(
      (screen.getByRole("button", { name: "Continue without AI" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel setup" }));
    expect(state.cancelFinish).toHaveBeenCalledTimes(1);
  });
});
