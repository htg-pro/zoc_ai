/** Native model load/cancel and independent runtime restart failures, without starting processes. */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { LlamaCppStatus, RuntimeStatus } from "@/lib/tauri-bridge";

const api = vi.hoisted(() => ({
  loadMissingModel: vi.fn(),
  llamacppStatus: vi.fn(),
  llamacppUnload: vi.fn(),
  agentRuntimeStatus: vi.fn(),
  runtimeRestart: vi.fn(),
  probeHardware: vi.fn(),
  onLlamaCppStatus: vi.fn(),
  onRuntimeStatus: vi.fn(),
}));
vi.mock("@/shell/runtime", async (original) => ({
  ...(await original<typeof import("@/shell/runtime")>()),
  loadMissingModel: api.loadMissingModel,
}));
vi.mock("@/features/settings/local-model-edit", () => ({
  useLocalModels: () => [{ id: "local", name: "Local model", path: "/models/local.gguf" }],
}));
vi.mock("@/lib/tauri-bridge", async (original) => ({
  ...(await original<typeof import("@/lib/tauri-bridge")>()),
  ...api,
  preflight: vi.fn(async () => null),
}));
import { LocalModels } from "../LocalModels";
import { RuntimePage } from "../pages/RuntimePage";

const status: LlamaCppStatus = {
  running: false,
  state: "stopped",
  loaded_model_id: null,
  loaded_model_path: null,
  base_url: null,
  port: null,
  host: "127.0.0.1",
  n_gpu_layers: null,
  n_ctx: null,
  n_threads: null,
  n_batch: null,
  temperature: null,
  top_p: null,
  top_k: null,
  repeat_penalty: null,
  max_tokens: null,
  flash_attn: null,
  last_error: null,
};
const runtime: RuntimeStatus = {
  running: true,
  status: "running",
  port: 3011,
  restarts: 0,
  last_error: null,
};
const ready = {
  ...status,
  running: true,
  state: "ready" as const,
  loaded_model_id: "local",
  base_url: "http://127.0.0.1:18080",
  port: 18080,
};
beforeEach(() => {
  vi.clearAllMocks();
  api.llamacppStatus.mockResolvedValue(status);
  api.llamacppUnload.mockResolvedValue(status);
  api.loadMissingModel.mockResolvedValue(ready);
  api.agentRuntimeStatus.mockResolvedValue(runtime);
  api.runtimeRestart.mockResolvedValue(undefined);
  api.probeHardware.mockResolvedValue(null);
  api.onLlamaCppStatus.mockResolvedValue(() => undefined);
  api.onRuntimeStatus.mockResolvedValue(() => undefined);
});

