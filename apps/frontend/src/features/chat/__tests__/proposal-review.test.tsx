/** Feature: zoc-agent-chat-rebuild, R8.4. */
import { beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DiffPart, PermissionRequestPart } from "@zoc-studio/shared-types";
const { decideApproval } = vi.hoisted(() => ({ decideApproval: vi.fn() }));
vi.mock("@/screens/agent-chat-actions", () => ({ decideApproval }));
import { ProposalReview } from "../review/ProposalReview";
import { patchAgentChat, resetAgentChat } from "@/screens/agent-chat-store";
import { blocksOfRuntimeMessage } from "../canonical-presentation";

const proposalId = "a".repeat(64);
const base = { runId: "r", messageId: "m", ts: "2026-11-22T00:00:00Z" };
const diffs: DiffPart[] = ["a.ts", "b.ts"].map((path, index) => ({ ...base, type: "diff", seq: index + 1, proposalId, planId: "p", path, action: "modify", baseDigest: "hash", stale: false, hunks: [{ hunkId: path, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, patch: "@@ -1 +1 @@\n-old\n+new" }] }));
const permission: PermissionRequestPart = { ...base, type: "permission-request", seq: 3, requestId: "approval", toolCallId: "approval", toolName: "workspace_apply_hunks", proposalId, kind: "write", prompt: "Review changes", paths: ["a.ts", "b.ts"], reason: "main-workspace", offeredScopes: ["call"], expiresAt: "2099-01-01T00:00:00Z" };
const message = { id: "m", role: "assistant" as const, parts: [...diffs.map((data) => ({ type: "data-zoc-diff" as const, data })), { type: "data-zoc-permission" as const, data: permission }] };

beforeEach(() => {
  cleanup(); resetAgentChat(); vi.clearAllMocks();
  patchAgentChat({ status: "open", turns: [{ id: "t", prompt: "fix", runId: "r", events: [], message }] });
});

it("sends exactly selected hunks with the original proposal and request identity", () => {
  render(<ProposalReview diffs={diffs} />);
  expect(screen.getByRole("button", { name: "Apply 0 selected changes" })).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: /Accept b.ts/ }));
  fireEvent.click(screen.getByRole("button", { name: "Apply 1 selected change" }));
  expect(decideApproval).toHaveBeenCalledWith("approval", "approve", { proposalId, hunkIds: ["b.ts"], acceptedFiles: [] });
});

it("groups every file of one proposal into one mounted review even without a plan", () => {
  const blocks = blocksOfRuntimeMessage(message, {});
  const review = blocks.filter((block) => block.kind === "runtime" && block.row.kind === "diff");
  expect(review).toHaveLength(1);
  expect(review[0]).toMatchObject({ row: { diffs } });
});

it("keeps restored or expired proposal controls disabled", () => {
  patchAgentChat({ status: "closed" });
  const view = render(<ProposalReview diffs={diffs} />);
  expect(screen.getAllByRole("checkbox").every((input) => (input as HTMLInputElement).disabled)).toBe(true);
  expect(screen.getByText(/Saved proposal/)).toBeInTheDocument();
  view.unmount();
  patchAgentChat({ status: "open", turns: [{ id: "t", prompt: "fix", runId: "r", events: [], message: { ...message, parts: [{ type: "data-zoc-permission", data: { ...permission, expiresAt: "2000-01-01T00:00:00Z" } }] } }] });
  render(<ProposalReview diffs={diffs} />);
  expect(screen.getByText(/Approval expired/)).toBeInTheDocument();
  expect(screen.getAllByRole("checkbox").every((input) => (input as HTMLInputElement).disabled)).toBe(true);
});
