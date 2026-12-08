/**
 * Settings → Remote — P4 item 24, the renderer half.
 *
 * `share.rs` owns the posture and has its own tests; what only this page can get wrong is the part a
 * user acts on: the link they copy has to carry the token, stopping has to actually reach the command,
 * and a session with no runs has to explain itself rather than showing a dead button. The last one is
 * why the page exists at all — the transport was built, tested and unreachable, and a control nobody can
 * find is the same as no control.
 *
 * Feature: zoc-agent-chat-rebuild, P4 item 24 (R14.10).
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const shareSession = vi.hoisted(() => vi.fn());
const shareSessionStop = vi.hoisted(() => vi.fn());
const shareSessionStatus = vi.hoisted(() => vi.fn());
const useAgentChat = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri-bridge")>()),
  shareSession,
  shareSessionStop,
  shareSessionStatus,
}));
vi.mock("@/screens/agent-chat-store", () => ({ useAgentChat }));

import { viewerUrl } from "@/lib/share-link";

import { RemotePage } from "../pages/RemotePage";

const SHARE = {
  url: "http://192.168.1.20:7431",
  token: "0123456789abcdef",
  run_id: "run_42",
  port: 7431,
  lan_ip: "192.168.1.20",
  viewers: 2,
};

beforeEach(() => {
  shareSession.mockReset();
  shareSessionStop.mockReset().mockResolvedValue(undefined);
  shareSessionStatus.mockReset().mockResolvedValue(null);
  useAgentChat.mockReturnValue({ turns: [{ id: "t1", prompt: "go", runId: "run_42", events: [] }] });
});

it("carries the token and the run in the viewer link", () => {
  // The whole point of the copy button: a link without the token loads the bundle and no data, which
  // looks like a broken share rather than an unauthenticated one.
  expect(viewerUrl(SHARE)).toBe("http://192.168.1.20:7431?token=0123456789abcdef&runId=run_42");
});

it("explains itself when the session has not run anything yet", async () => {
  useAgentChat.mockReturnValue({ turns: [] });
  render(<RemotePage />);
  await waitFor(() => {
    expect(screen.getByText("Sharing is off")).toBeTruthy();
  });
  expect(screen.getByText(/Nothing has run in this session yet/)).toBeTruthy();
  // Disabled, and the title says why rather than leaving the user to guess.
  const start = screen.getByRole("button", { name: /Start share/ });
  expect(start.getAttribute("disabled")).not.toBeNull();
});

it("starts a share for the newest run and shows what a viewer would connect to", async () => {
  shareSession.mockResolvedValue(SHARE);
  render(<RemotePage />);
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Start share/ })).toBeTruthy();
  });
  fireEvent.click(screen.getByRole("button", { name: /Start share/ }));

  await waitFor(() => {
    expect(screen.getByText("192.168.1.20:7431")).toBeTruthy();
  });
  expect(shareSession).toHaveBeenCalledWith("run_42");
  expect(screen.getByText("2")).toBeTruthy();
  expect(screen.getByText("run_42")).toBeTruthy();
});

it("shows the runtime's own reason when a share cannot start", async () => {
  shareSession.mockRejectedValue(new Error("the agent sidecar is not running yet"));
  render(<RemotePage />);
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Start share/ })).toBeTruthy();
  });
  fireEvent.click(screen.getByRole("button", { name: /Start share/ }));

  await waitFor(() => {
    // The Rust side answers *why*; surfacing it is the whole value of the failure path.
    expect(screen.getByRole("alert").textContent).toContain("sidecar is not running");
  });
});

it("stops the share and goes back to off", async () => {
  shareSessionStatus.mockResolvedValueOnce(SHARE).mockResolvedValue(null);
  render(<RemotePage />);
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Stop sharing/ })).toBeTruthy();
  });
  fireEvent.click(screen.getByRole("button", { name: /Stop sharing/ }));

  await waitFor(() => {
    expect(screen.getByText("Sharing is off")).toBeTruthy();
  });
  expect(shareSessionStop).toHaveBeenCalled();
});

it("states what a viewer cannot do, not just what it can", async () => {
  render(<RemotePage />);
  await waitFor(() => {
    expect(screen.getByText("Start a run, or answer an approval")).toBeTruthy();
  });
  // The refusals are the reason a user can press the button confidently, so they are on the page.
  expect(screen.getByText(/only GET and HEAD are dispatched/)).toBeTruthy();
  expect(screen.getByText(/no relay and no account/)).toBeTruthy();
  expect(screen.getByText(/not encrypted/)).toBeTruthy();
});