it("shows a resolved native load failure and keeps the same model available for retry", async () => {
  api.loadMissingModel.mockResolvedValueOnce({
    ...status,
    state: "error",
    last_error: "Weights file is missing",
  });
  render(<LocalModels />);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(await screen.findByText("Weights file is missing")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Load" })).toHaveAttribute("data-model-id", "local");
  expect(screen.getByRole("button", { name: "Load" })).toBeEnabled();
  expect(screen.queryByText("resident")).not.toBeInTheDocument();
});

it("cancels a pending load and ignores its late ready response", async () => {
  let finish!: (value: LlamaCppStatus) => void;
  api.loadMissingModel.mockReturnValueOnce(
    new Promise<LlamaCppStatus>((resolve) => {
      finish = resolve;
    }),
  );
  render(<LocalModels />);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  const cancel = screen.getByRole("button", { name: "Cancel load" });
  expect(cancel).toBeEnabled();
  expect(cancel).toHaveAttribute("data-model-action", "cancel-load");
  fireEvent.click(cancel);
  await waitFor(() => expect(api.llamacppUnload).toHaveBeenCalledOnce());
  await screen.findByRole("button", { name: "Load" });
  await act(async () => finish(ready));
  expect(screen.getByRole("button", { name: "Load" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Unload" })).not.toBeInTheDocument();
  expect(screen.queryByText("resident")).not.toBeInTheDocument();
});

it("does not call a stopped model resident when its stale identity remains in native status", async () => {
  api.llamacppStatus.mockResolvedValueOnce({ ...ready, running: false });
  render(<LocalModels />);
  await waitFor(() => expect(api.llamacppStatus).toHaveBeenCalledOnce());
  expect(screen.getByRole("button", { name: "Load" })).toBeEnabled();
  expect(screen.queryByText("resident")).not.toBeInTheDocument();
});

it("keeps a newer engine event when the initial status read arrives late", async () => {
  let finish!: (value: LlamaCppStatus) => void;
  api.llamacppStatus.mockReturnValueOnce(
    new Promise<LlamaCppStatus>((resolve) => {
      finish = resolve;
    }),
  );
  render(<LocalModels />);
  await act(async () => api.onLlamaCppStatus.mock.calls[0]![0](ready));
  expect(screen.getByRole("button", { name: "Unload" })).toBeEnabled();
  await act(async () => finish(status));
  expect(screen.getByRole("button", { name: "Unload" })).toBeEnabled();
  expect(screen.getByText("resident")).toBeInTheDocument();
});

it("keeps a crash event when a successful load reply arrives late", async () => {
  let finish!: (value: LlamaCppStatus) => void;
  api.loadMissingModel.mockReturnValueOnce(
    new Promise<LlamaCppStatus>((resolve) => {
      finish = resolve;
    }),
  );
  render(<LocalModels />);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  await act(async () =>
    api.onLlamaCppStatus.mock.calls[0]![0]({
      ...status,
      state: "error",
      last_error: "Engine exited",
    }),
  );
  await act(async () => finish(ready));
  expect(screen.getByRole("button", { name: "Load" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Unload" })).not.toBeInTheDocument();
  expect(screen.queryByText("resident")).not.toBeInTheDocument();
});

it.each(["models", "runtime"])(
  "keeps a newer engine residency when an older unload reply arrives late on the %s page",
  async (page) => {
    let finish!: (value: LlamaCppStatus) => void;
    api.llamacppStatus.mockResolvedValueOnce(ready);
    api.llamacppUnload.mockReturnValueOnce(
      new Promise<LlamaCppStatus>((resolve) => {
        finish = resolve;
      }),
    );
    render(page === "models" ? <LocalModels /> : <RuntimePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Unload" }));
    await act(async () => api.onLlamaCppStatus.mock.calls[0]![0](ready));
    await act(async () => finish(status));
    expect(screen.getByRole("button", { name: "Unload" })).toBeEnabled();
    if (page === "models") expect(screen.getByText("resident")).toBeInTheDocument();
    else expect(screen.getByText("ready")).toBeInTheDocument();
  },
);

it("preserves independent runtime status when another native probe rejects", async () => {
  api.probeHardware.mockRejectedValueOnce(new Error("Hardware unavailable"));
  render(<RuntimePage />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled());
  expect(document.querySelector('[data-runtime-state="running"]')).toBeInTheDocument();
});

it("keeps a runtime restart event when an older startup snapshot arrives late", async () => {
  let finish!: (value: RuntimeStatus) => void;
  api.agentRuntimeStatus.mockReturnValueOnce(
    new Promise<RuntimeStatus>((resolve) => {
      finish = resolve;
    }),
  );
  render(<RuntimePage />);
  await act(async () =>
    api.onRuntimeStatus.mock.calls[0]![0]({ ...runtime, status: "starting", running: false }),
  );
  expect(document.querySelector('[data-runtime-state="starting"]')).toBeInTheDocument();
  await act(async () => finish(runtime));
  expect(document.querySelector('[data-runtime-state="starting"]')).toBeInTheDocument();
});

it("shows a rejected runtime restart and allows an explicit retry", async () => {
  api.runtimeRestart.mockRejectedValueOnce(new Error("Supervisor could not restart"));
  render(<RuntimePage />);
  const restart = screen.getByRole("button", { name: "Restart" });
  await waitFor(() => expect(restart).toBeEnabled());
  fireEvent.click(restart);
  expect(await screen.findByRole("alert", { name: "Runtime restart failure" })).toHaveTextContent(
    "Supervisor could not restart",
  );
  await waitFor(() => expect(restart).toBeEnabled());
  expect(api.runtimeRestart).toHaveBeenCalledOnce();
});

it("disables runtime restart when desktop status is unavailable", async () => {
  api.agentRuntimeStatus.mockResolvedValueOnce(null);
  render(<RuntimePage />);
  await waitFor(() => expect(api.agentRuntimeStatus).toHaveBeenCalledOnce());
  expect(screen.getByRole("button", { name: "Restart" })).toBeDisabled();
  expect(document.querySelector('[data-runtime-state="unavailable"]')).toBeInTheDocument();
  expect(api.runtimeRestart).not.toHaveBeenCalled();
});
