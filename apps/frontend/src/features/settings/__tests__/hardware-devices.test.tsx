/**
 * Settings → Hardware's per-device offload toggles — the wiring, not the arithmetic.
 *
 * The arithmetic is `lib/__tests__/model-devices.test.ts`. This asserts the part that a pure test
 * cannot: that the engine's own device list reaches the rows, that flipping a switch writes
 * `LocalModel.devices` — the value `llama_server.rs` passes as `--device` — and that the last enabled
 * device cannot be switched off. The machine modelled here is the one that motivated the feature: a
 * 512 MB integrated GPU at device 0 beside a 12 GB discrete card at device 1, where llama.cpp's
 * default of "every device" is the wrong answer — so the default here is the *narrowed* one, and these
 * tests are what keep the toggles saying the same thing the next load will do.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const devices = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri-bridge")>()),
  llamacppDevices: devices,
  probeHardware: vi.fn(() => Promise.resolve(null)),
}));

import { loadLocalModels, saveLocalModels } from "@/lib/local-models";

import { HardwarePage } from "../pages/HardwarePage";

const IGPU = { name: "Vulkan0", description: "AMD Radeon Graphics", total_mib: 512, free_mib: 480 };
const DGPU = {
  name: "Vulkan1",
  description: "AMD Radeon RX 7800 XT",
  total_mib: 12288,
  free_mib: 12000,
};

beforeEach(() => {
  devices.mockReset();
  devices.mockResolvedValue([IGPU, DGPU]);
  // `saveLocalModels` replaces the module's cached snapshot, which is what `loadLocalModels` reads —
  // so this both seeds and resets. No `localStorage.clear()`: vitest's `localStorage` is not a real
  // `Storage` (see `lib/settings.ts`), and `local-models.ts` already falls back to the cache for it.
  saveLocalModels([
    {
      id: "local:gemma",
      name: "gemma-4-e2b-it.Q8_0",
      path: "/models/gemma-4-e2b-it.Q8_0.gguf",
      n_gpu_layers: 99,
    },
  ]);
});

const toggle = (name: string) => screen.getByRole("switch", { name: `Offload to ${name}` });

describe("per-device offload (§5.10)", () => {
  it("lists what the engine reports, not what the DRM probe found", async () => {
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText(/Vulkan1 · AMD Radeon RX 7800 XT/)).toBeTruthy();
    });
    expect(screen.getByText(/Vulkan0 · AMD Radeon Graphics/)).toBeTruthy();
  });

  it("an unconfigured model starts on the discrete card only, which is what the load will do", async () => {
    // Not "every device". llama.cpp's own default is both, and that is the bug: a share of the weights
    // lands on a 512 MB card. `default_devices` in llama_server.rs narrows it, and the toggles have to
    // show the same thing or they are lying about what the next load does.
    render(<HardwarePage />);
    await waitFor(() => {
      expect(toggle("Vulkan1").getAttribute("data-state")).toBe("checked");
    });
    expect(toggle("Vulkan0").getAttribute("data-state")).toBe("unchecked");
    // Nothing is stored: `undefined` *is* the narrowed default, not "every device".
    expect(loadLocalModels()[0]?.devices).toBeUndefined();
    expect(screen.getByText(/Vulkan0 is off by default/)).toBeTruthy();
  });

  it("turning the integrated GPU on stores it explicitly, and off again clears the override", async () => {
    render(<HardwarePage />);
    await waitFor(() => {
      expect(toggle("Vulkan0")).toBeTruthy();
    });
    fireEvent.click(toggle("Vulkan0"));
    // The exact string `--device` is given: this is the field the load reads, not a display flag. It
    // must be explicit — collapsing "both on" to `undefined` would mean the default, which excludes the
    // card the user just asked for.
    expect(loadLocalModels()[0]?.devices).toBe("Vulkan0,Vulkan1");
    await waitFor(() => {
      expect(toggle("Vulkan0").getAttribute("data-state")).toBe("checked");
    });
    fireEvent.click(toggle("Vulkan0"));
    expect(loadLocalModels()[0]?.devices).toBeUndefined();
  });

  it("will not let the last device be switched off", async () => {
    render(<HardwarePage />);
    // The discrete card is the only one enabled by default, so it is already the last one — no click
    // needed to reach the state the guard is about.
    await waitFor(() => {
      expect(toggle("Vulkan1").hasAttribute("disabled")).toBe(true);
    });
    fireEvent.click(toggle("Vulkan1"));
    // CPU-only is the execution mode above, which is `--device none`; an empty list is not a thing
    // llama.cpp accepts, so the remaining switch is disabled rather than silently ignored.
    expect(loadLocalModels()[0]?.devices).toBeUndefined();
  });

  it("a build with no GPU backend names the install as the missing step", async () => {
    devices.mockResolvedValue([]);
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText(/reports no GPU devices/)).toBeTruthy();
    });
    expect(screen.getByText(/Settings → Runtime/)).toBeTruthy();
  });

  it("a failed probe says so rather than reporting no devices", async () => {
    devices.mockRejectedValue(new Error("the selected engine is no longer on disk"));
    render(<HardwarePage />);
    await waitFor(() => {
      expect(screen.getByText("the selected engine is no longer on disk")).toBeTruthy();
    });
  });
});
