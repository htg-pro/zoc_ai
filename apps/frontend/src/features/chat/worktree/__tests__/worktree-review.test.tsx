// Feature: ui-rebuild UR9.3, zoc-agent-chat-rebuild R10.2 — selective approved application to main.
// Feature: zoc-agent-chat-rebuild R10.2 — approved hashes and native receipts.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorktreeReviewPreview, WorktreeReviewReceipt } from "@/lib/tauri-bridge";
import type { DiffPart } from "@zoc-studio/shared-types";
const bridge = vi.hoisted(() => ({ worktreeReviewPreview: vi.fn(), worktreeReviewApply: vi.fn() }));
const editor = vi.hoisted(() => ({
  documents: {} as Record<
    string,
    {
      key: string;
      path: string;
      workspaceRoot: string;
      text: string;
      baselineText: string;
      saving: boolean;
      external?: null;
      recovery?: { text: string };
    }
  >,
  checkExternalChange: vi.fn(),
  workspaceDraftPaths: vi.fn<() => string[]>(),
}));
vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("@/shell/changes-store", () => ({ loadChanges: vi.fn() }));
vi.mock("@/features/editor/document-buffers/store", () => ({
  useDocumentBuffers: { getState: () => ({ documents: editor.documents }) },
  isDocumentDirty: (document: { text: string; baselineText: string }) =>
    document.text !== document.baselineText,
  checkExternalChange: editor.checkExternalChange,
  workspaceDraftPaths: editor.workspaceDraftPaths,
}));
import { WorktreeReview } from "../WorktreeReview";
import { restoreConversation } from "@/features/chat/restore-conversation";
import { readAgentChat, patchAgentChat, resetAgentChat } from "@/screens/agent-chat-store";
const preview: WorktreeReviewPreview = {
  workspace_root: "/work",
  run_id: "r1",
  proposal_id: "sha256:proposal",
  files: [
    {
      path: "a.ts",
      action: "modify",
      base_digest: "sha256:old",
      main_digest: "sha256:old",
      worktree_digest: "sha256:new",
      unavailable_reason: null,
      hunks: [
        { id: "h1", patch: "@@ -1 +1 @@\n-old\n+first" },
        { id: "h2", patch: "@@ -25 +25 @@\n-old\n+second" },
      ],
    },
    {
      path: "binary.dat",
      action: "create",
      base_digest: "absent:0",
      main_digest: "absent:0",
      worktree_digest: "sha256:binary",
      unavailable_reason: "Binary changes are unavailable for selective application.",
      hunks: [],
    },
  ],
};
const receipt: WorktreeReviewReceipt = {
  proposal_id: preview.proposal_id,
  checkpoint_id: "checkpoint_1",
  applied_paths: ["a.ts"],
};
beforeEach(() => {
  cleanup();
  resetAgentChat();
  vi.clearAllMocks();
  editor.documents = {};
  editor.workspaceDraftPaths.mockReturnValue([]);
  bridge.worktreeReviewPreview.mockResolvedValue(preview);
  bridge.worktreeReviewApply.mockResolvedValue(receipt);
  patchAgentChat({
    workspaceRoot: "/work",
    isolate: true,
    turns: [
      {
        id: "t1",
        runId: "r1",
        prompt: "fix",
        events: [],
        message: {
          id: "m1",
          role: "assistant",
          parts: [
            {
              type: "data-zoc-run",
              data: {
                type: "run-lifecycle",
                seq: 10,
                runId: "r1",
                messageId: "m1",
                ts: "2026-11-22T00:00:00Z",
                state: "completed",
              },
            },
          ],
        },
      },
    ],
  });
});
async function selectSecondAndConfirm() {
  fireEvent.click(
    await screen.findByRole("button", { name: "Review isolated edits for main workspace" }),
  );
  fireEvent.click(await screen.findByRole("checkbox", { name: "Keep a.ts change 2" }));
  fireEvent.click(screen.getByRole("button", { name: "Apply selected hunks to main" }));
}
describe("native worktree application review", () => {
  it("mounts one canonical review anchor for multiple diff rows in a run", async () => {
    const turn = readAgentChat().turns[0];
    const diffs: DiffPart[] = ["a.ts", "b.ts"].map((path, index) => ({
      type: "diff",
      seq: index + 1,
      runId: "r1",
      messageId: "m1",
      ts: "2026-11-22T00:00:00Z",
      path,
      planId: `p${index}`,
      action: "modify",
      baseDigest: "sha256:base",
      stale: false,
      hunks: [],
    }));
    patchAgentChat({
      turns: [
        {
          ...turn,
          message: {
            ...turn.message!,
            parts: [
              ...diffs.map((data) => ({ type: "data-zoc-diff" as const, data })),
              ...turn.message!.parts,
            ],
          },
        },
      ],
    });
    render(
      <>
        <WorktreeReview runId="r1" anchorId="m1:0" />
        <WorktreeReview runId="r1" anchorId="m1:1" />
      </>,
    );
    await screen.findByRole("button", { name: "Review isolated edits for main workspace" });
    expect(
      screen.getAllByRole("button", { name: "Review isolated edits for main workspace" }),
    ).toHaveLength(1);
    expect(bridge.worktreeReviewPreview).toHaveBeenCalledTimes(1);
  });
  it("sends only selected hunks after confirmation and reports only the native receipt", async () => {
    let finish!: (receipt: WorktreeReviewReceipt) => void;
    bridge.worktreeReviewApply.mockReturnValue(
      new Promise<WorktreeReviewReceipt>((resolve) => {
        finish = resolve;
      }),
    );
    render(<WorktreeReview runId="r1" />);
    await selectSecondAndConfirm();
    expect(
      screen.getByText("Binary changes are unavailable for selective application."),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    expect(bridge.worktreeReviewApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    await waitFor(() => expect(bridge.worktreeReviewApply).toHaveBeenCalledWith(preview, ["h2"]));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(async () => finish(receipt));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Applied 1 file to the main workspace. Recovery checkpoint: checkpoint_1.",
    );
  });
  it("keeps the checkpoint visible and requires fresh selection and confirmation for residual edits", async () => {
    const residual = {
      ...preview,
      proposal_id: "remaining-proposal",
      files: [{ ...preview.files[0], hunks: [{ id: "remaining-hunk", patch: "+still pending" }] }],
    };
    bridge.worktreeReviewPreview
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce(residual)
      .mockResolvedValueOnce({ ...preview, files: [] });
    bridge.worktreeReviewApply.mockResolvedValueOnce(receipt).mockResolvedValueOnce({
      ...receipt,
      proposal_id: residual.proposal_id,
      checkpoint_id: "checkpoint_2",
    });
    render(<WorktreeReview runId="r1" />);
    await selectSecondAndConfirm();
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByText("+still pending")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("checkpoint_1");
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Apply selected hunks to main" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Apply selected hunks to main" }));
    expect(bridge.worktreeReviewApply).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(
      await screen.findByText("The isolated run has no changes to apply."),
    ).toBeInTheDocument();
    expect(bridge.worktreeReviewApply).toHaveBeenNthCalledWith(2, residual, ["remaining-hunk"]);
    expect(screen.getByRole("status")).toHaveTextContent("checkpoint_2");
    expect(screen.queryByRole("button", { name: "Apply selected hunks to main" })).toBeNull();
  });
  it("retains a committed receipt across a failed refresh and subsequent fresh review", async () => {
    render(<WorktreeReview runId="r1" />);
    await selectSecondAndConfirm();
    bridge.worktreeReviewPreview.mockRejectedValueOnce(new Error("Preview unavailable."));
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Preview unavailable.");
    expect(screen.getByRole("status")).toHaveTextContent("checkpoint_1");
    expect(screen.queryByRole("checkbox")).toBeNull();
    await selectSecondAndConfirm();
    bridge.worktreeReviewPreview.mockRejectedValueOnce(new Error("Disk is unavailable."));
    fireEvent.click(
      screen.getByRole("button", { name: "Review isolated edits for main workspace" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Disk is unavailable.");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Confirm main application" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("checkpoint_1");
    expect(bridge.worktreeReviewApply).toHaveBeenCalledTimes(1);
  });
  it("rejects missing receipts and requires a new preview after stale failures", async () => {
    bridge.worktreeReviewApply.mockResolvedValue({ ...receipt, checkpoint_id: "" });
    render(<WorktreeReview runId="r1" />);
    await selectSecondAndConfirm();
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("valid application receipt");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    bridge.worktreeReviewApply.mockRejectedValue(
      new Error("The main workspace changed after preview."),
    );
    await selectSecondAndConfirm();
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("changed after preview");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
  it("rejects a backend receipt naming a file outside the selected review", async () => {
    bridge.worktreeReviewApply.mockResolvedValue({ ...receipt, applied_paths: ["unselected.ts"] });
    render(<WorktreeReview runId="r1" />);
    await selectSecondAndConfirm();
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("valid application receipt");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
  it.each([true, false])("blocks an affected main editor draft with saving=%s", async (saving) => {
    editor.documents = {
      a: {
        key: "a",
        path: "/work/a.ts",
        workspaceRoot: "/work",
        text: saving ? "old" : "draft",
        baselineText: "old",
        saving,
      },
    };
    render(<WorktreeReview runId="r1" />);
    await selectSecondAndConfirm();
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "affected main workspace editor drafts",
    );
    expect(bridge.worktreeReviewApply).not.toHaveBeenCalled();
  });
  it("protects affected crash drafts before reopening files and permits unrelated drafts", async () => {
    editor.workspaceDraftPaths.mockReturnValue(["/work/a.ts", "/work/unrelated.ts"]);
    render(<WorktreeReview runId="r1" />);
    await selectSecondAndConfirm();
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "affected main workspace editor drafts",
    );
    expect(bridge.worktreeReviewApply).not.toHaveBeenCalled();
    editor.workspaceDraftPaths.mockReturnValue(["/work/unrelated.ts"]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm main application" }));
    expect(await screen.findByRole("status")).toHaveTextContent("checkpoint_1");
    expect(bridge.worktreeReviewApply).toHaveBeenCalledOnce();
  });
  it("drops late previews after changing workspace and refuses foreign identity", async () => {
    let finish!: (preview: WorktreeReviewPreview) => void;
    bridge.worktreeReviewPreview.mockImplementation(async (workspaceRoot: string) => ({
      ...preview,
      workspace_root: workspaceRoot,
    }));
    render(<WorktreeReview runId="r1" />);
    await screen.findByRole("button", { name: "Review isolated edits for main workspace" });
    bridge.worktreeReviewPreview.mockReturnValueOnce(
      new Promise<WorktreeReviewPreview>((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Review isolated edits for main workspace" }),
    );
    act(() => patchAgentChat({ workspaceRoot: "/other" }));
    await act(async () => finish(preview));
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    bridge.worktreeReviewPreview.mockResolvedValueOnce(preview);
    fireEvent.click(
      await screen.findByRole("button", { name: "Review isolated edits for main workspace" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("another workspace or run");
    expect(bridge.worktreeReviewApply).not.toHaveBeenCalled();
  });
  it("restores isolated execution review while the future-run composer isolation is false", async () => {
    const saved = readAgentChat().turns[0].message!;
    const restored = restoreConversation([saved]);
    patchAgentChat({ isolate: false, status: "closed", turns: restored.turns });
    render(<WorktreeReview runId="r1" />);
    const review = await screen.findByRole("region", { name: "Apply isolated edits to main" });
    expect(review).toHaveAttribute("data-run-id", "r1");
    expect(bridge.worktreeReviewPreview).toHaveBeenCalledWith("/work", "r1");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    await selectSecondAndConfirm();
    expect(bridge.worktreeReviewPreview).toHaveBeenCalledTimes(2);
    expect(readAgentChat().isolate).toBe(false);
    expect(bridge.worktreeReviewApply).not.toHaveBeenCalled();
  });
  it("does not offer a nonisolated saved run review when composer isolation is true", async () => {
    bridge.worktreeReviewPreview.mockRejectedValue(
      new Error("no isolated worktree exists for run r1"),
    );
    patchAgentChat({ isolate: true, status: "closed" });
    await act(async () => {
      render(<WorktreeReview runId="r1" />);
    });
    expect(bridge.worktreeReviewPreview).toHaveBeenCalledWith("/work", "r1");
    expect(
      screen.queryByRole("region", { name: "Apply isolated edits to main" }),
    ).not.toBeInTheDocument();
    expect(readAgentChat().isolate).toBe(true);
    expect(bridge.worktreeReviewApply).not.toHaveBeenCalled();
  });
  it("does not discover review for unsettled or absent runs", () => {
    const turn = readAgentChat().turns[0];
    patchAgentChat({ turns: [{ ...turn, message: { ...turn.message!, parts: [] } }] });
    render(<WorktreeReview runId="r1" />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(bridge.worktreeReviewPreview).not.toHaveBeenCalled();
    act(() => patchAgentChat({ turns: [] }));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(bridge.worktreeReviewPreview).not.toHaveBeenCalled();
  });
  it("does not show a late availability result for a different run", async () => {
    let finish!: (preview: WorktreeReviewPreview) => void;
    bridge.worktreeReviewPreview.mockReturnValueOnce(
      new Promise<WorktreeReviewPreview>((resolve) => {
        finish = resolve;
      }),
    );
    const view = render(<WorktreeReview runId="r1" />);
    view.rerender(<WorktreeReview runId="other" />);
    await act(async () => finish(preview));
    expect(
      screen.queryByRole("region", { name: "Apply isolated edits to main" }),
    ).not.toBeInTheDocument();
    expect(bridge.worktreeReviewApply).not.toHaveBeenCalled();
  });
});
