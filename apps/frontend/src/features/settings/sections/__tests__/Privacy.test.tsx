import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const bridge = vi.hoisted(() => ({
  offlineStatus: vi.fn(),
  offlineSet: vi.fn(),
}));

vi.mock("@/lib/tauri-bridge", () => ({
  desktopConfigGet: vi.fn(async () => ({
    workspace_root: "/w",
    first_run_done: true,
    telemetry_opt_in: false,
    legacy_imported: false,
  })),
  desktopConfigSet: vi.fn(async (config) => config),
  telemetryStats: vi.fn(async () => ({ opted_in: false, events: 0, bytes: 0, path: "" })),
  telemetryClear: vi.fn(async () => undefined),
  offlineStatus: bridge.offlineStatus,
  offlineSet: bridge.offlineSet,
}));

import { PrivacySection } from "../Privacy";

afterEach(cleanup);

beforeEach(() => {
  bridge.offlineStatus.mockReset();
  bridge.offlineSet.mockReset();
});

describe("Settings → Privacy effective offline policy (ui-rebuild UR8.4, UR8.7, UR8.8)", () => {
  it("shows the effective allow-list and blocked categories", async () => {
    bridge.offlineStatus.mockResolvedValue({
      enabled: true,
      enforced_by_env: false,
      allow_list: ["127.0.0.1", "localhost", "configured local model endpoint"],
      blocked_categories: ["model catalog", "cloud providers", "MCP", "updater", "web search"],
    });

    render(<PrivacySection />);

    expect(await screen.findByText("configured local model endpoint")).toBeInTheDocument();
    expect(screen.getByText("cloud providers")).toBeInTheDocument();
    expect(screen.getByLabelText("Enforced offline mode")).toBeChecked();
    expect(document.querySelector('[data-zoc-offline-policy="offline"]')).not.toBeNull();
  });

  it("locks the toggle and names environment enforcement", async () => {
    bridge.offlineStatus.mockResolvedValue({
      enabled: true,
      enforced_by_env: true,
      allow_list: ["127.0.0.1"],
      blocked_categories: ["all non-loopback destinations"],
    });

    render(<PrivacySection />);

    expect(await screen.findByText(/required by the environment/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Enforced offline mode")).toBeDisabled();
    expect(document.querySelector('[data-zoc-offline-policy="environment"]')).not.toBeNull();
  });

  it("applies a user toggle immediately and renders the returned effective policy", async () => {
    bridge.offlineStatus.mockResolvedValue({
      enabled: false,
      enforced_by_env: false,
      allow_list: ["127.0.0.1"],
      blocked_categories: [],
    });
    bridge.offlineSet.mockResolvedValue({
      enabled: true,
      enforced_by_env: false,
      allow_list: ["127.0.0.1"],
      blocked_categories: ["cloud providers"],
    });

    render(<PrivacySection />);
    const toggle = await screen.findByLabelText("Enforced offline mode");
    fireEvent.click(toggle);

    await waitFor(() => expect(bridge.offlineSet).toHaveBeenCalledWith(true));
    expect(await screen.findByText("cloud providers")).toBeInTheDocument();
    expect(document.querySelector('[data-zoc-offline-policy="offline"]')).not.toBeNull();
  });
});
