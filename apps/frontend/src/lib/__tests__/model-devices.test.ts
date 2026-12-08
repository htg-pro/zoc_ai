/**
 * Which accelerators a local model offloads to — the `--device` list Settings → Hardware writes.
 *
 * The case that matters is the machine this was written against: an integrated GPU (512 MB) at
 * device 0 beside a discrete one (12 GB) at device 1. llama.cpp's own default is *both*, so `-ngl 99`
 * splits layers onto the iGPU and the load either fails on its VRAM or crawls — which is why "no list"
 * no longer means "every device" on either side of the bridge. `defaultDeviceNames` here and
 * `default_devices` in `apps/desktop/src/llama_server.rs` are the same rule, and these assert the
 * renderer's half.
 */

import { describe, expect, it } from "vitest";

import {
  defaultDeviceNames,
  deviceEnabled,
  devicesAfterToggle,
  enabledDeviceNames,
} from "@/lib/local-models";

const IGPU = { name: "Vulkan0", total_mib: 512 };
const DGPU = { name: "Vulkan1", total_mib: 12288 };
/** The machine this feature exists for: a 512 MB iGPU first, the card the user bought second. */
const MIXED = [IGPU, DGPU];

describe("defaultDeviceNames", () => {
  it("drops a card too small to hold a share of the weights", () => {
    expect(defaultDeviceNames(MIXED)).toEqual(["Vulkan1"]);
  });

  it("keeps every card on a genuine multi-card rig", () => {
    // Two real cards within a factor of two: nothing to narrow.
    expect(
      defaultDeviceNames([
        { name: "ROCm0", total_mib: 24576 },
        { name: "ROCm1", total_mib: 12288 },
      ]),
    ).toEqual(["ROCm0", "ROCm1"]);
    expect(defaultDeviceNames([DGPU])).toEqual(["Vulkan1"]);
    expect(defaultDeviceNames([])).toEqual([]);
  });

  it("keeps a card whose memory it could not read", () => {
    // Dropping a working GPU over a missing byte count is the opposite of the point.
    expect(
      defaultDeviceNames([IGPU, { name: "Vulkan1", total_mib: null }, { name: "Vulkan2", total_mib: 12288 }]),
    ).toEqual(["Vulkan1", "Vulkan2"]);
    // Nothing measurable at all: no basis to narrow, so every card stands.
    expect(
      defaultDeviceNames([
        { name: "Vulkan0", total_mib: null },
        { name: "Vulkan1", total_mib: null },
      ]),
    ).toEqual(["Vulkan0", "Vulkan1"]);
  });
});

describe("deviceEnabled", () => {
  it("shows an unconfigured model on the cards the load will actually use", () => {
    // Not "every device": the iGPU starts off, because that is what `--device` will say.
    expect(deviceEnabled(undefined, MIXED, "Vulkan0")).toBe(false);
    expect(deviceEnabled(undefined, MIXED, "Vulkan1")).toBe(true);
  });

  it("reads a configured list, whitespace and all", () => {
    expect(deviceEnabled("Vulkan1", MIXED, "Vulkan1")).toBe(true);
    expect(deviceEnabled("Vulkan1", MIXED, "Vulkan0")).toBe(false);
    expect(deviceEnabled(" Vulkan0 , Vulkan1 ", MIXED, "Vulkan0")).toBe(true);
  });

  it("leaves a wholly stale list alone rather than silently defaulting", () => {
    // A build swapped from ROCm to Vulkan renames every device. The recorded ceiling on
    // `LocalModel.devices` is that the list stands until a toggle rewrites it.
    expect(enabledDeviceNames("ROCm0,ROCm1", MIXED)).toEqual(["ROCm0", "ROCm1"]);
  });
});

describe("devicesAfterToggle", () => {
  it("turning the iGPU off is already the default, so nothing is stored", () => {
    expect(devicesAfterToggle(undefined, MIXED, "Vulkan0", false)).toBeUndefined();
  });

  it("turning the iGPU on stores it explicitly, overriding the default", () => {
    // The bug this guards: collapsing "everything on" to `undefined` would mean the default, which
    // excludes the very card the user just asked for.
    expect(devicesAfterToggle(undefined, MIXED, "Vulkan0", true)).toBe("Vulkan0,Vulkan1");
  });

  it("returning to the default clears the override", () => {
    expect(devicesAfterToggle("Vulkan0,Vulkan1", MIXED, "Vulkan0", false)).toBeUndefined();
  });

  it("refuses to leave a model with no accelerator", () => {
    // CPU mode (n_gpu_layers 0 → --device none) is how that is spelled, not an empty list.
    expect(devicesAfterToggle("Vulkan1", MIXED, "Vulkan1", false)).toBe("Vulkan1");
  });

  it("keeps the engine's own order, whichever device was clicked", () => {
    const three = [IGPU, DGPU, { name: "Vulkan2", total_mib: 12288 }];
    expect(devicesAfterToggle("Vulkan1", three, "Vulkan0", true)).toBe("Vulkan0,Vulkan1");
  });

  it("drops a device the current engine no longer enumerates", () => {
    // A stale name has to fall out of the list rather than be passed to `--device` and rejected at
    // spawn. What remains here is exactly the default, so nothing is stored.
    expect(devicesAfterToggle("ROCm0,Vulkan1", MIXED, "Vulkan0", false)).toBeUndefined();
  });

  it("clears a wholly stale list the moment a real device is turned on", () => {
    expect(devicesAfterToggle("ROCm0,ROCm1", MIXED, "Vulkan1", false)).toBe("ROCm0,ROCm1");
    // Turning the discrete card on leaves exactly the default, so the override is cleared rather than
    // written out — `undefined` here already resolves to `["Vulkan1"]`.
    expect(devicesAfterToggle("ROCm0,ROCm1", MIXED, "Vulkan1", true)).toBeUndefined();
    expect(enabledDeviceNames(undefined, MIXED)).toEqual(["Vulkan1"]);
  });
});
