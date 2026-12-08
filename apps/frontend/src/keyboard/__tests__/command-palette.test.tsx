import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CapabilitySnapshot } from "@/features/capabilities";

const bridge = vi.hoisted(() => ({
  fsSearch: vi.fn(async () => ({ files: [], total: 0, truncated: false })),
  fsSearchPaths: vi.fn(async () => ({
    workspace_root: "/w",
    files: ["/w/needle.ts"],
    truncated: false,
  })),
}));
vi.mock("@/lib/tauri-bridge", () => bridge);

import { patchWorkingPage, resetWorkingPage } from "@/screens/working-page-store";
import { CommandPalette } from "../CommandPalette";

const runtimeReady: CapabilitySnapshot = {
  services: {
    runtime: { status: "ready", verifiedBy: "runtime response", supportedActions: ["chat.submit"] },
  },
};

async function openPalette() {
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  return screen.findByRole("dialog", { name: "Command palette" });
}

beforeEach(() => {
  bridge.fsSearch.mockClear();
  bridge.fsSearchPaths.mockClear();
  resetWorkingPage();
  window.location.hash = "";
});

describe("command palette capability bindings", () => {
  it("disables an unmounted action, gives its reason, and keeps the palette open", async () => {
    render(<CommandPalette />);
    await openPalette();
    const row = screen.getByRole("option", { name: /Send the message/u });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent("This action is not connected to the current view.");
    fireEvent.click(row);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("does not enable a connected chat handler without service verification", async () => {
    const submit = vi.fn();
    render(<CommandPalette handlers={{ "chat.submit": submit }} />);
    await openPalette();
    const row = screen.getByRole("option", { name: /Send the message/u });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent("The required service has not been checked.");
    fireEvent.click(row);
    expect(submit).not.toHaveBeenCalled();
  });

  it("runs the canonical mounted chat action and closes only after success", async () => {
    const submit = vi.fn();
    render(<CommandPalette handlers={{ "chat.submit": submit }} capabilities={runtimeReady} />);
    await openPalette();
    const row = screen.getByRole("option", { name: /Send the message/u });
    expect(row).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(row);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("updates action availability when the service disconnects", async () => {
    const submit = vi.fn();
    const view = render(
      <CommandPalette handlers={{ "chat.submit": submit }} capabilities={runtimeReady} />,
    );
    await openPalette();
    view.rerender(
      <CommandPalette
        handlers={{ "chat.submit": submit }}
        capabilities={{
          services: { runtime: { status: "unavailable", reason: "Agent service disconnected." } },
        }}
      />,
    );
    const row = screen.getByRole("option", { name: /Send the message/u });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent("Agent service disconnected.");
    fireEvent.click(row);
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps a failed action reviewable with its error", async () => {
    render(
      <CommandPalette
        handlers={{
          "workspace.switch": async () => {
            throw new Error("Workspace could not be opened.");
          },
        }}
      />,
    );
    await openPalette();
    fireEvent.click(screen.getByRole("option", { name: /Switch workspace/u }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Workspace could not be opened.");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("does not search workspace files before the filesystem service is verified", async () => {
    render(<CommandPalette />);
    await openPalette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(bridge.fsSearch).not.toHaveBeenCalled();
  });
});

it("finds filenames through the verified path-search service and opens the actual file", async () => {
  patchWorkingPage({ workspaceRoot: "/w" });
  render(<CommandPalette />);
  await openPalette();
  fireEvent.change(screen.getByPlaceholderText("Search screens, settings, files and shortcuts"), {
    target: { value: "needle" },
  });
  const file = await screen.findByRole("option", { name: "/w/needle.ts" });
  expect(file).toHaveAttribute("aria-disabled", "false");
  expect(bridge.fsSearchPaths).toHaveBeenCalledWith(
    expect.objectContaining({ query: "needle" }),
    "/w",
  );
  expect(bridge.fsSearch).not.toHaveBeenCalled();
});
