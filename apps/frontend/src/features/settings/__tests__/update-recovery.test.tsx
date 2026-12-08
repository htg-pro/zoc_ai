import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import type { DesktopUpdaterStatus } from "@/lib/tauri-bridge";

const native = vi.hoisted(() => ({
  updaterStatus: vi.fn<() => Promise<DesktopUpdaterStatus>>(),
  updaterAcknowledgeRecovery: vi.fn(),
  updaterCheck: vi.fn(),
  updaterInstall: vi.fn(),
}));
const relaunch = vi.hoisted(() => vi.fn());
const catalog = vi.hoisted(() => ({
  diskUsage: vi.fn(async () => 1024),
  formatBytes: vi.fn(() => "1 KiB"),
  deleteWeights: vi.fn(),
}));
vi.mock("@/lib/tauri-bridge", async (original) => ({
  ...(await original<typeof import("@/lib/tauri-bridge")>()),
  ...native,
  isTauri: () => true,
}));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch }));
vi.mock("@/lib/model-catalog", () => catalog);
vi.mock("@/screens/working-page-store", () => ({ useWorkingPage: () => ({ workspaceRoot: null }) }));
vi.mock("@/screens/working-page-actions", () => ({ chooseWorkspace: vi.fn() }));

import { GeneralPage } from "../pages/GeneralPage";
import { UpdateBuildRow } from "../pages/UpdateBuildRow";
import { routeForSettings } from "../settingsNav";

const READY: DesktopUpdaterStatus = { available: true, reason: null, recovery: null };
const INTERRUPTED: DesktopUpdaterStatus = {
  available: false,
  reason: "Check the system package manager.",
  recovery: { kind: "reviewRequired", id: "recover-1", version: "1.1.0" },
};

beforeEach(() => {
  vi.resetAllMocks();
  native.updaterStatus.mockResolvedValue(READY);
  catalog.diskUsage.mockResolvedValue(1024);
  catalog.formatBytes.mockReturnValue("1 KiB");
});

it("requires an explicit local acknowledgement before making update checks available again", async () => {
  native.updaterStatus.mockResolvedValueOnce(INTERRUPTED);
  render(<UpdateBuildRow />);

  const ack = await screen.findByRole("button", { name: "I checked the package manager" });
  expect(screen.getByText(/wait for any installer to finish/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Install and relaunch" })).not.toBeInTheDocument();
  expect(native.updaterAcknowledgeRecovery).not.toHaveBeenCalled();

  fireEvent.click(ack);
  await waitFor(() => expect(screen.getByRole("button", { name: "Check for updates" })).toBeEnabled());
  expect(native.updaterAcknowledgeRecovery).toHaveBeenCalledWith("recover-1");
  expect(native.updaterCheck).not.toHaveBeenCalled();
  expect(native.updaterInstall).not.toHaveBeenCalled();
});

it("keeps an interrupted attempt visible when recording acknowledgement fails", async () => {
  native.updaterStatus.mockResolvedValue(INTERRUPTED);
  native.updaterAcknowledgeRecovery.mockRejectedValue("Could not save update recovery");
  render(<UpdateBuildRow />);

  fireEvent.click(await screen.findByRole("button", { name: "I checked the package manager" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save update recovery");
  await waitFor(() => expect(screen.getByRole("button", { name: "I checked the package manager" })).toBeEnabled());
  expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
});

it("offers a restart after a verified install and refreshes without dispatching the installer", async () => {
  native.updaterStatus.mockResolvedValueOnce({
    available: false,
    reason: "Restart Zoc AI to finish the update.",
    recovery: { kind: "restartRequired", version: "1.1.0" },
  });
  native.updaterStatus.mockResolvedValue({
    ...READY,
    recovery: { kind: "installed", version: "1.1.0" },
  });
  render(<UpdateBuildRow />);

  fireEvent.click(await screen.findByRole("button", { name: "Restart Zoc AI" }));
  expect(await screen.findByText("Running the installed update 1.1.0.")).toBeInTheDocument();
  expect(relaunch).toHaveBeenCalledTimes(1);
  expect(native.updaterInstall).not.toHaveBeenCalled();
});

it("installs the specific selected version and reports a failed installer with recovery", async () => {
  native.updaterCheck.mockResolvedValue({
    checkId: "checked-release",
    version: "1.1.0",
    currentVersion: "1.0.0",
    notes: null,
    date: null,
  });
  native.updaterInstall.mockImplementationOnce(() => {
    native.updaterStatus.mockResolvedValue(INTERRUPTED);
    return Promise.reject("The system package installer did not complete successfully.");
  });
  render(<UpdateBuildRow />);
  const check = screen.getByRole("button", { name: "Check for updates" });
  await waitFor(() => expect(check).toBeEnabled());
  fireEvent.click(check);

  fireEvent.click(await screen.findByRole("button", { name: "Install and relaunch" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("did not complete successfully");
  expect(await screen.findByRole("button", { name: "I checked the package manager" })).toBeEnabled();
  expect(native.updaterInstall).toHaveBeenCalledTimes(1);
  expect(native.updaterInstall).toHaveBeenCalledWith("checked-release");
  expect(relaunch).not.toHaveBeenCalled();
});

it("identifies a signed update qualification build", async () => {
  native.updaterStatus.mockResolvedValue({ ...READY, qualification: true });
  render(<UpdateBuildRow />);
  expect(await screen.findByText(/signed update qualification/i)).toBeInTheDocument();
});

it("shows model download usage and opens model management without deleting weights", async () => {
  render(<GeneralPage />);
  expect(await screen.findByText("1 KiB")).toBeInTheDocument();
  expect(catalog.formatBytes).toHaveBeenCalledWith(1024);
  try {
    fireEvent.click(screen.getByRole("button", { name: "Manage models" }));
    expect(window.location.hash).toBe(`#${routeForSettings("model-defaults")}`);
    expect(catalog.deleteWeights).not.toHaveBeenCalled();
  } finally {
    window.location.hash = "";
  }
});
