/**
 * Settings → Hardware's MoE expert-placement control.
 *
 * The control that only exists for a Mixture-of-Experts model, and the reason it needs a test rather
 * than a preview check: it is gated on `gguf_metadata`, a Tauri command, so the browser preview always
 * takes the "no header" path and can never show the populated one.
 *
 * The numbers are Mellum2-12B-A2.5B-Thinking.Q4_K_M as its header actually reads on the machine this
 * was written on — 28 blocks, 64 experts, 8 routed per token — and Qwen3.8-27B (qwen35, 65 blocks, no
 * experts) as the dense counter-case.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gguf = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri-bridge")>()),
  ggufMetadata: gguf,
  llamacppDevices: vi.fn(() => Promise.resolve([])),
  probeHardware: vi.fn(() => Promise.resolve(null)),
}));

import { loadLocalModels, saveLocalModels } from "@/lib/local-models";

import { HardwarePage } from "../pages/HardwarePage";

const MOE = {
  architecture: "mellum",
  block_count: 28,
  expert_count: 64,
  expert_used_count: 8,
};
const DENSE = {
  architecture: "qwen35",
  block_count: 65,
  expert_count: null,
  expert_used_count: null,
};

const seed = (patch: Record<string, unknown> = {}) => {
  saveLocalModels([
    {
      id: "local:mellum",
      name: "Mellum2-12B-A2.5B-Thinking.Q4_K_M",
      path: "/models/Mellum2-12B-A2.5B-Thinking.Q4_K_M.gguf",
      n_gpu_layers: 99,
      ...patch,
    },
  ]);
};

const slider = () => screen.getByRole("slider", { name: "MoE expert layers in system RAM" });

beforeEach(() => {
  gguf.mockReset();
  gguf.mockResolvedValue(MOE);
  seed();
});

describe("MoE expert placement (P0 · --n-cpu-moe)", () => {
  it("offers the control for a Mixture-of-Experts model, naming the routed fraction", async () => {
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText("Keep MoE experts in system RAM")).toBeTruthy();
    });
    // The routed fraction is why the trade is cheap: most of the weights, a small share of the work.
    expect(screen.getByText(/8 of 64 experts run per token/)).toBeTruthy();
    // Off by default — llama.cpp's own default is every expert on the accelerator.
    expect(screen.getByText("off")).toBeTruthy();
    expect(loadLocalModels()[0]?.n_cpu_moe).toBeUndefined();
  });

  it("hides the control entirely for a dense model", async () => {
    // Absent, not disabled: a dense model has no expert tensors, so there is nothing to act on.
    gguf.mockResolvedValue(DENSE);
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText("Model execution")).toBeTruthy();
    });
    expect(screen.queryByText("Keep MoE experts in system RAM")).toBeNull();
  });

  it("hides the control when the header could not be read", async () => {
    // The browser preview and an unparseable file both land here.
    gguf.mockResolvedValue(null);
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText("Model execution")).toBeTruthy();
    });
    expect(screen.queryByText("Keep MoE experts in system RAM")).toBeNull();
  });

  it("writes a layer count, and the ceiling is the model's own depth", async () => {
    render(<HardwarePage />);
    await waitFor(() => {
      expect(slider()).toBeTruthy();
    });
    // 28 blocks → the slider tops out there, because `--n-cpu-moe 28` is what `--cpu-moe` expands to.
    // No sentinel value stands in for "all of them". Read off the native range input's own
    // attributes: `Slider` is an `input[type=range]`, so min/max are the platform's, not ARIA copies.
    expect(slider().getAttribute("max")).toBe("28");
    expect(slider().getAttribute("min")).toBe("0");

    fireEvent.change(slider(), { target: { value: "12" } });
    await waitFor(() => {
      expect(loadLocalModels()[0]?.n_cpu_moe).toBe(12);
    });
  });

  it("says which layers are hosted once some are", async () => {
    seed({ n_cpu_moe: 28 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText(/Every layer's experts are in system RAM/)).toBeTruthy();
    });
    // The exact flag, because it is what reaches llama-server.
    expect(screen.getByText(/--n-cpu-moe 28/)).toBeTruthy();
    expect(screen.getByText("28 / 28 layers")).toBeTruthy();
  });

  it("reports a partial split as a fraction of the model", async () => {
    seed({ n_cpu_moe: 14 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText(/first 14 of 28 layers/)).toBeTruthy();
    });
    expect(screen.getByText("14 / 28 layers")).toBeTruthy();
  });

  it("has nothing to place in CPU mode", async () => {
    // n_gpu_layers 0 → `--device none`; nothing is on the card, so no placement exists to choose.
    seed({ n_gpu_layers: 0, n_cpu_moe: 14 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText(/no placement to choose/)).toBeTruthy();
    });
    expect(screen.queryByRole("slider", { name: "MoE expert layers in system RAM" })).toBeNull();
  });

  it("clamps a stored count above the model's depth", async () => {
    // A model swapped for a shallower one leaves a count no layer answers to.
    seed({ n_cpu_moe: 999 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText("28 / 28 layers")).toBeTruthy();
    });
  });

  it("re-reads the header only when the file changes", async () => {
    render(<HardwarePage />);
    await waitFor(() => {
      expect(slider()).toBeTruthy();
    });
    const callsAfterMount = gguf.mock.calls.length;
    // Dragging the slider must not re-read a 9 GB model's header.
    fireEvent.change(slider(), { target: { value: "7" } });
    await waitFor(() => {
      expect(loadLocalModels()[0]?.n_cpu_moe).toBe(7);
    });
    expect(gguf.mock.calls.length).toBe(callsAfterMount);
  });
});

describe("GPU layer limit uses the model's real depth (P1 · block_count)", () => {
  const gpuSlider = () => screen.getByRole("slider", { name: "GPU offload layers" });

  it("caps the slider at the model's block count, not a constant", async () => {
    // 28 blocks. The slider used to run to 98, so three of every four stops were the same "all of
    // them" and nothing showed that 14 was already half the model.
    seed({ n_gpu_layers: 14 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(gpuSlider().getAttribute("max")).toBe("28");
    });
    expect(screen.getByText("14 of 28 layers")).toBeTruthy();
    expect(screen.getByText(/about 50 % of the weights/)).toBeTruthy();
  });

  it("names the real depth behind llama.cpp's 99 in GPU-first mode", async () => {
    seed({ n_gpu_layers: 99 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText(/28-block model means 28/)).toBeTruthy();
    });
    // The stored value stays 99 — that is llama.cpp's own "all" sentinel and what reaches `-ngl`.
    expect(loadLocalModels()[0]?.n_gpu_layers).toBe(99);
  });

  it("falls back to 98 and says so when the header could not be read", async () => {
    gguf.mockResolvedValue(null);
    seed({ n_gpu_layers: 40 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(gpuSlider().getAttribute("max")).toBe("98");
    });
    expect(screen.getByText(/depth could not be read from its header/)).toBeTruthy();
    expect(screen.getByText("40 layers")).toBeTruthy();
  });

  it("clamps a stored count deeper than the model", async () => {
    // A record carried over from a deeper model: 60 layers on a 28-block file.
    seed({ n_gpu_layers: 60 });
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText("28 of 28 layers")).toBeTruthy();
    });
  });
});
