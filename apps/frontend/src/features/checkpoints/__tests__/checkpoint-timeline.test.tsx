// Feature: zoc-agent-chat-rebuild R10.5, R10.6, R10.7 — inspect and restore native checkpoints.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
const bridge = vi.hoisted(() => ({
  gitLog: vi.fn(),
  workspaceCheckpoints: vi.fn(),
  workspaceCheckpointPreview: vi.fn(),
  workspaceRollback: vi.fn(),
}));
vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("@/shell/changes-store", () => ({ loadChanges: vi.fn() }));
vi.mock("@/features/editor/document-buffers/store", () => ({
  checkExternalChange: vi.fn(),
  isDocumentDirty: (document: { text: string; baselineText: string }) =>
    document.text !== document.baselineText,
  useDocumentBuffers: { getState: () => ({ documents: {} }) },
}));
import { CheckpointTimeline } from "../CheckpointTimeline";
const checkpoint = {
  id: "ckpt_1",
  root: "/work",
  plan_id: "Parser fix",
  run_id: "r1",
  created_at_ms: 1,
  changes: [{ path: "src/a.ts", action: "modify" }],
};
const preview = {
  checkpoint,
  token: "preview1",
  paths: [
    {
      path: "src/a.ts",
      current_digest: "sha256:current",
      restored_digest: "sha256:old",
      current_text: "new contents",
      restored_text: "old contents",
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  bridge.gitLog.mockResolvedValue([]);
  bridge.workspaceCheckpoints.mockResolvedValue([checkpoint]);
  bridge.workspaceCheckpointPreview.mockResolvedValue(preview);
  bridge.workspaceRollback.mockResolvedValue({
    checkpoint_id: "ckpt_1",
    restored_files: 1,
    restored_paths: 1,
  });
});
describe("guarded checkpoint restore", () => {
  it("previews real contents and restores with the native receipt", async () => {
    render(<CheckpointTimeline workspaceRoot="/work" />);
    fireEvent.click(await screen.findByRole("button", { name: "Review restore" }));
    expect(await screen.findByText("old contents")).toBeInTheDocument();
    expect(bridge.workspaceRollback).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));
    await waitFor(() => expect(bridge.workspaceRollback).toHaveBeenCalledWith("/work", preview));
    expect(await screen.findByRole("status")).toHaveTextContent("Restored 1 files across 1 paths.");
  });
  it("rejects a checkpoint preview belonging to another workspace", async () => {
    bridge.workspaceCheckpointPreview.mockResolvedValue({
      ...preview,
      checkpoint: { ...checkpoint, root: "/other" },
    });
    render(<CheckpointTimeline workspaceRoot="/work" />);
    fireEvent.click(await screen.findByRole("button", { name: "Review restore" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("checkpoint changed");
    expect(screen.queryByRole("button", { name: "Confirm restore" })).not.toBeInTheDocument();
    expect(bridge.workspaceRollback).not.toHaveBeenCalled();
  });
  it("retains Git history when checkpoint storage fails and reports the failure", async () => {
    bridge.workspaceCheckpoints.mockRejectedValue(new Error("Checkpoint storage is unreadable."));
    bridge.gitLog.mockResolvedValue([
      { hash: "a", short: "a", author: "Dev", email: "x", timestamp: 1, subject: "Saved commit" },
    ]);
    render(<CheckpointTimeline workspaceRoot="/work" />);
    expect(await screen.findByText("Saved commit")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Checkpoint storage is unreadable.");
  });
});
