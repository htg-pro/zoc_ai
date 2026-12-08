/** Feature: zoc-agent-chat-rebuild, R12.1, R12.3, R15.6. */
import { webcrypto } from "node:crypto";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { WorkspaceSnapshots } from "../WorkspaceSnapshots";
import { submitSnapshots } from "../submit-snapshots";
import { restoreDraftAttachments } from "../../restore-conversation";
import { patchWorkingPage, readWorkingPage, resetWorkingPage } from "@/screens/working-page-store";
import { publishProblems, resetProblems } from "@/shell/problems-store";
import { saveWorkingDraft } from "../../working-session-draft";

const terminal = vi.hoisted(() => ({ root: "/work", text: "" }));
vi.mock("@/screens/nav", () => ({ useScreen: () => "new-session" }));
vi.mock("../../working-session-draft", () => ({
  saveWorkingDraft: vi.fn(async () => null),
}));
vi.mock("@/lib/terminal-manager", () => ({ getTerminalCwd: () => terminal.root }));
vi.mock("@/shell/dock-store", () => ({
  readDock: () => ({ activePaneId: "term" }),
  paneOutput: () => terminal.text,
}));

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  resetWorkingPage();
  resetProblems();
  vi.clearAllMocks();
  patchWorkingPage({
    workspaceRoot: "/work",
    model: { provider: "llamacpp", model: "m1", label: "Model 1", baseUrl: null },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("previews real diagnostics before saving them to the same scope and destination", async () => {
  publishProblems(
    [
      {
        file: "src/a.ts",
        line: 4,
        column: 6,
        severity: "error",
        source: "typescript",
        message: "Missing property",
      },
    ],
    "/work",
  );
  render(<WorkspaceSnapshots />);
  fireEvent.click(screen.getByRole("button", { name: "Review diagnostics" }));
  expect(screen.getByRole("dialog")).toHaveTextContent(
    "src/a.ts:4:6 error [typescript] Missing property",
  );
  expect(screen.getByRole("dialog")).toHaveTextContent("local-llamacpp/m1");
  expect(saveWorkingDraft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Attach to draft" }));
  expect(saveWorkingDraft).toHaveBeenCalledOnce();
  const [attachment] = restoreDraftAttachments(
    JSON.parse(JSON.stringify(readWorkingPage().attachments)),
  );
  const request = {
    input: "Help",
    mode: "ask" as const,
    workspaceRoot: "/work",
    provider: "llamacpp",
    model: "m1",
    workspaceContext: [attachment!.snapshot!],
  };
  const result = await submitSnapshots(request);
  expect(result.entries[0]).toMatchObject({
    kind: "diagnostics",
    excerpt: "src/a.ts:4:6 error [typescript] Missing property",
    hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  await expect(submitSnapshots({ ...request, model: "m2" })).rejects.toMatchObject({ status: 409 });
});

it("refuses another workspace's terminal and captures only the bounded confirmed excerpt", () => {
  terminal.root = "/older";
  terminal.text = "x".repeat(4100) + "verified tail";
  render(<WorkspaceSnapshots />);
  fireEvent.click(screen.getByRole("button", { name: "Review terminal output" }));
  expect(screen.getByRole("status")).toHaveTextContent("No output from this workspace");
  terminal.root = "/work";
  fireEvent.click(screen.getByRole("button", { name: "Review terminal output" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Output was shortened");
  fireEvent.click(screen.getByRole("button", { name: "Attach to draft" }));
  const snapshot = readWorkingPage().attachments[0]?.snapshot;
  expect(snapshot?.excerpt).toBe(terminal.text.slice(-4096));
  expect(snapshot?.truncated).toBe(true);
});
