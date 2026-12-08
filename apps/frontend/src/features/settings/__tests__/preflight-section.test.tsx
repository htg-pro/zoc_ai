/**
 * Settings → Runtime's preflight section — P3 item 18, the renderer half.
 *
 * The judgement is Rust's (`preflight.rs` decides pass/warn/fail and owns the thresholds); what this
 * asserts is the part a Rust test cannot see: that every row the report carries reaches the page, that a
 * remedy is shown beside the finding rather than swallowed, and that Re-check reads the machine again
 * instead of re-rendering the mount-time answer — which is the whole point of the button, because the
 * two conditions most worth catching (a deleted engine build, a disk that filled up) happen after
 * launch.
 *
 * Feature: zoc-agent-chat-rebuild, P3 item 18 (R11.3, R13.6).
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const preflight = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri-bridge")>()),
  preflight,
  probeHardware: vi.fn(() => Promise.resolve(null)),
  llamacppStatus: vi.fn(() => Promise.resolve(null)),
  agentRuntimeStatus: vi.fn(() => Promise.resolve(null)),
  onLlamaCppStatus: vi.fn(() => Promise.resolve(() => undefined)),
  onRuntimeStatus: vi.fn(() => Promise.resolve(() => undefined)),
}));

import type { PreflightReport } from "@/lib/tauri-bridge";

import { RuntimePage } from "../pages/RuntimePage";

const FAILING: PreflightReport = {
  ready: false,
  at: "2026-08-31T00:00:00Z",
  checks: [
    {
      id: "engine",
      name: "Inference engine",
      outcome: "fail",
      detail: "No llama.cpp server was found.",
      remedy: "Install a build from Settings → Runtime.",
    },
    {
      id: "disk",
      name: "Disk space",
      outcome: "warn",
      detail: "6.0 GB free where application data lives.",
      remedy: null,
    },
  ],
};

const HEALTHY: PreflightReport = {
  ready: true,
  at: "2026-08-31T00:01:00Z",
  checks: [
    {
      id: "engine",
      name: "Inference engine",
      outcome: "pass",
      detail: "/opt/zoc/llama-server (bundled with the app)",
      remedy: null,
    },
  ],
};

beforeEach(() => {
  preflight.mockReset();
  preflight.mockResolvedValue(FAILING);
});

it("renders every check with its finding and its remedy", async () => {
  render(<RuntimePage />);
  await waitFor(() => {
    expect(screen.getByText("Inference engine")).toBeTruthy();
  });
  expect(screen.getByText("Disk space")).toBeTruthy();
  // The remedy sits with the finding: a row that says what is wrong and not what to do about it is the
  // failure mode this section exists to avoid.
  expect(
    screen.getByText(/No llama\.cpp server was found\. Install a build from Settings → Runtime\./),
  ).toBeTruthy();
  expect(screen.getByText(/Something this app needs is missing/)).toBeTruthy();
});

it("re-reads the machine when Re-check is pressed", async () => {
  render(<RuntimePage />);
  await waitFor(() => {
    expect(screen.getByText("Disk space")).toBeTruthy();
  });
  preflight.mockResolvedValue(HEALTHY);
  fireEvent.click(screen.getByRole("button", { name: /Re-check/ }));

  await waitFor(() => {
    // The warning row is gone because the *machine* answered differently, not because the page
    // re-rendered its first answer.
    expect(screen.queryByText("Disk space")).toBeNull();
  });
  expect(preflight).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/Everything this app needs/)).toBeTruthy();
});

it("clears an old passing verdict when Re-check rejects and allows explicit retry", async () => {
  preflight.mockResolvedValueOnce(HEALTHY);
  render(<RuntimePage />);
  await screen.findByText(/Everything this app needs/);
  preflight.mockRejectedValueOnce(new Error("Could not inspect engine files"));
  fireEvent.click(screen.getByRole("button", { name: "Re-check" }));
  expect(await screen.findByRole("alert", { name: "Preflight check failure" })).toHaveTextContent(
    "Could not inspect engine files",
  );
  expect(screen.queryByText(/Everything this app needs/)).not.toBeInTheDocument();
  const retry = screen.getByRole("button", { name: "Re-check" });
  expect(retry).toBeEnabled();
  preflight.mockResolvedValueOnce(HEALTHY);
  fireEvent.click(retry);
  await screen.findByText(/Everything this app needs/);
  expect(screen.queryByRole("alert", { name: "Preflight check failure" })).not.toBeInTheDocument();
  expect(preflight).toHaveBeenCalledTimes(3);
});

it("shows a rejected startup preflight with an explicit retry action", async () => {
  preflight.mockRejectedValueOnce(new Error("Desktop preflight is unavailable"));
  render(<RuntimePage />);
  expect(await screen.findByRole("alert", { name: "Preflight check failure" })).toHaveTextContent(
    "Desktop preflight is unavailable",
  );
  expect(screen.getByRole("button", { name: "Re-check" })).toBeEnabled();
});

it("draws nothing at all outside the desktop shell", async () => {
  // `null` is what every probe answers in a browser preview, and an invented report would be worse
  // than none: there is no engine to resolve and no home directory to write.
  preflight.mockResolvedValue(null);
  render(<RuntimePage />);
  await waitFor(() => {
    expect(screen.queryByText("Preflight")).toBeNull();
  });
});
